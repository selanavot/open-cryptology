#!/usr/bin/env python3
"""The on-upload text extractor: a small HTTP server in the Cloudflare Container that the
`open-cryptology-text` Worker calls when a paper's PDF changes (worker/src/textjob.ts).
It runs extract_text.py's own code, so text made here is the same as the scheduled job's.

  GET  /health    -> {"extractor": "pdftotext …/2"}
  POST /extract   body: the PDF; header x-paper: the paper row as URL-encoded JSON
                  (id, year, num, title, authors, abstract)
                  -> 200 {"sha256", "extractor", "pages", "ocr", "stmts": [[sql, params], …]}
                     (the TEXT statements that replace the paper's text: extract_text.paper_stmts)
                  -> 422 {"broken": reason} when the file isn't a complete PDF (pdfcheck.py)

No network, no secrets: a PDF in, statements out. The Worker writes them to D1.

  python3 -I pipeline/text_server.py [--port 8080]
"""

import argparse
import hashlib
import http.server
import json
import os
import sys
import tempfile
import time
import urllib.parse

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import extract_text  # noqa: E402

MAX_PDF = 200 * 1024 * 1024
EXTRACTOR = None


def extract_paper(row, path, sha):
    """One paper's PDF at `path` -> the response body. Raises extract_text.BrokenPdf."""
    texts, ocr = extract_text.ocr_fallback(extract_text.checked(row["id"], path), extract_text.text_layer(path))
    at = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    # short: paper_fts takes its text from the pages inserted just before, in the same batch
    stmts = extract_text.paper_stmts(row, sha, texts, EXTRACTOR, at, short=True)
    return {"sha256": sha, "extractor": EXTRACTOR, "pages": len(texts), "ocr": ocr, "stmts": stmts}


class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def reply(self, code, obj):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("content-type", "application/json; charset=utf-8")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/health":
            self.reply(200, {"extractor": EXTRACTOR})
        else:
            self.reply(404, {"error": "not found"})

    def read_body(self, dest):
        """Body -> file, sha256. Takes content-length or chunked transfer encoding."""
        h, n = hashlib.sha256(), 0

        def put(chunk):
            nonlocal n
            n += len(chunk)
            if n > MAX_PDF:
                raise ValueError("PDF too large")
            h.update(chunk)
            dest.write(chunk)

        if "chunked" in (self.headers.get("transfer-encoding") or "").lower():
            while True:
                size = int(self.rfile.readline().split(b";")[0].strip() or b"0", 16)
                if size == 0:
                    while self.rfile.readline() not in (b"\r\n", b"\n", b""):
                        pass
                    break
                put(self.rfile.read(size))
                self.rfile.readline()
        else:
            left = int(self.headers.get("content-length") or 0)
            while left > 0:
                chunk = self.rfile.read(min(left, 1 << 20))
                if not chunk:
                    raise ValueError("body cut short")
                put(chunk)
                left -= len(chunk)
        return h.hexdigest()

    def do_POST(self):
        if self.path != "/extract":
            return self.reply(404, {"error": "not found"})
        t0 = time.time()
        try:
            row = json.loads(urllib.parse.unquote(self.headers.get("x-paper") or ""))
            int(row["year"]), int(row["num"]), str(row["id"])
        except (ValueError, KeyError, TypeError):
            return self.reply(400, {"error": "x-paper: the paper row as URL-encoded JSON"})
        fd, path = tempfile.mkstemp(suffix=".pdf")
        try:
            with os.fdopen(fd, "wb") as f:
                sha = self.read_body(f)
            out = extract_paper(row, path, sha)
        except extract_text.BrokenPdf as e:
            return self.reply(422, {"broken": str(e)})
        except Exception as e:  # noqa: BLE001  the Worker retries, then the scheduled job takes it
            extract_text.log(f"{row['id']}: {e!r}")
            return self.reply(500, {"error": f"{type(e).__name__}: {e}"[:500]})
        finally:
            os.remove(path)
        extract_text.log(f"{row['id']}: {out['pages']} pages, {out['ocr']} by OCR, {time.time() - t0:.1f} s")
        self.reply(200, out)

    def log_message(self, fmt, *args):
        pass


def main():
    global EXTRACTOR
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--port", type=int, default=8080)
    args = ap.parse_args()
    EXTRACTOR = extract_text.extractor_name()
    extract_text.log(f"text server on :{args.port}, extractor {EXTRACTOR}")
    # one request at a time: the Worker sends one paper at a time, and OCR wants the whole CPU
    http.server.HTTPServer(("0.0.0.0", args.port), Handler).serve_forever()


if __name__ == "__main__":
    main()
