#!/usr/bin/env python3
"""Extract the text of each paper's default PDF, and each original manuscript's latest version, into the TEXT database (db/text-schema.sql):
full-text search (/api/fulltext) and the Markdown text of a paper (/YYYY/NNN.md).

Machine-generated text, for search; the PDF stays the source of truth.

  1. lists the papers with a PDF (main D1: id, pdf_sha256) and the papers already extracted
     (TEXT D1: docs), and picks the ones whose PDF or extractor changed, newest first;
  2. downloads each PDF from the mirror itself (https://opencryptology.org/YYYY/NNN.pdf, served
     from R2; never from eprint.iacr.org), runs `pdftotext -enc UTF-8 -tsv`: the words of its
     default reading order (not -layout, which interleaves two-column pages), with their boxes and
     PDF page numbers. From the boxes: running headers, footers and page numbers are dropped,
     raised/lowered text is marked ^{..}/_{..}, small caps ("S ECURITY") and words split at a line
     end are joined (compounds such as "zero-knowledge" keep their hyphen); in old PDFs whose fonts
     drop a ligature or a letter ("coecient", "se urity"), the words are repaired. A page without a readable
     text layer (a scan, a font without a Unicode map) is read by tesseract instead, when that reads
     clearly better. Pages are NFKC-normalized;
  3. replaces the paper's pages in pages_fts (one row per non-empty PDF page, rowid encodes paper
     and page), its paper_fts row (title, authors, abstract and all its text, for ranking) and its
     docs row, one D1 batch per group of papers;
  4. removes text of papers that no longer have a PDF.

Env (--remote, the default):
  CLOUDFLARE_API_TOKEN   (required) API token with Account > D1 > Edit
  CF_ACCOUNT_ID, D1_DATABASE_ID   (default: production, as harvest_remote.py)
  TEXT_DATABASE_ID       (required) the open-cryptology-text-2 database

Usage:
  python3 -I pipeline/extract_text.py [--limit N] [--ids 2017/1230,2019/114] [--workers 4] [--dry-run]
  python3 -I pipeline/extract_text.py --local --limit 50     # local Wrangler D1 (bindings DB, TEXT)
"""

import argparse
import collections
import concurrent.futures
import datetime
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
import pdfcheck  # noqa: E402
from harvest_remote import DEFAULT_ACCOUNT, DEFAULT_DB, D1, HarvestError  # noqa: E402

SITE = "https://opencryptology.org"
# Starts with "open-cryptology" so the site counts these requests as its own (worker/src/reqlog.ts),
# not as reads.
USER_AGENT = "open-cryptology-text-extract/1.0 (https://opencryptology.org)"
# Bump when the normalization below changes: every paper is extracted again.
EXTRACTOR_REV = 2
MAX_PAGE = 9999
MAX_RANK_CHARS = 1_000_000  # text of one paper in paper_fts (a D1 row holds at most 2 MB)
OCR_DPI = 300
PDFTOTEXT_TIMEOUT_S = 180
BATCH_BYTES = 300_000  # text per D1 request: short writes, since a write holds up the site's searches
IDLE = 2  # after each write, leave the TEXT database idle this many times as long, for the site
CONTROL = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")


def log(*a):
    print(*a, file=sys.stderr, flush=True)


def page_rowid(year, num, page):
    """Same as pageRowid in worker/src/fulltext.ts: newest paper first, then pages in order."""
    return (9999 - year) * 10**9 + (99999 - num) * 10**4 + page


def text_key(pid):
    """Same as textKey in worker/src/fulltext.ts: the (year, num) a paper's or manuscript's rowids are made of.
    A manuscript YYYY-MM-DD/N gets a made-up year from 3000 on, so manuscripts sort before every paper."""
    day, n = pid.split("/")
    if "-" not in day:
        return int(day), int(n)
    d = (datetime.date.fromisoformat(day) - datetime.date(2026, 1, 1)).days
    return 3000 + d // 10, (d % 10) * 10**4 + int(n)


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


class Word:
    __slots__ = ("x0", "y0", "x1", "y1", "text")

    def __init__(self, x0, y0, x1, y1, text):
        self.x0, self.y0, self.x1, self.y1, self.text = x0, y0, x1, y1, text

    @property
    def h(self):
        return self.y1 - self.y0


