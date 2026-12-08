#!/usr/bin/env python3
"""Take truncated PDFs off the site: papers whose default PDF, or one of whose versions, is not a
complete file (see pipeline/pdfcheck.py: Wayback captures cut off at crawl time, at 1 or 5 MiB).

Every copy is read from the mirror itself (the site serves each stored version at
/YYYY/NNN/versions/STAMP.pdf), never from eprint.iacr.org. State goes to data/repair-truncated/
(gitignored).

  plan      Dry run. For each candidate paper, downloads every version we hold and checks it.
            Candidates: --ids, plus with --scan every paper whose default PDF or a version has a
            round size (1, 2, 5 or 10 MiB). Per paper:
              - broken versions are listed for removal;
              - if the default PDF is broken, the newest complete version replaces it; with none,
                the paper loses its PDF (it shows in /missing and asks for an upload).
            "May be outdated" is set on a replacement if it already was, if ePrint changed the
            paper after the replacement was captured, or if the broken copy is a different, later
            file (not the start of the replacement), so the paper asks for an upload. It is never
            cleared, and never set on withdrawn papers.
            -> plan.json, report.md, before.json (the rows as they were, for a rollback)
  apply     Carries out plan.json in D1: repoints each paper (only if its PDF is still the broken
            one the plan saw), records a paper.version event for the replacement, and deletes the
            broken `versions` rows. Nothing is deleted from R2.
  delete-r2 Deletes the broken objects from R2 once no paper or version points to them.
            Requires --confirm.

  python3 -I pipeline/repair_truncated.py plan --ids 2009/516,2014/802
  python3 -I pipeline/repair_truncated.py plan --scan
  python3 -I pipeline/repair_truncated.py apply
  python3 -I pipeline/repair_truncated.py delete-r2 --confirm

Production D1 (--remote) by default; --local for the dev database. Afterwards, re-extract the
repaired papers' text: run the "Paper text" workflow with their ids (apply prints them).
"""

import argparse
import json
import os
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import pdfcheck  # noqa: E402
from common import DATA_DIR, R2_BUCKET, USER_AGENT, _wrangler, d1_exec_statements, d1_query, log, sql_lit  # noqa: E402

RDIR = os.path.join(DATA_DIR, "repair-truncated")
FILES = os.path.join(RDIR, "files")
PLAN = os.path.join(RDIR, "plan.json")
BEFORE = os.path.join(RDIR, "before.json")
REPORT = os.path.join(RDIR, "report.md")
SITE = os.environ.get("SITE", "https://opencryptology.org").rstrip("/")


def jd(iso):
    return datetime.fromisoformat(iso.replace("Z", "+00:00")) if iso else None


def in_list(xs):
    return ",".join(sql_lit(x) for x in xs)


def fetch(url, dest):
    """Download url to dest once (kept for re-runs). Returns the path, or None on 404/410."""
    if os.path.exists(dest) and os.path.getsize(dest) > 0:
        return dest
    for attempt in range(4):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
            with urllib.request.urlopen(req, timeout=180) as r, open(dest + ".part", "wb") as f:
                while chunk := r.read(1 << 20):
                    f.write(chunk)
            os.replace(dest + ".part", dest)
            return dest
        except urllib.error.HTTPError as e:
            if e.code in (404, 410):
                return None
            if attempt == 3:
                raise
        except (urllib.error.URLError, OSError):
            if attempt == 3:
                raise
        time.sleep(5 * 2**attempt)


def candidates(args, remote):
    ids = [i.strip() for i in (args.ids or "").split(",") if i.strip()]
    if args.scan:
        sizes = ",".join(str(s) for s in pdfcheck.ROUND_SIZES)
        rows = d1_query(f"SELECT id FROM papers WHERE pdf_size IN ({sizes}) UNION "
                        f"SELECT paper_id FROM versions WHERE size IN ({sizes})", remote=remote)
        ids += [r["id"] for r in rows]
    return sorted(set(ids))


