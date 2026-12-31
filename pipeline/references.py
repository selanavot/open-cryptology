#!/usr/bin/env python3
"""Match ePrint bibliographies in TEXT to ePrint papers in DB. See docs/INGESTION.md."""

import argparse
import json
import os
import re
import sys
import unicodedata
from collections import defaultdict
from datetime import date, timedelta

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from related import refresh  # noqa: E402
from common import log  # noqa: E402
from extract_text import MAX_PAGE, LocalD1, page_rowid, text_key  # noqa: E402
from harvest_remote import DEFAULT_ACCOUNT, DEFAULT_DB, D1, now_iso  # noqa: E402

HEADING = re.compile(r"^[ \t]*(?:\d+\.?[ \t]+)?(?:references|bibliography)[.:]?[ \t]*$", re.I | re.M)
APPENDIX = re.compile(r"^[ \t]*(?:appendix|appendices)\b", re.I | re.M)
# A PDF often puts spaces around every separator of a URL.
EPRINT = re.compile(r"\beprint\s*\.\s*iacr\s*\.\s*org\s*/\s*(\d{4})\s*/\s*(\d{1,6})\b", re.I)
# Four digits followed by a period are often the year on a wrapped line.
LABEL = re.compile(r"^[ \t]*(?:\[[^\]\n]{1,40}\]|\d{1,3}\.)(?=\s|$)", re.M)


def words(s):
    s = unicodedata.normalize("NFKD", s.casefold().replace("ı", "i"))
    return re.findall(r"[a-z0-9]+", re.sub(r"[\u0300-\u036f]", "", s))


class Catalog:
    """Look up candidate titles by their first three words instead of trying every title per PDF."""

    def __init__(self, papers):
        self.ids = set()
        self.prefix = defaultdict(dict)
        for p in papers:
            self.ids.add(p["id"])
            title = tuple(words(p["title"]))
            if len(title) < 4 or sum(map(len, title)) < 24:
                continue
            authors = json.loads(p["authors"])
            names = [w[-1] for a in authors if (w := words(a))]
            bucket = self.prefix[title[:3]]
            # Ambiguous title or no author evidence: only link by an explicit ID.
            bucket[title] = (p["id"], names) if names and title not in bucket else None

    def references(self, source, text):
        heading = HEADING.search(text)
        if not heading:
            return set()
        refs = APPENDIX.split(text[heading.end():], 1)[0]
        found = set()
        for entry in LABEL.split(refs):
            for year, num in EPRINT.findall(entry):
                pid = f"{year}/{int(num):03d}"
                if pid in self.ids:
                    found.add(pid)
            terms = tuple(words(entry))
            for i in range(1, len(terms) - 3):
                candidates = self.prefix.get(terms[i:i + 3])
                if not candidates:
                    continue
                # Prefer the complete title over a shorter work with the same opening words.
                title = max((t for t in candidates if terms[i:i + len(t)] == t), key=len, default=None)
                if not title or not candidates[title]:
                    continue
                pid, names = candidates[title]
                before = terms[max(0, i - 32):i]
                if names[0] not in before:
                    continue
                if len(names) == 1 or before[-2:] == ("et", "al") or any(n in before for n in names[1:]):
                    found.add(pid)
        found.discard(source)
        return found


# Rowid constraints must be integers for FTS5. Join docs in the same statement so
# an extraction racing this job cannot put new text under an old PDF's hash.
PAGES = """
SELECT d.paper_id, f.rowid, f.body
FROM json_each(?1) b CROSS JOIN docs d CROSS JOIN pages_fts f
WHERE d.paper_id = json_extract(b.value, '$[0]')
  AND d.pdf_sha256 = json_extract(b.value, '$[1]')
  AND d.extracted_at = json_extract(b.value, '$[2]')
  AND f.rowid BETWEEN CAST(json_extract(b.value, '$[3]') AS INTEGER)
                  AND CAST(json_extract(b.value, '$[4]') AS INTEGER)
ORDER BY d.paper_id, f.rowid
"""


