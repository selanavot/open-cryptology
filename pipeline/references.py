#!/usr/bin/env python3
"""Match ePrint bibliographies in TEXT to ePrint papers and optional arXiv metadata. See docs/INGESTION.md."""

import argparse
import json
import os
import re
import sqlite3
import sys
import unicodedata
from collections import defaultdict
from contextlib import closing
from datetime import date, timedelta
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import log  # noqa: E402
from extract_text import MAX_PAGE, LocalD1, page_rowid, text_key  # noqa: E402
from harvest_remote import DEFAULT_ACCOUNT, DEFAULT_DB, D1, now_iso  # noqa: E402

HEADING = re.compile(r"^[ \t]*(?:\d+\.?[ \t]+)?(?:references|bibliography)[.:]?[ \t]*$", re.I | re.M)
APPENDIX = re.compile(r"^[ \t]*(?:appendix|appendices)\b", re.I | re.M)
# A PDF often puts spaces around every separator of a URL.
EPRINT = re.compile(r"\beprint\s*\.\s*iacr\s*\.\s*org\s*/\s*(\d{4})\s*/\s*(\d{1,6})\b", re.I)
# Normalize versioned URLs and "arXiv:..." to the work. Only accept IDs in the snapshot.
ARXIV = re.compile(
    r"\barxiv(?:\s*\.\s*org\s*/\s*(?:abs|pdf)\s*/\s*|\s*[:.]\s*|\s+)"
    r"(\d{4}\.\d{4,5}|[a-z.-]+/\d{7})(?:v\d+)?\b", re.I)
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
            names = [w[-1] for a in authors if a != "et al." and (w := words(a))]
            bucket = self.prefix[title[:3]]
            # Ambiguous title or no author evidence: only link by an explicit ID.
            bucket[title] = (p["id"], names) if names and title not in bucket else None

    def title_matches(self, terms):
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
                yield pid

    def references(self, source, text, arxiv=None):
        heading = HEADING.search(text)
        if not heading:
            return set(), []
        refs = APPENDIX.split(text[heading.end():], 1)[0]
        found, explicit, inferred = set(), set(), set()
        for entry in LABEL.split(refs):
            for year, num in EPRINT.findall(entry):
                pid = f"{year}/{int(num):03d}"
                if pid in self.ids:
                    found.add(pid)
            terms = tuple(words(entry))
            found.update(self.title_matches(terms))
            if arxiv:
                explicit.update(k.lower() for k in ARXIV.findall(entry))
                inferred.update(arxiv.catalog.title_matches(terms))
        found.discard(source)
        external = arxiv.resolve(source, found, explicit, inferred) if arxiv else []
        return found, external


class Arxiv:
    """Use a local metadata snapshot. Only cited records ever reach D1."""

    def __init__(self, db, papers):
        db.row_factory = sqlite3.Row
        self.db = db
        self.catalog = Catalog(db.execute(
            "SELECT id, title, authors FROM metadata WHERE topical AND NOT withdrawn"))
        self.local = {}
        for p in papers:
            title = "".join(words(p["title"]))
            if len(title) >= 12:
                self.local[title] = None if title in self.local else (p["id"], surnames(p["authors"]))

    def resolve(self, source, found, explicit, inferred):
        rows, linked = [], set()
        # Prefer an explicit ID when multiple preprints match the same local paper.
        for key in sorted(explicit | inferred, key=lambda k: (k not in explicit, k)):
            record = self.db.execute(
                "SELECT title, authors FROM metadata WHERE id = ? AND NOT withdrawn", (key,)).fetchone()
            if not record:
                continue
            title, authors = record
            local = self.local.get("".join(words(title)))
            pid = None
            if local and local[1] & surnames(authors):
                pid = local[0]
                if pid == source or pid in linked:
                    continue
                linked.add(pid)
                found.add(pid)
            rows.append([key, pid, title, authors, int(key in explicit)])
        return rows


def surnames(authors):
    return {w[-1] for a in json.loads(authors) if a != "et al." and (w := words(a))}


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
    """Bound TEXT reads by character count and DB batches to 100 statements (five per source)."""
    batch, size = [], 0
    for d in pending:
        if batch and (size + d["chars"] > 1_000_000 or len(batch) == 20):
            yield batch
            batch, size = [], 0
        y, n = text_key(d["paper_id"])
        batch.append([d["paper_id"], d["pdf_sha256"], d["extracted_at"],
                      page_rowid(y, n, 1), page_rowid(y, n, MAX_PAGE)])
        size += d["chars"]
    if batch:
        yield batch


def replace(pid, sha, extracted, at, refs, external):
    # Replacing the whole list also removes citations dropped in a revision.
    return [
        ("DELETE FROM paper_references WHERE citing_id = ?1", [pid]),
        ("INSERT INTO paper_references SELECT ?1, value FROM json_each(?2)", [pid, json.dumps(sorted(refs))]),
        ("DELETE FROM arxiv_references WHERE citing_id = ?1", [pid]),
        ("INSERT INTO arxiv_references (citing_id, arxiv_id, eprint_id, title, authors, by_id) "
         "SELECT ?1, value ->> 0, value ->> 1, value ->> 2, value ->> 3, value ->> 4 FROM json_each(?2)",
         [pid, json.dumps(external, ensure_ascii=False)]),
        ("INSERT OR REPLACE INTO reference_sources (paper_id, pdf_sha256, extracted_at, indexed_at) "
         "VALUES (?1, ?2, ?3, ?4)", [pid, sha.lower(), extracted, at]),
    ]


def sync(db, text, limit, dry_run=False, metadata=None):
    at = now_iso()
    # Revisit older bibliographies too, to pick up late deposits and title changes.
    cutoff = (date.fromisoformat(at[:10]) - timedelta(days=90)).isoformat()
    papers = db.query("SELECT id, title, authors, lower(pdf_sha256) AS sha FROM papers WHERE withdrawn = 0")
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
    if not pending:
        return 0, 0
    catalog = Catalog(papers)
    arxiv = Arxiv(metadata, papers) if metadata is not None else None
    processed = links = 0
    for batch in groups(d for _, d in pending[:limit]):
        pages = defaultdict(list)
        for row in text.query(PAGES, [json.dumps(batch)]):
            pages[row["paper_id"]].append(row["body"])
        stmts = []
        for pid, sha, extracted, *_ in batch:
            if pid not in pages:
                continue  # changed since the docs query; try again next time
            refs, external = catalog.references(pid, "\n".join(pages[pid]), arxiv)
            stmts.extend(replace(pid, sha, extracted, at, refs, external))
            processed += 1
            links += len(refs) + sum(r[1] is None for r in external)
        if not dry_run and stmts:
            db.batch(stmts)
    log("Dry run:" if dry_run else "Saved:", processed, "papers,", links, "links")
    return processed, links


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--remote", action="store_true", help="use the production D1 databases")
    parser.add_argument("--dry-run", action="store_true", help="match without saving")
    parser.add_argument("--limit", type=int, default=1000)
    parser.add_argument("--arxiv", type=Path, help="SQLite lookup built by arxiv_metadata.py")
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
    if args.arxiv:
        with closing(sqlite3.connect(args.arxiv.resolve().as_uri() + "?mode=ro", uri=True)) as metadata:
            sync(db, text, args.limit, args.dry_run, metadata)
    else:
        sync(db, text, args.limit, args.dry_run)


if __name__ == "__main__":
    main()
