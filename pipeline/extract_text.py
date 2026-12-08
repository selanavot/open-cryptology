#!/usr/bin/env python3
"""Extract the text of each paper's default PDF into the TEXT database (db/text-schema.sql):
full-text search (/api/fulltext) and the Markdown text of a paper (/YYYY/NNN.md).

Machine-generated text, for search; the PDF stays the source of truth.

  1. lists the papers with a PDF (main D1: id, pdf_sha256) and the papers already extracted
     (TEXT D1: docs), and picks the ones whose PDF or extractor changed, newest first;
  2. downloads each PDF from the mirror itself (https://opencryptology.org/YYYY/NNN.pdf, served
     from R2; never from eprint.iacr.org), runs `pdftotext -enc UTF-8` in its default reading-order
     mode (not -layout, which interleaves two-column pages), splits pages on form feeds and
     NFKC-normalizes them;
  3. replaces the paper's pages in pages_fts (one row per non-empty PDF page, rowid encodes paper
     and page), its paper_fts row (title, authors, abstract and all its text, for ranking) and its
     docs row, one D1 batch per group of papers;
  4. removes text of papers that no longer have a PDF.

Env (--remote, the default):
  CLOUDFLARE_API_TOKEN   (required) API token with Account > D1 > Edit
  CF_ACCOUNT_ID, D1_DATABASE_ID   (default: production, as harvest_remote.py)
  TEXT_DATABASE_ID       (required) the open-cryptology-text database

Usage:
  python3 -I pipeline/extract_text.py [--limit N] [--ids 2017/1230,2019/114] [--workers 4] [--dry-run]
  python3 -I pipeline/extract_text.py --local --limit 50     # local Wrangler D1 (bindings DB, TEXT)
"""

import argparse
import concurrent.futures
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import unicodedata
import urllib.error
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import WORKER_DIR, sql_lit  # noqa: E402
from harvest_remote import DEFAULT_ACCOUNT, DEFAULT_DB, D1, HarvestError  # noqa: E402

SITE = "https://opencryptology.org"
# Starts with "open-cryptology" so the site counts these requests as its own (worker/src/reqlog.ts),
# not as reads.
USER_AGENT = "open-cryptology-text-extract/1.0 (https://opencryptology.org)"
# Bump when the normalization below changes: every paper is extracted again.
EXTRACTOR_REV = 1
MAX_PAGE = 9999
MAX_RANK_CHARS = 1_000_000  # text of one paper in paper_fts (a D1 row holds at most 2 MB)
PDFTOTEXT_TIMEOUT_S = 180
BATCH_BYTES = 300_000  # text per D1 request: short writes, since a write holds up the site's searches
IDLE = 2  # after each write, leave the TEXT database idle this many times as long, for the site
CONTROL = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")


def log(*a):
    print(*a, file=sys.stderr, flush=True)


def page_rowid(year, num, page):
    """Same as pageRowid in worker/src/fulltext.ts: newest paper first, then pages in order."""
    return (9999 - year) * 10**9 + (99999 - num) * 10**4 + page


def pdftotext_version():
    r = subprocess.run(["pdftotext", "-v"], capture_output=True, text=True)
    m = re.search(r"pdftotext version (\S+)", r.stderr + r.stdout)
    if not m:
        raise SystemExit("pdftotext not found (apt-get install poppler-utils / brew install poppler)")
    return m.group(1)


def normalize(page):
    page = unicodedata.normalize("NFKC", page)
    page = CONTROL.sub("", page)
    return "\n".join(line.rstrip() for line in page.split("\n")).strip("\n")


def extract(pdf_path):
    """PDF -> list of page texts (index 0 = page 1)."""
    r = subprocess.run(["pdftotext", "-enc", "UTF-8", pdf_path, "-"], capture_output=True,
                       timeout=PDFTOTEXT_TIMEOUT_S)
    if r.returncode != 0 and not r.stdout:
        raise RuntimeError(f"pdftotext failed: {r.stderr.decode('utf-8', 'replace')[:200]}")
    pages = r.stdout.decode("utf-8", "replace").split("\f")
    if pages and not pages[-1].strip():
        pages = pages[:-1]  # pdftotext ends every page with a form feed
    return [normalize(p) for p in pages][:MAX_PAGE]