def read_tsv(pdf_path):
    """`pdftotext -tsv`: the same reading order as the plain text, with each word's box.
    -> [(page_height, [block: [line: [Word]]])], index 0 = page 1, one entry per PDF page."""
    r = subprocess.run(["pdftotext", "-enc", "UTF-8", "-tsv", pdf_path, "-"], capture_output=True,
                       timeout=PDFTOTEXT_TIMEOUT_S)
    if r.returncode != 0 and not r.stdout:
        raise RuntimeError(f"pdftotext failed: {r.stderr.decode('utf-8', 'replace')[:200]}")
    pages = {}
    for row in r.stdout.decode("utf-8", "replace").split("\n")[1:]:
        f = row.split("\t")
        if len(f) < 12 or not f[1].isdigit():
            continue
        page = pages.setdefault(int(f[1]), [0.0, {}])
        if f[0] == "1":
            page[0] = float(f[9])
        elif f[0] == "5":
            x, y, w, h = (float(v) for v in f[6:10])
            block = page[1].setdefault((f[2], f[3]), {})
            block.setdefault(f[4], []).append(Word(x, y, x + w, y + h, "\t".join(f[11:])))
    # every PDF page gets an entry, even if pdftotext stopped early, so text stays on its page
    info = subprocess.run(["pdfinfo", pdf_path], capture_output=True, timeout=PDFTOTEXT_TIMEOUT_S)
    m = re.search(rb"^Pages:\s+(\d+)", info.stdout, re.M)
    n = min(max(max(pages, default=0), int(m.group(1)) if m else 0), MAX_PAGE)
    return [(pages[i][0], [list(b.values()) for b in pages[i][1].values()]) if i in pages else (0.0, [])
            for i in range(1, n + 1)]


