#!/usr/bin/env python3
"""Monthly backfill of new ePrint matches. See docs/INGESTION.md."""

import argparse
import json
import os
import re
import sys
from collections import Counter, defaultdict
from datetime import date, timedelta
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import citations  # noqa: E402
import s2_archive  # noqa: E402
from common import FetchError, log  # noqa: E402
from harvest_remote import DEFAULT_ACCOUNT, DEFAULT_DB, D1, HarvestError  # noqa: E402

DIR = Path("data/citation-backfill")
PLAN = DIR / "plan.json"

# The first matched week is fixed at enqueue time. Use the latest preferred paper
# ID, including when the weekly job found a better record before the monthly run.
QUEUED = f"""
FROM meta AS q
JOIN papers AS p ON p.id = substr(q.key, {len(citations.PENDING) + 1})
JOIN citation_snapshots AS c ON c.paper_id = p.id AND c.week = (
    SELECT max(week) FROM citation_snapshots WHERE paper_id = p.id)
WHERE q.key GLOB '{citations.PENDING}*' AND p.withdrawn = 0 AND p.submitted IS NOT NULL
"""
SELECT = "SELECT p.id, substr(p.submitted,1,10) AS submitted, q.value AS first, c.s2_id AS sid " + QUEUED

# Repeat the identity check inside the transaction, including on a rerun of an old artifact.
GUARD = QUEUED + f"""
 AND q.key = '{citations.PENDING}' || ?1 AND q.value = ?2 AND c.s2_id = ?3
 AND substr(p.submitted,1,10) = ?4 AND q.value <= c.week
"""
INSERT = """
INSERT INTO citation_snapshots (paper_id,week,s2_id,citation_count,matched_by,fetched_at)
SELECT p.id, date(j.key,'-6 days','weekday 1'), p.s2_id, j.value, p.matched_by, j.key || 'T00:00:00Z'
FROM json_each(?5) AS j CROSS JOIN (SELECT p.id, c.s2_id, c.matched_by """ + GUARD + """) AS p
WHERE j.key >= ?4 AND j.key < ?2 AND j.type = 'integer' AND j.value >= 0
ON CONFLICT(paper_id,week) DO NOTHING
"""
FINISH = f"DELETE FROM meta WHERE key = '{citations.PENDING}' || ?1 AND EXISTS (SELECT 1 " + GUARD + ")"


def monday(day):
    d = date.fromisoformat(day)
    return (d - timedelta(days=d.weekday())).isoformat()


def resolve(ids):
    """Resolve exact paper IDs only. Redirects and ambiguous corpus IDs can be retried next month."""
    mapping = {}
    for start in range(0, len(ids), 500):
        batch = ids[start:start + 500]
        records = citations.ask(citations.BATCH + "?fields=corpusId", json.dumps({"ids": batch}).encode())
        if not isinstance(records, list) or len(records) != len(batch):
            raise FetchError("Incomplete Semantic Scholar ID lookup")
        for sid, row in zip(batch, records):
            if row and row.get("paperId") == sid and type(row.get("corpusId")) is int and row["corpusId"] > 0:
                mapping[sid] = row["corpusId"]
    used = Counter(mapping.values())
    return {sid: cid for sid, cid in mapping.items() if used[cid] == 1}


def plan(db):
    rows = [dict(row) for row in db.query(SELECT)]
    log(f"{len(rows)} live papers waiting for history")
    if not rows:
        return {"papers": [], "groups": []}
    for r in rows:
        if (not re.fullmatch(r"[0-9a-f]{40}", r["sid"]) or monday(r["first"]) != r["first"]
                or date.fromisoformat(r["submitted"]).isoformat() != r["submitted"]):
            raise HarvestError("Invalid queued match")
    # A paper submitted during the match week needs no search. Retire its queue
    # entry in the publish step, with the same live-record checks as every other paper.
    earlier = [r for r in rows if r["submitted"] < r["first"]]
    ids = Counter(r["sid"] for r in earlier)
    mapping = resolve(sorted(sid for sid, n in ids.items() if n == 1))
    papers = [r for r in rows if r["submitted"] >= r["first"] or r["sid"] in mapping]
    if len(papers) < len(rows):
        log(f"::warning::{len(rows) - len(papers)} unresolved matches remain queued")
    groups = []
    if mapping:
        calendar = s2_archive.manifest("release/", os.environ["S2_API_KEY"])
        if not calendar:
            raise FetchError("Missing release calendar")
        # A lagging archive may not even cover a new paper's submission yet.
        # Leave it queued until there is a release on or after that date.
        ready = [r for r in papers if r["submitted"] >= r["first"] or r["submitted"] <= calendar[-1]]
        if len(ready) < len(papers):
            log(f"{len(papers) - len(ready)} papers waiting for the archive to catch up")
        papers = ready
        windows = set()
        for r in papers:
            if r["submitted"] < r["first"]:
                r["cid"] = mapping[r["sid"]]
                windows.add((r["submitted"], r["first"]))
        groups = s2_archive.release_groups(calendar, windows)
    # Keep one empty job for the publish step when every paper has no prior releases.
    return {"papers": papers, "groups": groups or ([[]] if papers else [])}