def download(site, pid, dest):
    url = f"{site}/{pid}.pdf"
    for attempt in range(4):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
            h = hashlib.sha256()
            with urllib.request.urlopen(req, timeout=120) as resp, open(dest, "wb") as f:
                while chunk := resp.read(1 << 20):
                    h.update(chunk)
                    f.write(chunk)
            return h.hexdigest()
        except (urllib.error.URLError, OSError) as e:
            if isinstance(e, urllib.error.HTTPError) and e.code in (404, 410):
                raise
            if attempt == 3:
                raise
            time.sleep(5 * 2**attempt)


def process(site, row, tmp, pdf_dir=None):
    """Download and extract one paper -> (row, sha256, pages)."""
    try:
        return _process(site, row, tmp, pdf_dir)
    except Exception as e:
        raise RuntimeError(f"{row['id']}: {e}") from e


def _process(site, row, tmp, pdf_dir):
    pid = row["id"]
    if pdf_dir:
        path = os.path.join(pdf_dir, pid.replace("/", "-") + ".pdf")
        with open(path, "rb") as f:
            sha = hashlib.sha256(f.read()).hexdigest()
        return row, sha, extract(path)
    path = os.path.join(tmp, pid.replace("/", "-") + ".pdf")
    try:
        sha = download(site, pid, path)
        return row, sha, extract(path)
    finally:
        if os.path.exists(path):
            os.remove(path)


def authors_text(js):
    try:
        a = json.loads(js or "[]")
        return ", ".join(str(x) for x in a) if isinstance(a, list) else str(a)
    except ValueError:
        return js or ""


def pages_current(row, sha):
    """Are the paper's stored pages already this PDF's text, by this extractor? (Then only its
    paper_fts row is missing: rewriting the pages would only load the database.)"""
    return bool(row.get("stored_sha")) and row["stored_sha"] == sha.lower()


def paper_stmts(row, sha, pages, extractor, at):
    year, num = int(row["year"]), int(row["num"])
    stmts = [("DELETE FROM paper_fts WHERE rowid = ?1", [page_rowid(year, num, 0)])]
    if not pages_current(row, sha):
        stmts.append(("DELETE FROM pages_fts WHERE rowid BETWEEN ?1 AND ?2",
                      [page_rowid(year, num, 1), page_rowid(year, num, MAX_PAGE)]))
        for i, body in enumerate(pages):
            if body.strip():
                stmts.append(("INSERT INTO pages_fts (rowid, body) VALUES (?1, ?2)", [page_rowid(year, num, i + 1), body]))
    stmts.append(("INSERT INTO paper_fts (rowid, title, authors, abstract, body) VALUES (?1, ?2, ?3, ?4, ?5)",
                  [page_rowid(year, num, 0), row.get("title") or "", authors_text(row.get("authors")),
                   row.get("abstract") or "", "\n\n".join(p for p in pages if p.strip())[:MAX_RANK_CHARS]]))
    stmts.append((
        "INSERT INTO docs (paper_id, pdf_sha256, extractor, pages, chars, extracted_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6) "
        "ON CONFLICT (paper_id) DO UPDATE SET pdf_sha256 = excluded.pdf_sha256, extractor = excluded.extractor, "
        "pages = excluded.pages, chars = excluded.chars, extracted_at = excluded.extracted_at",
        [row["id"], sha, extractor, len(pages), sum(len(p) for p in pages), at]))
    return stmts


def delete_stmts(pid):
    year, num = (int(x) for x in pid.split("/"))
    return [("DELETE FROM pages_fts WHERE rowid BETWEEN ?1 AND ?2", [page_rowid(year, num, 1), page_rowid(year, num, MAX_PAGE)]),
            ("DELETE FROM paper_fts WHERE rowid = ?1", [page_rowid(year, num, 0)]),
            ("DELETE FROM docs WHERE paper_id = ?1", [pid])]


