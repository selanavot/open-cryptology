#!/usr/bin/env python3
"""Weekly Semantic Scholar citation counts for ePrint papers. See docs/INGESTION.md.

  python3 -I pipeline/citations.py --dry-run   # local Wrangler DB
  python3 -I pipeline/citations.py --remote    # production, needs CLOUDFLARE_API_TOKEN

Set S2_API_KEY to use an individual quota. Titles are searched for in bulk, about 50 per request.
"""

import argparse
import json
import os
import re
import sys
import time
import urllib.parse
from collections import defaultdict
from datetime import date, timedelta

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import FetchError, log, polite_get  # noqa: E402
from extract_text import LocalD1  # noqa: E402
from harvest_remote import DEFAULT_ACCOUNT, DEFAULT_DB, D1, HarvestError, meta_stmt, now_iso  # noqa: E402
from venues import Papers, letters, words  # noqa: E402

BULK = "https://api.semanticscholar.org/graph/v1/paper/search/bulk"
VENUE = "IACR Cryptol. ePrint Arch."
BATCH = "https://api.semanticscholar.org/graph/v1/paper/batch"
FIELDS = "title,authors,externalIds,citationCount,year"
MAX_URL = 3900  # the API refuses request lines over 4094 bytes
ROTATION = 8  # weeks to search for every title once
SEARCH_MINUTES = 75  # then save what was found; the job has 120
PENDING = "citations_pending:"


def remote_db():
    token = os.environ.get("CLOUDFLARE_API_TOKEN")
    if not token:
        raise HarvestError("Missing CLOUDFLARE_API_TOKEN")
    return D1(token, os.environ.get("CF_ACCOUNT_ID") or DEFAULT_ACCOUNT,
              os.environ.get("D1_DATABASE_ID") or DEFAULT_DB)


def monday(day):
    """UTC week key for both live observations and dated releases."""
    d = date.fromisoformat(day)
    return (d - timedelta(days=d.weekday())).isoformat()


def ask(url, data=None):
    headers = {"User-Agent": "open-cryptology-citations/1.0 (https://opencryptology.org)"}
    if key := os.environ.get("S2_API_KEY"):
        headers["x-api-key"] = key
    if data is not None:
        headers["Content-Type"] = "application/json"
    return json.loads(polite_get(url, headers=headers, min_interval=1.5, timeout=60, data=data,
                                  max_tries=30, max_backoff=30))


def checked(record):
    if not isinstance(record, dict) or not record.get("paperId") or "citationCount" not in record:
        raise FetchError("Invalid Semantic Scholar paper record")
    return record


def search_url(params):
    return BULK + "?" + urllib.parse.urlencode({**params, "fields": FIELDS})


def search(params):
    """All records of one bulk search, following the opaque continuation token, and the estimated total."""
    records = []
    tokens = set()
    estimate = None
    while True:
        page = ask(search_url(params))
        if not isinstance(page, dict) or not isinstance(page.get("data"), list):
            raise FetchError("Invalid Semantic Scholar bulk response")
        if estimate is None:
            estimate = page.get("total")
        records += map(checked, page["data"])
        token = page.get("token")
        if not token:
            return records, estimate
        if not isinstance(token, str) or token in tokens or not page["data"]:
            raise FetchError("Invalid Semantic Scholar pagination")
        tokens.add(token)
        params = {**params, "token": token}


def eprint_records():
    """Semantic Scholar's ePrint list. Never publish a partial download."""
    records, estimate = search({"venue": VENUE})
    log(f"ePrint list: {len(records)} records (estimated total {estimate})")
    # The API calls total an estimate. Allow small changes while paging.
    if not records or (estimate and len(records) < 0.95 * estimate):
        raise FetchError(f"Incomplete Semantic Scholar download: {len(records)} of about {estimate}")
    return records