def extract(plan, index, key):
    days = plan["groups"][index]
    targets = {r["cid"]: r["sid"] for r in plan["papers"] if "cid" in r
               and any(r["submitted"] <= day < r["first"] for day in days)}
    observations = {}
    for day, state in s2_archive.snapshots(days, targets, key):
        observations[day] = {targets[cid]: [cid, count] for cid, count in state.items() if count is not None}
        log(f"{day}: {len(observations[day])} exact Semantic Scholar IDs")
    return observations


def histories(plan, parts):
    """Validate every planned date before the first insert. Last release of each UTC week wins."""
    groups = plan["groups"]
    days = [day for group in groups for day in group]
    if days != sorted(set(days)) or len(parts) != len(groups):
        raise HarvestError("Incomplete archive groups")
    last = {monday(day): day for day in days}
    targets = {r["sid"]: r for r in plan["papers"] if "cid" in r}
    totals = defaultdict(dict)
    for group, part in zip(groups, parts):
        if sorted(part) != group:
            raise HarvestError("Dates do not match the release plan")
        for day, counts in part.items():
            for sid, (cid, count) in counts.items():
                r = targets.get(sid)
                if (not r or r["cid"] != cid or type(count) is not int or count < 0
                        or day < s2_archive.EARLIEST):
                    raise HarvestError("Invalid dated citation total")
                if last[monday(day)] == day and r["submitted"] <= day < r["first"]:
                    totals[r["id"]][day] = count
    return totals


def publish(db, plan, parts, dry_run):
    totals = histories(plan, parts)
    log(f"Verified {sum(map(len, totals.values()))} observations for {len(totals)} papers")
    if dry_run:
        log("Dry run. No writes.")
        return
    # A paper's complete history and queue removal commit together. If a later
    # batch fails, the next monthly run only has to plan the remaining papers.
    papers = plan["papers"]
    for start in range(0, len(papers), 20):
        stmts = []
        for r in papers[start:start + 20]:
            params = [r["id"], r["first"], r["sid"], r["submitted"]]
            if counts := totals.get(r["id"]):
                stmts.append((INSERT, [*params, json.dumps(counts)]))
            stmts.append((FINISH, params))
        db.batch(stmts)
    log(f"Live papers still queued: {len(db.query(SELECT))}")


def remote():
    return D1(os.environ["CLOUDFLARE_API_TOKEN"], os.environ.get("CF_ACCOUNT_ID") or DEFAULT_ACCOUNT,
              os.environ.get("D1_DATABASE_ID") or DEFAULT_DB)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("step", choices=["plan", "extract", "publish"])
    parser.add_argument("--group", type=int)
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()
    DIR.mkdir(parents=True, exist_ok=True)
    if args.step == "plan":
        data = plan(remote())
        PLAN.write_text(json.dumps(data))
        groups = data["groups"]
        log(f"{len(data['papers'])} papers, {sum(map(len, groups))} releases, {len(groups)} jobs")
        if output := os.environ.get("GITHUB_OUTPUT"):
            with open(output, "a") as f:
                print("groups=" + json.dumps(list(range(len(groups)))), file=f)
        return
    data = json.loads(PLAN.read_bytes())
    if args.step == "extract":
        if args.group is None or not 0 <= args.group < len(data["groups"]):
            parser.error("Expected a group in this plan")
        part = extract(data, args.group, os.environ.pop("S2_API_KEY"))
        (DIR / f"group-{args.group}.json").write_text(json.dumps(part))
    else:
        parts = [json.loads((DIR / f"group-{i}.json").read_bytes()) for i in range(len(data["groups"]))]
        publish(None if args.dry_run else remote(), data, parts, args.dry_run)


if __name__ == "__main__":
    main()