class LocalD1:
    """The same query/batch interface over `wrangler d1 execute --local` (binding DB or TEXT)."""

    def __init__(self, binding, persist_to=None):
        self.binding = binding
        self.persist = ["--persist-to", os.path.abspath(persist_to)] if persist_to else []

    def _run(self, args):
        cmd = ["npx", "--no-install", "wrangler", "d1", "execute", self.binding, "--local", *self.persist, *args]
        r = subprocess.run(cmd, cwd=WORKER_DIR, capture_output=True, text=True)
        if r.returncode != 0:
            raise HarvestError(f"wrangler failed: {r.stdout[-500:]}\n{r.stderr[-500:]}")
        return r.stdout

    @staticmethod
    def inline(sql, params):
        return re.sub(r"\?(\d+)", lambda m: sql_lit(params[int(m.group(1)) - 1]), sql)

    def query(self, sql, params=()):
        sql = self.inline(sql, params)
        data = json.loads(self._run(["--json", "--command", sql]))
        return data[-1]["results"] if data else []

    def batch(self, stmts):
        if not stmts:
            return
        lines = []
        for sql, params in stmts:
            lines.append(self.inline(sql, params) + ";")
        fd, path = tempfile.mkstemp(suffix=".sql")
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write("\n".join(lines) + "\n")
        try:
            self._run(["--yes", "--file", path])
        finally:
            os.remove(path)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--limit", type=int, default=500, help="papers to extract this run (default 500)")
    ap.add_argument("--ids", help="comma-separated paper ids to (re-)extract, regardless of state")
    ap.add_argument("--workers", type=int, default=4, help="parallel downloads/extractions")
    ap.add_argument("--site", default=SITE, help="where to download PDFs from (the mirror)")
    ap.add_argument("--pdf-dir", help="read PDFs from here (YYYY-NNN.pdf) instead of downloading")
    ap.add_argument("--local", action="store_true", help="local Wrangler D1 instead of the D1 HTTP API")
    ap.add_argument("--persist-to", help="with --local: wrangler state directory")
    ap.add_argument("--dry-run", action="store_true", help="extract, but write nothing")
    ap.add_argument("--shard", default="0/1", help="K/N: only papers whose number is K mod N (parallel runs)")
    args = ap.parse_args()
    m = re.fullmatch(r"(\d+)/(\d+)", args.shard)
    if not m or not 0 <= int(m.group(1)) < int(m.group(2)):
        raise SystemExit(f"--shard takes K/N with 0 <= K < N, not {args.shard!r}")
    shard_k, shard_n = int(m.group(1)), int(m.group(2))

    extractor = f"pdftotext {pdftotext_version()}/{EXTRACTOR_REV}"
    if args.local:
        main_db, text_db = LocalD1("DB", args.persist_to), LocalD1("TEXT", args.persist_to)
    else:
        token = os.environ.get("CLOUDFLARE_API_TOKEN")
        text_id = os.environ.get("TEXT_DATABASE_ID")
        if not token or not text_id:
            raise SystemExit("CLOUDFLARE_API_TOKEN and TEXT_DATABASE_ID are required (or use --local)")
        account = os.environ.get("CF_ACCOUNT_ID") or DEFAULT_ACCOUNT
        main_db = D1(token, account, os.environ.get("D1_DATABASE_ID") or DEFAULT_DB)
        text_db = D1(token, account, text_id)

    papers = main_db.query("SELECT id, year, num, lower(pdf_sha256) AS sha FROM papers "
                           "WHERE pdf_key IS NOT NULL ORDER BY year DESC, num DESC")
    docs = {d["paper_id"]: d for d in text_db.query("SELECT paper_id, lower(pdf_sha256) AS sha, extractor FROM docs")}
    # papers extracted before paper_fts existed have no row there: extract them again
    ranked = {int(r["rowid"]) for r in text_db.query("SELECT rowid FROM paper_fts")}
    if args.ids:
        want = {x.strip() for x in args.ids.split(",") if x.strip()}
        todo = [p for p in papers if p["id"] in want]
    else:
        todo = [p for p in papers
                if p["id"] not in docs or docs[p["id"]]["sha"] != (p["sha"] or "") or docs[p["id"]]["extractor"] != extractor
                or page_rowid(int(p["year"]), int(p["num"]), 0) not in ranked]
    todo = [p for p in todo if int(p["num"]) % shard_n == shard_k]
    have_pdf = {p["id"] for p in papers}
    gone = [pid for pid in docs if pid not in have_pdf] if shard_k == 0 else []
    log(f"{f'shard {args.shard}: ' if shard_n > 1 else ''}{len(papers)} papers with a PDF, {len(docs)} extracted, {len(todo)} to do "
        f"(this run: {min(len(todo), args.limit)}), {len(gone)} to remove; extractor {extractor}")
    todo = todo[:args.limit]
    for p in todo:
        d = docs.get(p["id"])
        if not args.ids and d and d["extractor"] == extractor and d["sha"] and d["sha"] == (p["sha"] or ""):
            p["stored_sha"] = d["sha"]
    # title, authors and abstract for paper_fts, only for the papers of this run
    for i in range(0, len(todo), 100):
        chunk = todo[i:i + 100]
        meta = {m["id"]: m for m in main_db.query(
            f"SELECT id, title, authors, abstract FROM papers WHERE id IN ({', '.join(f'?{j + 1}' for j in range(len(chunk)))})",
            [p["id"] for p in chunk])}
        for p in chunk:
            p.update({k: meta.get(p["id"], {}).get(k) for k in ("title", "authors", "abstract")})

    if gone and not args.dry_run:
        for i in range(0, len(gone), 50):
            text_db.batch([s for pid in gone[i:i + 50] for s in delete_stmts(pid)])

    at = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    tmp = tempfile.mkdtemp(prefix="oc-text-")
    done = failed = 0
    pending, pending_bytes = [], 0
    t0 = time.time()

    def flush():
        nonlocal pending, pending_bytes
        if pending and not args.dry_run:
            t = time.time()
            text_db.batch(pending)
            # N shards write in turn: each idles N times longer, so the database's total load stays put
            time.sleep(IDLE * shard_n * (time.time() - t))
        pending, pending_bytes = [], 0

    try:
        with concurrent.futures.ThreadPoolExecutor(max_workers=args.workers) as pool:
            futs = [pool.submit(process, args.site, row, tmp, args.pdf_dir) for row in todo]
            for fut in concurrent.futures.as_completed(futs):
                try:
                    row, sha, pages = fut.result()
                except Exception as e:  # one bad PDF must not stop the run
                    failed += 1
                    log(f"  failed: {e}")
                    continue
                if not any(p.strip() for p in pages):
                    log(f"  {row['id']}: no text layer ({len(pages)} pages)")
                stmts = paper_stmts(row, sha, pages, extractor, at)
                size = (1 if pages_current(row, sha) else 2) * sum(len(p) for p in pages)  # pages_fts and paper_fts
                if pending and pending_bytes + size > BATCH_BYTES:
                    flush()
                pending += stmts
                pending_bytes += size
                done += 1
                if done % 100 == 0:
                    log(f"  {done}/{len(todo)} ({time.time() - t0:.0f} s)")
        flush()
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    log(f"done: {done} extracted, {failed} failed, {time.time() - t0:.0f} s{' (dry run)' if args.dry_run else ''}")
    if failed and failed > done // 10:
        print(f"::error::text extraction: {failed} of {done + failed} papers failed")
        sys.exit(1)


if __name__ == "__main__":
    try:
        main()
    except HarvestError as e:
        print(f"::error::{e}")
        sys.exit(1)
