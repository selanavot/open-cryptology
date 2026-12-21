#!/usr/bin/env python3
"""Weekly Semantic Scholar citation counts for ePrint papers. See docs/INGESTION.md.

  python3 -I pipeline/citations.py --dry-run   # local Wrangler DB
  python3 -I pipeline/citations.py --remote    # production, needs CLOUDFLARE_API_TOKEN

Set S2_API_KEY to use an individual quota. No paper-by-paper API requests.
"""

import argparse
import json
import os
import re
import sys
import urllib.parse
from collections import defaultdict
from datetime import date, timedelta

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import FetchError, log, polite_get  # noqa: E402
from extract_text import LocalD1  # noqa: E402
from harvest_remote import DEFAULT_ACCOUNT, DEFAULT_DB, D1, HarvestError, meta_stmt, now_iso  # noqa: E402
from venues import letters, words  # noqa: E402

BULK = "https://api.semanticscholar.org/graph/v1/paper/search/bulk"
VENUE = "IACR Cryptol. ePrint Arch."
# A paper Semantic Scholar knows as published is filed under its conference or journal, not ePrint.
PUBLISHED = (
    "International Conference on the Theory and Application of Cryptographic Techniques",
    "Annual International Cryptology Conference",
    "International Conference on the Theory and Application of Cryptology and Information Security",
    "Theory of Cryptography Conference",
    "International Conference on Theory and Practice of Public Key Cryptography",
    "Journal of Cryptology",
    "IACR Trans. Cryptogr. Hardw. Embed. Syst.",
    "IACR Transactions on Symmetric Cryptology",
    "IACR Commun. Cryptol.",
    "Workshop on Cryptographic Hardware and Embedded Systems",
    "Fast Software Encryption Workshop",
    "IEEE Symposium on Security and Privacy",
    "Conference on Computer and Communications Security",
    "USENIX Security Symposium",
    "Network and Distributed System Security Symposium",
    "IEEE European Symposium on Security and Privacy",
    "European Symposium on Research in Computer Security",
    "ACM Asia Conference on Computer and Communications Security",
    "IEEE Computer Security Foundations Symposium",
    "Proceedings on Privacy Enhancing Technologies",
    "Financial Cryptography",
    "International Conference on Applied Cryptography and Network Security",
    "The Cryptographer's Track at RSA Conference",
    "International Conference on Selected Areas in Cryptography",
    "International Conference on Security and Cryptography for Networks",
    "International Conference on Cryptology in India",
    "International Conference on Post-Quantum Cryptography",
    "Information Security and Cryptology",
    "Des. Codes Cryptogr.",
    "Cryptography and Communications",
    "IEEE Transactions on Information Forensics and Security",
    "IEEE Transactions on Information Theory",
    "Symposium on the Theory of Computing",
    "IEEE Annual Symposium on Foundations of Computer Science",
    "Information Technology Convergence and Services",
    "ACM Symposium on Principles of Distributed Computing",
)
FIELDS = "title,authors,externalIds,citationCount"


def venue_records(venue=VENUE):
    """One venue's records, following the opaque continuation token. Never publish a partial download."""
    headers = {"User-Agent": "open-cryptology-citations/1.0 (https://opencryptology.org)"}
    if key := os.environ.get("S2_API_KEY"):
        headers["x-api-key"] = key
    params = {"venue": venue, "fields": FIELDS}
    tokens = set()
    seen = set()
    received = 0
    estimate = None
    while True:
        url = BULK + "?" + urllib.parse.urlencode(params)
        page = json.loads(polite_get(url, headers=headers, min_interval=2, timeout=60))
        if not isinstance(page, dict) or not isinstance(page.get("data"), list):
            raise FetchError("Invalid Semantic Scholar bulk response")
        if estimate is None:
            estimate = page.get("total")
        received += len(page["data"])
        for record in page["data"]:
            if not isinstance(record, dict) or not record.get("paperId") or "citationCount" not in record:
                raise FetchError("Invalid Semantic Scholar paper record")
            if record["paperId"] not in seen:
                seen.add(record["paperId"])
                yield record
        token = page.get("token")
        if not token:
            break
        if not isinstance(token, str) or token in tokens or not page["data"]:
            raise FetchError("Invalid Semantic Scholar pagination")
        tokens.add(token)
        params["token"] = token
    log(f"{venue}: {len(seen)} records (estimated total {estimate})")
    # The API calls total an estimate. Allow small changes while paging.
    if estimate and received < 0.95 * estimate:
        raise FetchError(f"Incomplete Semantic Scholar download: {received} of about {estimate}")
    # A conference may be renamed there; without the ePrint list there is nothing to publish.
    if not seen and venue == VENUE:
        raise FetchError("No ePrint records on Semantic Scholar")