def groups(pending):
    """Bound TEXT reads by character count and DB writes by number of sources."""
    batch, size = [], 0
    for d in pending:
        if batch and (size + d["chars"] > 1_000_000 or len(batch) == 32):
            yield batch
            batch, size = [], 0
        y, n = text_key(d["paper_id"])
        batch.append([d["paper_id"], d["pdf_sha256"], d["extracted_at"],
                      page_rowid(y, n, 1), page_rowid(y, n, MAX_PAGE)])
        size += d["chars"]
    if batch:
        yield batch


def replace(pid, sha, extracted, at, refs):
    # Replacing the whole list also removes citations dropped in a revision.
    return [
        ("DELETE FROM paper_references WHERE citing_id = ?1", [pid]),
        ("INSERT INTO paper_references SELECT ?1, value FROM json_each(?2)", [pid, json.dumps(sorted(refs))]),
        ("INSERT OR REPLACE INTO reference_sources (paper_id, pdf_sha256, extracted_at, indexed_at) "
         "VALUES (?1, ?2, ?3, ?4)", [pid, sha.lower(), extracted, at]),
    ]


def sync(db, text, limit, dry_run=False):
    at = now_iso()
    # Revisit older bibliographies too, to pick up late deposits and title changes.
    cutoff = (date.fromisoformat(at[:10]) - timedelta(days=90)).isoformat()
    papers = db.query("SELECT id, title, authors, lower(pdf_sha256) AS sha FROM papers WHERE withdrawn = 0")
    catalog = Catalog(papers)
    current = {p["id"]: p["sha"] for p in papers}
    seen = {r["paper_id"]: r for r in db.query("SELECT * FROM reference_sources")}
    pending = []
    for d in text.query("SELECT paper_id, pdf_sha256, extracted_at, chars FROM docs WHERE chars > 0"):
        pid = d["paper_id"]
        if current.get(pid) != d["pdf_sha256"].lower():
            continue
        prev = seen.get(pid)
        changed = not prev or (prev["pdf_sha256"], prev["extracted_at"]) != (current[pid], d["extracted_at"])
        if changed or prev["indexed_at"] < cutoff:
            pending.append(("" if changed else prev["indexed_at"], d))
    pending.sort(key=lambda pair: (pair[0], page_rowid(*text_key(pair[1]["paper_id"]), 0)))
    log(f"{len(pending)} bibliographies due, processing up to {limit}")
    processed = links = 0
    for batch in groups(d for _, d in pending[:limit]):
        pages = defaultdict(list)
        for row in text.query(PAGES, [json.dumps(batch)]):
            pages[row["paper_id"]].append(row["body"])
        stmts = []
        for pid, sha, extracted, *_ in batch:
            if pid not in pages:
                continue  # changed since the docs query; try again next time
            refs = catalog.references(pid, "\n".join(pages[pid]))
            stmts.extend(replace(pid, sha, extracted, at, refs))
            processed += 1
            links += len(refs)
        if not dry_run and stmts:
            db.batch(stmts)
    log("Dry run:" if dry_run else "Saved:", processed, "papers,", links, "links")
    return processed, links


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--remote", action="store_true", help="use the production D1 databases")
    parser.add_argument("--dry-run", action="store_true", help="match without saving")
    parser.add_argument("--limit", type=int, default=1000)
    args = parser.parse_args()
    if args.limit <= 0:
        parser.error("--limit must be positive")
    if args.remote:
        token = os.environ.get("CLOUDFLARE_API_TOKEN")
        text_id = os.environ.get("TEXT_DATABASE_ID")
        if not token or not text_id:
            raise SystemExit("CLOUDFLARE_API_TOKEN and TEXT_DATABASE_ID are required")
        account = os.environ.get("CF_ACCOUNT_ID") or DEFAULT_ACCOUNT
        db = D1(token, account, os.environ.get("D1_DATABASE_ID") or DEFAULT_DB)
        text = D1(token, account, text_id)
    else:
        db, text = LocalD1("DB"), LocalD1("TEXT")
    sync(db, text, args.limit, args.dry_run)
    if not args.dry_run:
        log("Related paper lists changed:", refresh(db))


if __name__ == "__main__":
    main()