def _median(xs):
    xs = sorted(xs)
    return xs[len(xs) // 2] if xs else 0.0


CAPS = re.compile(r"[^\W\d_a-z]+")  # uppercase letters only (any script)


def render_line(words):
    """One line's words -> text. Words pdftotext split at a font change (sub/superscripts, small caps) carry no
    space; we put one back only where there's a gap. Raised/lowered smaller words become ^{..} / _{..}, so
    "Decsk" reads Dec_{sk} and "secure14" secure^{14}: the base word is a search token of its own again."""
    # the line's main size: the height most of its characters have
    by_h = sorted(((w.h, len(w.text)) for w in words))
    half, acc, H = sum(n for _, n in by_h) / 2, 0, by_h[-1][0]
    for h, n in by_h:
        acc += n
        if acc >= half:
            H = h
            break
    if H <= 0:
        return " ".join(w.text for w in words)
    main = [w for w in words if 0.9 * H <= w.h <= 1.1 * H]
    top, bottom = _median(w.y0 for w in main), _median(w.y1 for w in main)
    out, prev, open_kind = [], None, ""
    for w in words:
        kind = ""
        if w.h < 0.85 * H and len(words) > 1:
            if w.y1 < bottom - 0.2 * H:
                kind = "^"
            elif w.y0 - top > 0.33 * H and w.y1 > bottom:
                kind = "_"
        gap = w.x0 - prev.x1 if prev else 0.0
        # pdftotext splits words at spaces and at font changes; only the latter (a size or baseline change) can
        # be glued, so same-size neighbours keep their space unless they touch
        same = prev is not None and abs(w.h - prev.h) < 0.05 * H and abs(w.y1 - prev.y1) < 0.05 * H
        space = prev is not None and gap > (0.02 if same else 0.12) * min(H, max(prev.h, w.h))
        if (space and not kind and len(prev.text) == 1 and CAPS.fullmatch(prev.text) and CAPS.fullmatch(w.text)
                and w.h < 0.9 * prev.h and abs(w.y1 - prev.y1) < 0.15 * prev.h and gap < 0.5 * prev.h):
            space = False  # small caps: "S ECURITY" -> "SECURITY" (but "A MAC" stays: same size)
        if open_kind and kind != open_kind:
            out.append("}")
            open_kind = ""
        if space:
            out.append(" ")
        if kind and kind != open_kind:
            out.append(kind + "{")
            open_kind = kind
        out.append(w.text)
        prev = w
    if open_kind:
        out.append("}")
    return "".join(out)


PAGE_NUMBER = re.compile(r"[\s\-–—]*(?:page\s+)?(\d{1,4})(?:\s*(?:of|/)\s*\d{1,4})?[\s.\-–—]*", re.I)
HYPHEN_PREFIXES = {"non", "multi", "semi", "anti", "quasi", "pseudo", "self", "zero", "well", "two", "three",
                   "high", "low", "cross", "co", "post", "pre", "re", "sub", "inter", "intra"}


def furniture(pages):
    """Running headers, footers and page numbers: ids of lines to drop. Candidates are the two outermost lines at
    the top and bottom of each page, peeled from the edge inward. One goes if it is a page number (a bare number
    that runs with the PDF's page index on at least 3 pages, so a section number at the top of a page stays), or
    if the same text (digits aside, 4+ letters) sits at the same height on at least 3 pages and a fifth of them."""
    def key(line):
        return re.sub(r"\s+", " ", re.sub(r"\d+", "#", " ".join(w.text for w in line).lower())).strip()

    cands = []  # (page index, line, side, rank, height bucket, key, page number - page index)
    for i, (ph, blocks) in enumerate(pages):
        lines = [ln for b in blocks for ln in b if ln]
        if len(lines) < 3 or ph <= 0:
            continue
        top = sorted(lines, key=lambda ln: min(w.y0 for w in ln))[:2]
        bot = sorted(lines, key=lambda ln: -max(w.y1 for w in ln))[:2]
        for side, group in (("t", top), ("b", bot)):
            for rank, ln in enumerate(group):
                y = min(w.y0 for w in ln) if side == "t" else max(w.y1 for w in ln)
                if (y if side == "t" else ph - y) < 0.16 * ph:
                    m = PAGE_NUMBER.fullmatch(" ".join(w.text for w in ln))
                    cands.append((i, ln, side, rank, round(y / 3), key(ln), int(m.group(1)) - i if m else None))
    seen, offsets = collections.defaultdict(set), collections.Counter()
    for i, ln, side, rank, yb, k, off in cands:
        for d in (-1, 0, 1):
            seen[(side, yb + d, k)].add(i)
        if off is not None:
            offsets[(side, off)] += 1
    drop, dropped_outer = set(), set()
    for i, ln, side, rank, yb, k, off in sorted(cands, key=lambda c: c[3]):
        if rank == 1 and (i, side) not in dropped_outer:
            continue
        if ((off is not None and offsets[(side, off)] >= 3)
                or (len(re.findall(r"[^\W\d_]", k)) >= 4 and len(seen[(side, yb, k)]) >= max(3, 0.2 * len(pages)))):
            drop.add(id(ln))
            dropped_outer.add((i, side))
    return drop


def dehyphenate(lines, vocab, compounds):
    """Join words split at a line end. Kept as a compound ("zero-knowledge") when the paper writes it that way
    elsewhere, or when both halves are words of their own and the joined form never appears."""
    out, drop = list(lines), set()
    for i in range(len(out) - 1):
        m = re.search(r"([^\W\d_]+)-$", out[i])
        j = i + 1 if out[i + 1] or i + 2 >= len(out) else i + 2  # "" is a block end: the word may go on after it
        n = re.match(r"([^\W\d_]+)(\S*)\s*", out[j])
        if not m or not n or (j > i + 1 and not n.group(1)[0].islower()):
            continue
        if j > i + 1:
            drop.add(i + 1)  # one paragraph after all
        a, b = m.group(1), n.group(1)
        joined, compound = (a + b).lower(), f"{a}-{b}".lower()
        if compound in compounds:
            keep = True
        elif vocab.get(joined):
            keep = False
        elif b[0].isupper() and not a.isupper():
            keep = True
        else:
            keep = a.lower() in HYPHEN_PREFIXES or (len(a) >= 3 and len(b) >= 3 and vocab.get(a.lower())
                                                     and vocab.get(b.lower()))
        out[i] = out[i][:-1] + ("-" if keep else "") + n.group(1) + n.group(2)
        out[j] = out[j][n.end():]
        if not out[j]:
            drop.add(j)
    return [ln for k, ln in enumerate(out) if k not in drop]


def text_layer(pdf_path):
    """PDF -> list of page texts (index 0 = page 1), from pdftotext's word boxes: running headers, footers and
    page numbers dropped, sub/superscripts marked, small caps, line-end hyphens and dropped glyphs repaired."""
    pages = read_tsv(pdf_path)
    drop = furniture(pages)
    rendered = [[[render_line(ln) for ln in block if ln and id(ln) not in drop] for block in blocks]
                for _, blocks in pages]
    vocab, compounds = collections.Counter(), set()
    for blocks in rendered:
        for block in blocks:
            for ln in block:
                for tok in re.findall(r"[^\W\d_]+(?:-[^\W\d_]+)*-?", ln):
                    if tok.endswith("-"):
                        continue
                    parts = tok.split("-")
                    for p in parts:
                        vocab[p.lower()] += 1
                    if len(parts) > 1:
                        compounds.update("-".join(parts[j:j + 2]).lower() for j in range(len(parts) - 1))
    texts = []
    for blocks in rendered:
        # a word split at the end of a block goes on in the next one: dehyphenate the page's lines as one list,
        # with "" marking block ends
        flat = [ln for block in blocks if block for ln in block + [""]]
        texts.append(normalize(re.sub(r"\n{3,}", "\n\n", "\n".join(dehyphenate(flat, vocab, compounds)))))
    return glyph_repair(texts)


# English word list: Debian/Ubuntu's wamerican (apt-get install wamerican); macOS has a bigger one
DICTIONARY_PATH = os.environ.get("WORDS_FILE", "/usr/share/dict/words")
_dictionary = None


def dictionary():
    global _dictionary
    if _dictionary is None:
        try:
            with open(DICTIONARY_PATH, encoding="utf-8", errors="replace") as f:
                _dictionary = frozenset(w.strip().lower() for w in f)
        except OSError:
            _dictionary = frozenset()
    return _dictionary


def is_word(w):
    """w (lowercase) is an English word, or one with a plural, -ed, -ing or -ly ending."""
    d = dictionary()
    return (w in d or (w[-1:] == "s" and (w[:-1] in d or w[-2:] == "es" and w[:-2] in d))
            or (w.endswith("ed") and (w[:-2] in d or w[:-1] in d))
            or (w.endswith("ing") and (w[:-3] in d or w[:-3] + "e" in d)) or (w.endswith("ly") and w[:-2] in d))


def known_words(text):
    """(English dictionary words, words) among the page's words of 3+ letters: a text layer in a broken font
    encoding scores ~0, real text 0.5-1."""
    toks = [w.lower() for w in re.findall(r"[^\W\d_]{3,}", text)]
    return sum(is_word(w) for w in toks), len(toks)


LIGATURES = ("ffi", "ffl", "fi", "ff", "fl")
LOWER_WORD = re.compile(r"(?<![^\W\d_])[a-z]{2,}(?![^\W\d_])")
WORD_PAIR = re.compile(r"(?<![^\W\d_])(?=([A-Za-z]+)[ \n]([a-z]+)(?![^\W\d_]))")  # overlapping pairs


def _insertions(frag, inserts, min_len=5):
    """The first English word made by putting one of inserts somewhere in frag, or None."""
    for i in range(len(frag) + 1):
        for x in inserts:
            w = frag[:i] + x + frag[i:]
            if len(w) >= min_len and is_word(w):
                return w
    return None


def _apply(texts, fixes):
    """Replace whole words (and "a b" pairs) by their repaired forms, keeping a leading capital."""
    if not fixes:
        return texts
    alts = (re.escape(k).replace(r"\ ", r"[ \n]") for k in sorted(fixes, key=len, reverse=True))
    pat = re.compile(r"(?<![^\W\d_])(" + "|".join(alts) + r")(?![^\W\d_])", re.I)

    def sub(m):
        k = m.group(1).replace("\n", " ")
        w = fixes.get(k) or fixes.get(k.lower())
        if w is None:
            return k
        return w[0].upper() + w[1:] if k[0].isupper() else w

    return [pat.sub(sub, t) for t in texts]


def glyph_repair(texts):
    """Some old PDFs' fonts have no Unicode map for a few glyphs, so pdftotext drops them: ligatures
    ("nal", "coecient", "denition") or a letter ("se urity", "proto ols"). Detected per paper: many words
    that one insertion turns into English words, and next to no intact ones. Then those words are repaired."""
    if not dictionary():
        return texts
    # a dropped letter: one letter repairs far more words (and "a b" pairs) than any other
    words = collections.Counter(m.group(0) for t in texts for m in LOWER_WORD.finditer(t))
    unknown = {w: n for w, n in words.items() if not is_word(w)}
    total = sum(words.values())
    if total and sum(unknown.values()) > 0.06 * total:
        pairs = collections.Counter((m.group(1), m.group(2)) for t in texts for m in WORD_PAIR.finditer(t))
        # detected on words split where the letter was ("se urity"): sharp; repairs also single words ("hannel")
        score, split = collections.Counter(), collections.defaultdict(dict)
        for x in "abcdefghijklmnopqrstuvwxyz":
            for (a, b), n in pairs.items():
                halves_ok = not is_word(a.lower()) or b in unknown or (len(b) == 1 and b not in "ai")
                if halves_ok and len(a + b) >= 3 and is_word((a + x + b).lower()):
                    split[x][f"{a} {b}"] = (a + x + b).lower()
                    score[x] += n
        best = score.most_common(2)
        if best and best[0][1] >= 30 and best[0][1] >= 4 * (best[1][1] if len(best) > 1 else 0):
            x = best[0][0]
            fixes = {w: r for w in unknown if len(w) >= 3 and (r := _insertions(w, (x,)))}
            texts = _apply(texts, {**fixes, **split[x]})
            words = collections.Counter(m.group(0) for t in texts for m in LOWER_WORD.finditer(t))
    # dropped ligatures: many words need fi/ff/fl and almost none have one
    fixes = {w: r for w, n in words.items() if len(w) >= 3 and not is_word(w) and (r := _insertions(w, LIGATURES))}
    broken = sum(words[w] for w in fixes)
    intact = sum(n for w, n in words.items() if any(x in w for x in ("fi", "ff", "fl")))
    if broken >= 20 and intact * 10 <= broken:
        texts = _apply(texts, fixes)
    return texts


def ocr_page(pdf_path, page):
    with tempfile.TemporaryDirectory(prefix="oc-ocr-") as d:
        subprocess.run(["pdftoppm", "-r", str(OCR_DPI), "-gray", "-png", "-f", str(page), "-l", str(page),
                        "-singlefile", pdf_path, os.path.join(d, "p")], check=True, capture_output=True,
                       timeout=PDFTOTEXT_TIMEOUT_S)
        r = subprocess.run(["tesseract", os.path.join(d, "p.png"), "stdout", "-l", "eng", "--psm", "1"],
                           capture_output=True, timeout=PDFTOTEXT_TIMEOUT_S,
                           env={**os.environ, "OMP_THREAD_LIMIT": "1"})
    return normalize(r.stdout.decode("utf-8", "replace")) if r.returncode == 0 else ""


def has_image(pdf_path, page):
    """Does the page carry a raster image big enough to be a scanned page or text in a picture?"""
    r = subprocess.run(["pdfimages", "-list", "-f", str(page), "-l", str(page), pdf_path], capture_output=True,
                       timeout=PDFTOTEXT_TIMEOUT_S)
    for row in r.stdout.decode("utf-8", "replace").split("\n")[2:]:
        f = row.split()
        if len(f) > 4 and f[3].isdigit() and f[4].isdigit() and int(f[3]) >= 400 and int(f[4]) >= 400:
            return True
    return False


def ocr_fallback(pdf_path, texts):
    """Pages without a readable text layer get tesseract's reading of the page image instead, when that reads
    clearly better: a text layer in a font without a Unicode map (mostly English words < 25%), or a page with
    next to no words that is a scan or shows glyphs we can't read. -> (texts, pages read by OCR)"""
    if not ocr_available():
        return texts, 0
    out, n = list(texts), 0
    for i, t in enumerate(texts):
        k, total = known_words(t)
        if total >= 40 and k >= 0.25 * total:
            continue
        if total < 40 and k >= 20:
            continue
        if total < 40 and len(re.sub(r"\s", "", t)) < 300 and not has_image(pdf_path, i + 1):
            continue  # a figure, a table of numbers or a blank page
        o = ocr_page(pdf_path, i + 1)
        ko, totalo = known_words(o)
        if ko >= 20 and ko >= 2 * k and ko / max(totalo, 1) > k / max(total, 1) + 0.1:
            out[i], n = o, n + 1
    return out, n


def ocr_available():
    return bool(dictionary()) and shutil.which("tesseract") is not None


def tesseract_version():
    if not ocr_available():
        return None
    r = subprocess.run(["tesseract", "--version"], capture_output=True, text=True)
    m = re.search(r"tesseract v?(\S+)", r.stdout + r.stderr)
    return m.group(1) if m else "unknown"


def extractor_name():
    """docs.extractor: the tool versions and EXTRACTOR_REV. The on-upload container
    (pipeline/text_server.py) must name the same, or each re-extracts the other's papers."""
    tv = tesseract_version()
    return f"pdftotext {pdftotext_version()}{f'+tesseract {tv}' if tv else ''}/{EXTRACTOR_REV}"


def extract(pdf_path):
    """PDF -> list of page texts (index 0 = page 1, one per PDF page)."""
    return ocr_fallback(pdf_path, text_layer(pdf_path))[0]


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


class BrokenPdf(Exception):
    """The PDF the site serves is not a complete file (pdfcheck.py): a repair, not an extraction bug."""


def checked(pid, path):
    why = pdfcheck.problem(path)
    if why:
        raise BrokenPdf(f"{pid}: {why}")
    return path


def process(site, row, tmp, pdf_dir=None):
    """Download and extract one paper -> (row, sha256, pages, pages read by OCR)."""
    try:
        return _process(site, row, tmp, pdf_dir)
    except BrokenPdf:
        raise
    except Exception as e:
        raise RuntimeError(f"{row['id']}: {e}") from e


def _process(site, row, tmp, pdf_dir):
    pid = row["id"]
    if pdf_dir:
        path = os.path.join(pdf_dir, pid.replace("/", "-") + ".pdf")
        with open(path, "rb") as f:
            sha = hashlib.sha256(f.read()).hexdigest()
        return (row, sha, *ocr_fallback(checked(pid, path), text_layer(path)))
    path = os.path.join(tmp, pid.replace("/", "-") + ".pdf")
    try:
        sha = download(site, pid, path)
        return (row, sha, *ocr_fallback(checked(pid, path), text_layer(path)))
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


def paper_stmts(row, sha, pages, extractor, at, short=False):
    """Rowids go through CAST(? AS INTEGER): the Worker that runs these (worker/src/textjob.ts) binds
    numbers as REAL, and FTS5 uses a rowid constraint only against an INTEGER (else it scans).
    `short`: every statement stays short (for a SQL file: D1 refuses statements over 100 KB), so
    paper_fts takes its text from the pages just inserted instead of a literal."""
    year, num = int(row["year"]), int(row["num"])
    stmts = [("DELETE FROM paper_fts WHERE rowid = CAST(?1 AS INTEGER)", [page_rowid(year, num, 0)])]
    if not pages_current(row, sha):
        stmts.append(("DELETE FROM pages_fts WHERE rowid BETWEEN CAST(?1 AS INTEGER) AND CAST(?2 AS INTEGER)",
                      [page_rowid(year, num, 1), page_rowid(year, num, MAX_PAGE)]))
        for i, body in enumerate(pages):
            if body.strip():
                stmts.append(("INSERT INTO pages_fts (rowid, body) VALUES (CAST(?1 AS INTEGER), ?2)", [page_rowid(year, num, i + 1), body]))
    meta = [page_rowid(year, num, 0), row.get("title") or "", authors_text(row.get("authors")), row.get("abstract") or ""]
    if short:
        stmts.append(("INSERT INTO paper_fts (rowid, title, authors, abstract, body) "
                      f"SELECT CAST(?1 AS INTEGER), ?2, ?3, ?4, substr(coalesce(group_concat(body, char(10) || char(10)), ''), 1, {MAX_RANK_CHARS}) "
                      "FROM (SELECT body FROM pages_fts WHERE rowid BETWEEN CAST(?5 AS INTEGER) AND CAST(?6 AS INTEGER) ORDER BY rowid)",
                      meta + [page_rowid(year, num, 1), page_rowid(year, num, MAX_PAGE)]))
    else:
        stmts.append(("INSERT INTO paper_fts (rowid, title, authors, abstract, body) VALUES (CAST(?1 AS INTEGER), ?2, ?3, ?4, ?5)",
                      meta + ["\n\n".join(p for p in pages if p.strip())[:MAX_RANK_CHARS]]))
    stmts.append((
        "INSERT INTO docs (paper_id, pdf_sha256, extractor, pages, chars, extracted_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6) "
        "ON CONFLICT (paper_id) DO UPDATE SET pdf_sha256 = excluded.pdf_sha256, extractor = excluded.extractor, "
        "pages = excluded.pages, chars = excluded.chars, extracted_at = excluded.extracted_at",
        [row["id"], sha, extractor, len(pages), sum(len(p) for p in pages), at]))
    return stmts


def delete_stmts(pid):
    year, num = text_key(pid)
    return [("DELETE FROM pages_fts WHERE rowid BETWEEN CAST(?1 AS INTEGER) AND CAST(?2 AS INTEGER)", [page_rowid(year, num, 1), page_rowid(year, num, MAX_PAGE)]),
            ("DELETE FROM paper_fts WHERE rowid = CAST(?1 AS INTEGER)", [page_rowid(year, num, 0)]),
            ("DELETE FROM docs WHERE paper_id = ?1", [pid])]


class SqlOut:
    """Writes the statements to a SQL file (for `wrangler d1 execute --file` into an empty TEXT
    database) instead of running them: a bulk build that puts no load on the live database."""

    MAX_STMT = 99_000  # bytes; D1 refuses longer statements

    def __init__(self, path):
        self.f = open(path, "a", encoding="utf-8")

    def query(self, sql, params=()):
        return []

    def batch(self, stmts):
        for sql, params in stmts:
            line = LocalD1.inline(sql, params)
            while len(line.encode()) > self.MAX_STMT and sql.startswith("INSERT INTO pages_fts"):
                params = [params[0], params[1][: len(params[1]) * 9 // 10]]  # a pathological page
                line = LocalD1.inline(sql, params)
            self.f.write(line + ";\n")
        self.f.flush()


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
    ap.add_argument("--sql-out", help="append the TEXT statements to this SQL file (for an empty database) "
                                      "instead of writing them; extracts every paper with a PDF")
    ap.add_argument("--persist-to", help="with --local: wrangler state directory")
    ap.add_argument("--dry-run", action="store_true", help="extract, but write nothing")
    ap.add_argument("--shard", default="0/1", help="K/N: only papers whose number is K mod N (parallel runs)")
    args = ap.parse_args()
    m = re.fullmatch(r"(\d+)/(\d+)", args.shard)
    if not m or not 0 <= int(m.group(1)) < int(m.group(2)):
        raise SystemExit(f"--shard takes K/N with 0 <= K < N, not {args.shard!r}")
    shard_k, shard_n = int(m.group(1)), int(m.group(2))

    if not tesseract_version():
        log("no OCR: tesseract or the word list (apt-get install tesseract-ocr wamerican) is missing")
    extractor = extractor_name()
    if args.local:
        main_db, text_db = LocalD1("DB", args.persist_to), LocalD1("TEXT", args.persist_to)
    else:
        token = os.environ.get("CLOUDFLARE_API_TOKEN")
        text_id = os.environ.get("TEXT_DATABASE_ID")
        if not token or not (text_id or args.sql_out):
            raise SystemExit("CLOUDFLARE_API_TOKEN and TEXT_DATABASE_ID are required (or use --local)")
        account = os.environ.get("CF_ACCOUNT_ID") or DEFAULT_ACCOUNT
        main_db = D1(token, account, os.environ.get("D1_DATABASE_ID") or DEFAULT_DB)
        text_db = SqlOut(args.sql_out) if args.sql_out else D1(token, account, text_id)

    papers = main_db.query("SELECT id, year, num, lower(pdf_sha256) AS sha FROM papers "
                           "WHERE pdf_key IS NOT NULL ORDER BY year DESC, num DESC")
    manuscripts = main_db.query("SELECT m.id, lower(v.sha256) AS sha FROM manuscripts m JOIN manuscript_versions v ON v.manuscript_id = m.id "
                                "WHERE m.removed_at IS NULL AND v.file_key IS NOT NULL "
                                "AND v.v = (SELECT max(v) FROM manuscript_versions WHERE manuscript_id = m.id) ORDER BY m.created_at DESC")
    for m in manuscripts:
        m["year"], m["num"] = text_key(m["id"])
    papers = manuscripts + papers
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
        ids = ", ".join(f"?{j + 1}" for j in range(len(chunk)))
        meta = {m["id"]: m for m in main_db.query(
            f"SELECT id, title, authors, abstract FROM papers WHERE id IN ({ids}) "
            f"UNION ALL SELECT manuscript_id, title, authors, abstract FROM manuscript_versions v WHERE manuscript_id IN ({ids}) "
            "AND v = (SELECT max(v) FROM manuscript_versions WHERE manuscript_id = v.manuscript_id)",
            [p["id"] for p in chunk])}
        for p in chunk:
            p.update({k: meta.get(p["id"], {}).get(k) for k in ("title", "authors", "abstract")})

    if gone and not args.dry_run:
        for i in range(0, len(gone), 50):
            text_db.batch([s for pid in gone[i:i + 50] for s in delete_stmts(pid)])

    at = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    tmp = tempfile.mkdtemp(prefix="oc-text-")
    done = failed = 0
    broken = []  # served PDFs that are not complete files
    pending, pending_bytes = [], 0
    t0 = time.time()

    def flush():
        nonlocal pending, pending_bytes
        if pending and not args.dry_run:
            t = time.time()
            text_db.batch(pending)
            # N shards write in turn: each idles N times longer, so the database's total load stays put
            if not args.sql_out:
                time.sleep(IDLE * shard_n * (time.time() - t))
        pending, pending_bytes = [], 0

    try:
        with concurrent.futures.ThreadPoolExecutor(max_workers=args.workers) as pool:
            futs = [pool.submit(process, args.site, row, tmp, args.pdf_dir) for row in todo]
            for fut in concurrent.futures.as_completed(futs):
                try:
                    row, sha, pages, ocr = fut.result()
                except BrokenPdf as e:
                    broken.append(str(e))
                    log(f"  broken PDF: {e}")
                    continue
                except Exception as e:  # one bad PDF must not stop the run
                    failed += 1
                    log(f"  failed: {e}")
                    continue
                if not any(p.strip() for p in pages):
                    log(f"  {row['id']}: no text ({len(pages)} pages)")
                elif ocr:
                    log(f"  {row['id']}: {ocr} of {len(pages)} pages by OCR")
                stmts = paper_stmts(row, sha, pages, extractor, at, short=bool(args.sql_out))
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
    log(f"done: {done} extracted, {failed} failed, {len(broken)} broken PDFs, {time.time() - t0:.0f} s{' (dry run)' if args.dry_run else ''}")
    if broken:
        # The site serves these PDFs, cut off: take them off it (newest complete version, or none).
        ids = ",".join(sorted(b.split(":", 1)[0] for b in broken))
        print(f"::error::{len(broken)} PDFs the site serves are not complete files ({ids}). "
              f"Repair: python3 -I pipeline/repair_truncated.py plan --ids {ids}, read data/repair-truncated/report.md, then apply")
        sys.exit(1)
    if failed and failed > done // 10:
        print(f"::error::text extraction: {failed} of {done + failed} papers failed")
        sys.exit(1)


if __name__ == "__main__":
    try:
        main()
    except HarvestError as e:
        print(f"::error::{e}")
        sys.exit(1)