def all_records():
    seen = set()
    for venue in (VENUE, *PUBLISHED):
        for record in venue_records(venue):
            if record["paperId"] not in seen:
                seen.add(record["paperId"])
                yield record


def same_person(name, author):
    """Semantic Scholar often has initials ("C. Komlo"): compare the family name and first initial."""
    parts = [p for p in map(letters, re.split(r"[\s\-]+", name)) if p]
    known = words(author)
    return bool(parts) and (letters(name) == letters(author)
                            or (parts[-1] in known and parts[0][0] in {w[0] for w in known}))


def match(papers, venues, records):
    """A known DOI, else the exact normalized title and an author in common.

    Skip records that fit several papers. Semantic Scholar may hold a paper twice, as the preprint
    and as published: use the record with the most citations. Never sum them, since the same
    citing paper may be in both.
    """
    by_doi = defaultdict(set)
    by_title = defaultdict(list)
    for row in venues:
        by_doi[row["doi"].lower()].add(row["paper_id"])
    for row in papers:
        if title := letters(row["title"]):
            by_title[title].append((row["id"], json.loads(row["authors"])))

    best = {}
    for record in records:
        count = record["citationCount"]
        if count is None:
            continue
        if type(count) is not int or count < 0:
            raise FetchError("Invalid Semantic Scholar citation count")
        doi = (record.get("externalIds") or {}).get("DOI") or ""
        ids = by_doi.get(doi.lower())
        method = "doi"
        if not ids:
            method = "title_author"
            names = [author.get("name") or "" for author in record.get("authors") or []]
            ids = {pid for pid, authors in by_title.get(letters(record.get("title") or ""), ())
                   if any(same_person(name, author) for name in names for author in authors)}
        if len(ids) == 1:
            pid, = ids
            option = (count, method == "doi", record["paperId"], method)
            best[pid] = max(best.get(pid, option), option)
    return sorted((pid, s2_id, count, method) for pid, (count, _, s2_id, method) in best.items())


# One bound JSON array per chunk keeps both the statement and parameter count small.
# All chunks and the successful-run marker go to D1 in a single transactional batch.
UPSERT = """
INSERT INTO citation_snapshots (paper_id, week, s2_id, citation_count, matched_by, fetched_at)
SELECT json_extract(value, '$[0]'), ?2, json_extract(value, '$[1]'),
       json_extract(value, '$[2]'), json_extract(value, '$[3]'), ?3
FROM json_each(?1) WHERE true
ON CONFLICT(paper_id, week) DO UPDATE SET
  s2_id = excluded.s2_id, citation_count = excluded.citation_count,
  matched_by = excluded.matched_by, fetched_at = excluded.fetched_at
WHERE excluded.fetched_at >= citation_snapshots.fetched_at
"""


def sync(db, dry_run=False):
    papers = db.query("SELECT id, title, authors FROM papers WHERE withdrawn = 0")
    venues = db.query("SELECT v.doi, v.paper_id FROM venue_papers v JOIN papers p ON p.id = v.paper_id "
                      "WHERE p.withdrawn = 0")
    if not papers:
        raise HarvestError("No live ePrint papers in DB")
    rows = match(papers, venues, all_records())
    if not rows:
        raise HarvestError("No ePrint matches with citation counts")
    at = now_iso()
    day = date.fromisoformat(at[:10])
    week = (day - timedelta(days=day.weekday())).isoformat()
    summary = {"week": week, "fetched_at": at, "papers": len(papers), "matched": len(rows),
               "by_doi": sum(row[3] == "doi" for row in rows)}
    if not dry_run:
        stmts = [(UPSERT, [json.dumps(rows[i:i + 500], separators=(",", ":")), week, at])
                 for i in range(0, len(rows), 500)]
        db.batch([*stmts, meta_stmt("citations_last_run", json.dumps(summary))])
    log("Dry run:" if dry_run else "Saved:", json.dumps(summary))
    return summary


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--remote", action="store_true", help="use the D1 HTTP API instead of local Wrangler")
    parser.add_argument("--dry-run", action="store_true", help="fetch and match without writing")
    args = parser.parse_args()
    if args.remote:
        token = os.environ.get("CLOUDFLARE_API_TOKEN")
        if not token:
            parser.error("--remote requires CLOUDFLARE_API_TOKEN")
        db = D1(token, os.environ.get("CF_ACCOUNT_ID") or DEFAULT_ACCOUNT,
                os.environ.get("D1_DATABASE_ID") or DEFAULT_DB)
    else:
        db = LocalD1("DB")
    try:
        sync(db, args.dry_run)
    except (FetchError, HarvestError, ValueError) as e:
        raise SystemExit(f"::error::Citation sync failed: {e}") from e


if __name__ == "__main__":
    main()