def plan(args):
    remote = not args.local
    ids = candidates(args, remote)
    if not ids:
        sys.exit("no candidates: pass --ids or --scan")
    os.makedirs(FILES, exist_ok=True)
    papers = {p["id"]: p for p in d1_query(
        "SELECT id, updated, withdrawn, pdf_key, pdf_sha256, pdf_size, pdf_source, pdf_source_date, pdf_maybe_stale "
        f"FROM papers WHERE id IN ({in_list(ids)})", remote=remote)}
    versions = d1_query(
        "SELECT paper_id, stamp, r2_key, sha256, size, source, source_url, captured_at, added_at "
        f"FROM versions WHERE paper_id IN ({in_list(ids)}) ORDER BY paper_id, captured_at DESC, id DESC", remote=remote)
    by_paper = {}
    for v in versions:
        by_paper.setdefault(v["paper_id"], []).append(v)

    actions = []
    for pid in ids:
        p = papers.get(pid)
        if not p or not p["pdf_key"] and not by_paper.get(pid):
            continue
        checked = []
        for v in by_paper.get(pid, []):
            path = fetch(f"{SITE}/{pid}/versions/{v['stamp']}.pdf", os.path.join(FILES, f"{pid.replace('/', '-')}_{v['stamp']}.pdf"))
            checked.append({**v, "path": path, "problem": pdfcheck.problem(path) if path else "not served (404)"})
        default = next((v for v in checked if v["r2_key"] == p["pdf_key"]), None)
        if p["pdf_key"] and default is None:  # a default PDF with no versions row: check what is served
            path = fetch(f"{SITE}/{pid}.pdf", os.path.join(FILES, f"{pid.replace('/', '-')}_default.pdf"))
            default = {"stamp": None, "r2_key": p["pdf_key"], "path": path,
                       "problem": pdfcheck.problem(path) if path else "not served (404)"}
        broken = [v for v in checked if v["problem"]]
        default_broken = bool(default and default["problem"])
        if not broken and not default_broken:
            log(f"  {pid}: every copy is complete")
            continue
        a = {"id": pid, "old_key": p["pdf_key"], "remove_versions": [v["stamp"] for v in broken],
             "remove_keys": [v["r2_key"] for v in broken], "problems": {v["stamp"]: v["problem"] for v in broken},
             "default_problem": default["problem"] if default_broken else None, "replacement": None, "stale": None}
        if default_broken:
            good = [v for v in checked if not v["problem"]]
            if good:
                r = good[0]  # newest complete copy
                with open(default["path"], "rb") as f:
                    cut = f.read()
                with open(r["path"], "rb") as f:
                    same_file = f.read(len(cut)) == cut
                later = jd(r["captured_at"]) < jd(p["updated"]) if p["updated"] else False
                stale = 0 if p["withdrawn"] else int(bool(p["pdf_maybe_stale"]) or later or not same_file)
                a["replacement"] = {k: r[k] for k in ("stamp", "r2_key", "sha256", "size", "source", "captured_at")}
                a["stale"] = stale
                a["broken_is_start_of_replacement"] = same_file
            if default["stamp"] is None:
                a["remove_keys"].append(default["r2_key"])
        actions.append(a)
        what = (f"-> {a['replacement']['stamp']} ({a['replacement']['source']}, stale={a['stale']})" if a["replacement"]
                else "-> no complete copy: loses its PDF" if default_broken else "default is fine")
        log(f"  {pid}: {len(broken)} broken version(s) {what}")

    before = {"papers": [papers[a["id"]] for a in actions],
              "versions": [v for v in versions if v["paper_id"] in {a["id"] for a in actions}
                           and v["stamp"] in next(x["remove_versions"] for x in actions if x["id"] == v["paper_id"])]}
    with open(PLAN, "w") as f:
        json.dump({"site": SITE, "remote": remote, "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "actions": actions}, f, indent=1)
    with open(BEFORE, "w") as f:
        json.dump(before, f, indent=1)
    lines = ["# Truncated PDFs: repair plan", "", f"{len(actions)} papers.", "",
             "| paper | broken versions | default PDF | replacement | may be outdated |", "|---|---|---|---|---|"]
    for a in actions:
        r = a["replacement"]
        repl = f"{r['stamp']} ({r['source']})" if r else ("none: loses its PDF" if a["default_problem"] else "-")
        stale = a["stale"] if a["stale"] is not None else "-"
        lines.append(f"| {a['id']} | {', '.join(a['remove_versions']) or '-'} | {a['default_problem'] or 'fine'} | {repl} | {stale} |")
    with open(REPORT, "w") as f:
        f.write("\n".join(lines) + "\n")
    log(f"plan: {len(actions)} papers -> {PLAN}, {REPORT}")


def apply(args):
    with open(PLAN) as f:
        pl = json.load(f)
    remote = pl["remote"]
    at = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    stmts, repaired = [], []
    for a in pl["actions"]:
        pid, old = sql_lit(a["id"]), sql_lit(a["old_key"])
        r = a["replacement"]
        if a["default_problem"] and r:
            stmts.append(
                f"UPDATE papers SET pdf_key={sql_lit(r['r2_key'])}, pdf_sha256={sql_lit(r['sha256'])}, pdf_size={int(r['size'])}, "
                f"pdf_source={sql_lit(r['source'])}, pdf_source_date={sql_lit(r['captured_at'])}, pdf_maybe_stale={int(a['stale'])} "
                f"WHERE id={pid} AND pdf_key={old};")
            stmts.append(
                f"INSERT INTO events (at, type, target, data) SELECT {sql_lit(at)}, 'paper.version', {pid}, "
                f"json_object('version', {sql_lit(r['stamp'])}) WHERE changes() > 0;")
            repaired.append(a["id"])
        elif a["default_problem"]:
            stmts.append(
                "UPDATE papers SET pdf_key=NULL, pdf_sha256=NULL, pdf_size=NULL, pdf_source=NULL, pdf_source_date=NULL, "
                f"pdf_maybe_stale=0 WHERE id={pid} AND pdf_key={old};")
            repaired.append(a["id"])
        for stamp in a["remove_versions"]:
            stmts.append(f"DELETE FROM versions WHERE paper_id={pid} AND stamp={sql_lit(stamp)} "
                         f"AND r2_key <> COALESCE((SELECT pdf_key FROM papers WHERE id={pid}), '');")
    if not stmts:
        log("nothing to do")
        return
    d1_exec_statements(stmts, "repair-truncated", chunk=200, remote=remote)
    log(f"applied {len(stmts)} statements for {len(pl['actions'])} papers")
    if repaired:
        log("re-extract their text (Paper text workflow, ids): " + ",".join(repaired))


def delete_r2(args):
    if not args.confirm:
        sys.exit("pass --confirm to delete the broken objects from R2")
    with open(PLAN) as f:
        pl = json.load(f)
    remote = pl["remote"]
    keys = sorted({k for a in pl["actions"] for k in a["remove_keys"]})
    used = {r["k"] for r in d1_query(
        f"SELECT pdf_key AS k FROM papers WHERE pdf_key IN ({in_list(keys)}) UNION "
        f"SELECT r2_key FROM versions WHERE r2_key IN ({in_list(keys)})", remote=remote)} if keys else set()
    for k in keys:
        if k in used:
            log(f"  keep {k}: still in use")
            continue
        _wrangler(["r2", "object", "delete", f"{R2_BUCKET}/{k}", "--remote" if remote else "--local"])
        log(f"  deleted {k}")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("stage", choices=["plan", "apply", "delete-r2"])
    ap.add_argument("--ids", help="comma-separated paper ids")
    ap.add_argument("--scan", action="store_true", help="also every paper with a PDF or version of a round size")
    ap.add_argument("--local", action="store_true", help="the local dev database instead of production")
    ap.add_argument("--confirm", action="store_true")
    args = ap.parse_args()
    {"plan": plan, "apply": apply, "delete-r2": delete_r2}[args.stage](args)


if __name__ == "__main__":
    main()