def batch_records(ids, fields):
    """Pair each requested ID with its response, including misses and redirects."""
    for i in range(0, len(ids), 500):
        batch = ids[i:i + 500]
        found = ask(BATCH + "?" + urllib.parse.urlencode({"fields": fields}),
                    json.dumps({"ids": batch}).encode())
        if not isinstance(found, list) or len(found) != len(batch):
            raise FetchError("Invalid Semantic Scholar batch response")
        yield from zip(batch, found)


def known_records(ids):
    """The records we matched in earlier weeks, by ID."""
    records = [checked(r) for _, r in batch_records(ids, FIELDS) if r is not None]
    log(f"Known records: {len(records)} of {len(ids)}")
    return records


def phrase(title):
    """A title as a quoted search phrase, or None when it is too short to be distinctive."""
    # Formulas are spelled differently there: use the longest run of words between them.
    runs = [re.findall(r"[^\W_]+", part) for part in re.split(r"\$[^$]*\$|\\[a-zA-Z]+", title)]
    longest = max(runs, key=len)[:12]
    return '"' + " ".join(longest) + '"' if len(longest) >= (3 if len(runs) == 1 else 5) else None


def any_phrase(phrases):
    """Records with any of these phrases. One phrase that is too broad fails the whole search with
    HTTP 400, so split until it is alone, and leave it out."""
    try:
        return search({"query": " | ".join(phrases)})[0]
    except FetchError as e:
        if not str(e).startswith("HTTP 400 "):
            raise
    if len(phrases) == 1:
        log(f"Too broad to search for: {phrases[0]}")
        return []
    half = len(phrases) // 2
    return any_phrase(phrases[:half]) + any_phrase(phrases[half:])


def title_records(titles):
    """Search for many titles per request. This finds a paper wherever it was published."""
    searches = []
    for quoted in filter(None, map(phrase, titles)):
        if searches and len(search_url({"query": " | ".join([*searches[-1], quoted])})) <= MAX_URL:
            searches[-1].append(quoted)
        else:
            searches.append([quoted])
    records = []
    stop = time.monotonic() + SEARCH_MINUTES * 60
    for i, phrases in enumerate(searches, 1):
        try:
            if time.monotonic() > stop:
                raise FetchError(f"giving up after {SEARCH_MINUTES} minutes")
            records += any_phrase(phrases)
        except FetchError as e:
            if not str(e).startswith("giving up"):
                raise
            # Busy: keep what was found. Papers still missing are searched for again next time.
            log(f"::warning::Title searches stopped at {i} of {len(searches)}: {str(e)[-120:]}")
            break
        if i % 25 == 0:
            log(f"Title searches: {i} of {len(searches)}")
    log(f"Titles: {len(titles)} papers, {len(searches)} searches, {len(records)} records")
    return records


def same_person(name, author):
    """Semantic Scholar often has initials ("C. Komlo"): compare the family name and first initial."""
    parts = [p for p in map(letters, re.split(r"[\s\-]+", name)) if p]
    known = words(author)
    return bool(parts) and (letters(name) == letters(author)
                            or (parts[-1] in known and parts[0][0] in {w[0] for w in known}))


def numbers(title):
    """What tells part II from part I, or v2 from v1."""
    return sorted(re.findall(r"\d+|\b[IVX]+\b", title))


def near_title(record, papers):
    """The one paper this ePrint record must be although its title was edited, or None."""
    title = record.get("title") or ""
    who = [(name, re.split(r"[\s\-]+", name)[-1])
           for a in record.get("authors") or [] if (name := (a.get("name") or "").strip())]
    near = [p for shared, like, p in papers.candidates(title, who) if shared >= 0.99 and like >= 0.9]
    if len(near) != 1:
        return None
    pid, _, _, ours, _ = near[0]
    close = record.get("year") and abs(record["year"] - int(pid[:4])) <= 1
    return pid if close and numbers(ours) == numbers(title) else None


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


