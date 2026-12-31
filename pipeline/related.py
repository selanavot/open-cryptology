"""Build small candidate lists offline. Workers recheck the links before display."""
import json
from collections import Counter, defaultdict
from heapq import nsmallest
from math import sqrt

# Read by primary key, with no OFFSET scan or unbounded response from D1.
EDGES = """
SELECT r.citing_id, r.cited_id FROM paper_references r
JOIN reference_sources s ON s.paper_id = r.citing_id
JOIN papers src ON src.id = r.citing_id AND lower(src.pdf_sha256) = s.pdf_sha256
JOIN papers dest ON dest.id = r.cited_id
WHERE (r.citing_id, r.cited_id) > (?1, ?2)
  AND src.withdrawn = 0 AND dest.withdrawn = 0 AND src.pdf_key IS NOT NULL
ORDER BY r.citing_id, r.cited_id LIMIT 10000
"""


def candidates(pid, refs, citing):
    # Each two-hop path through a reference or a citing paper counts once.
    shared, together = Counter(), Counter()
    for ref in refs[pid]:
        shared.update(citing[ref])
    for source in citing[pid]:
        together.update(refs[source])
    direct = refs[pid] | citing[pid]
    modes = {"best": [], "shared": [], "together": []}
    for other in shared.keys() | together.keys():
        if pid == other or shared[other] + together[other] < 2:
            continue
        a = shared[other] / sqrt(len(refs[pid]) * len(refs[other])) if shared[other] else 0
        b = together[other] / sqrt(len(citing[pid]) * len(citing[other])) if together[other] else 0
        score = .45 * (a + b) + (.1 if other in direct else 0)
        modes["best"].append((-score, other))
        if a:
            modes["shared"].append((-a, other))
        if b:
            modes["together"].append((-b, other))
    # Preselect for each filter so an indirect result can still surface when
    # all ten leading matches have direct links. Break ties by canonical id.
    result = {}
    for mode, rows in modes.items():
        if rows:
            result[mode] = [i for _, i in nsmallest(10, rows)]
            indirect = nsmallest(10, (r for r in rows if r[1] not in direct))
            if indirect:
                result[mode + "_indirect"] = [i for _, i in indirect]
    return result


def refresh(db):
    refs, citing = defaultdict(set), defaultdict(set)
    after = ("", "")
    while batch := db.query(EDGES, after):
        for row in batch:
            after = src, dest = row["citing_id"], row["cited_id"]
            refs[src].add(dest)
            citing[dest].add(src)

    previous = {}
    last = ""
    while batch := db.query("SELECT paper_id, candidates FROM related_papers WHERE paper_id > ?1 ORDER BY paper_id LIMIT 1000", (last,)):
        previous.update((r["paper_id"], r["candidates"]) for r in batch)
        last = batch[-1]["paper_id"]
    pending = []
    changed = 0
    for pid in sorted(refs.keys() | citing.keys() | previous.keys()):
        choices = candidates(pid, refs, citing)
        if choices:
            value = json.dumps(choices, separators=(",", ":"))
            if value == previous.get(pid):
                continue
            pending.append(("INSERT OR REPLACE INTO related_papers VALUES (?1, ?2)", [pid, value]))
        elif pid in previous:
            pending.append(("DELETE FROM related_papers WHERE paper_id = ?1", [pid]))
        else:
            continue
        changed += 1
        if len(pending) == 50:
            db.batch(pending)
            pending = []
    if pending:
        db.batch(pending)
    return changed