def gather(papers, venues, known, week, every_title=False):
    """Every match to save. `known` lists the record IDs matched in earlier weeks."""
    listed = eprint_records()
    have = {r["paperId"] for r in listed}
    records = listed + known_records(sorted(set(known) - have))
    found = {row[0] for row in match(papers, venues, records)}
    # Search for the papers still missing, and for some of the others: their published version may
    # have a record of its own, with more citations.
    turn = week.toordinal() // 7 % ROTATION
    missing = [p["title"] for p in papers if p["id"] not in found]
    others = [p["title"] for p in papers
              if p["id"] in found and (every_title or int(p["id"][5:]) % ROTATION == turn)]
    records += title_records(missing + others)
    rows = match(papers, venues, records)

    found = {row[0] for row in rows}
    used = {row[1] for row in rows}
    likely = Papers([p for p in papers if p["id"] not in found])
    near = {}
    for record in listed:
        if record["paperId"] not in used and record["citationCount"] is not None:
            if pid := near_title(record, likely):
                option = (record["citationCount"], record["paperId"])
                near[pid] = max(near.get(pid, option), option)
    log(f"Matched by title: {len(rows)}. By a nearly identical title: {len(near)}")
    return sorted(rows + [(pid, s2_id, count, "title_author") for pid, (count, s2_id) in near.items()])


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


def sync(db, dry_run=False, every_title=False):
    papers = db.query("SELECT id, title, authors FROM papers WHERE withdrawn = 0")
    venues = db.query("SELECT v.doi, v.paper_id FROM venue_papers v JOIN papers p ON p.id = v.paper_id "
                      "WHERE p.withdrawn = 0")
    if not papers:
        raise HarvestError("No live ePrint papers in DB")
    # One primary-key lookup per paper instead of grouping every archived week.
    known = {r["paper_id"]: r["s2_id"] for r in db.query(
        "SELECT id AS paper_id, (SELECT s2_id FROM citation_snapshots "
        "WHERE paper_id=p.id ORDER BY week DESC LIMIT 1) AS s2_id FROM papers AS p") if r["s2_id"]}
    at = now_iso()
    week = monday(at[:10])
    rows = gather(papers, venues, known.values(), date.fromisoformat(week), every_title)
    if not rows:
        raise HarvestError("No ePrint matches with citation counts")
    new = [pid for pid, *_ in rows if pid not in known]
    summary = {"week": week, "fetched_at": at, "papers": len(papers), "matched": len(rows), "new": len(new),
               "by_doi": sum(row[3] == "doi" for row in rows)}
    if not dry_run:
        stmts = [(UPSERT, [json.dumps(rows[i:i + 500], separators=(",", ":")), week, at])
                 for i in range(0, len(rows), 500)]
        # Record the first live week atomically with the match. Retries and a different
        # preferred version of a previously matched paper must not restart its history.
        for i in range(0, len(new), 500):
            stmts.append(("INSERT OR IGNORE INTO meta(key, value) SELECT ?1 || value, ?2 FROM json_each(?3)",
                          [PENDING, week, json.dumps(new[i:i + 500])]))
        db.batch([*stmts, meta_stmt("citations_last_run", json.dumps(summary))])
    log("Dry run:" if dry_run else "Saved:", json.dumps(summary))
    return summary


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--remote", action="store_true", help="use the D1 HTTP API instead of local Wrangler")
    parser.add_argument("--dry-run", action="store_true", help="fetch and match without writing")
    parser.add_argument("--every-title", action="store_true",
                        help="search for all titles, not only missing papers and this week's share")
    args = parser.parse_args()
    try:
        db = remote_db() if args.remote else LocalD1("DB")
        sync(db, args.dry_run, args.every_title)
    except (FetchError, HarvestError, ValueError) as e:
        raise SystemExit(f"::error::Citation sync failed: {e}") from e


if __name__ == "__main__":
    main()
