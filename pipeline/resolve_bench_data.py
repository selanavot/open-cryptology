#!/usr/bin/env python3
"""Data for pipeline/resolve_bench.mjs, the benchmark of /api/resolve (worker/src/resolve.ts).

Everything goes to data/resolvecheck/ (gitignored). Three steps:

  db       papers (id, year, title, authors) -> data/resolvecheck/papers.sqlite with the FTS table
           the Worker queries. From production D1 (--remote, read-only SELECTs through wrangler,
           10,000 rows a query) or the local D1 (default).
  extract  reference lists from PDFs we already hold (YYYY-NNNN.pdf / YYYY_NNNN.pdf under the
           given folders, e.g. data/) -> data/resolvecheck/refs.json. Heuristic: pdftotext (plain and
           -layout), the last References/Bibliography heading, entries split on "[label]", "N." or
           blank lines, stop at an appendix heading. Needs poppler's pdftotext. Nothing is fetched.
  sets     labelled sets -> data/resolvecheck/sets.json:
             - references that give an ePrint id ("Cryptology ePrint Archive, Report 2010/560"),
               labelled with it and resolved with the id removed; split into dev (for tuning) and
               test (held out) by citing paper;
             - variants of 250 of them: years removed, two typos, the ePrint title only, first
               author et al. + title + year, family names + year only;
             - references dated before 1995 (ePrint started in 1996): expected no match;
             - --labels FILE: more hand-labelled sets, {"name": [{"ref": ..., "gold": "YYYY/NNN" | null}]}.

  python3 -I pipeline/resolve_bench_data.py db [--remote]
  python3 -I pipeline/resolve_bench_data.py extract data/
  python3 -I pipeline/resolve_bench_data.py sets [--labels data/resolvecheck/hand.json]
  node pipeline/resolve_bench.mjs
"""
import argparse
import json
import os
import random
import re
import sqlite3
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import DATA_DIR, d1_query, log  # noqa: E402

OUT = os.path.join(DATA_DIR, "resolvecheck")
DB = os.path.join(OUT, "papers.sqlite")
REFS = os.path.join(OUT, "refs.json")
SETS = os.path.join(OUT, "sets.json")


# ------------------------------------------------------------------------------------------- db

def cmd_db(a):
    os.makedirs(OUT, exist_ok=True)
    rows, page = [], 10000
    while True:
        got = d1_query(f"SELECT id, year, title, authors FROM papers ORDER BY id LIMIT {page} OFFSET {len(rows)}", remote=a.remote)
        rows += got
        log(f"  {len(rows)} papers")
        if len(got) < page:
            break
    if os.path.exists(DB):
        os.remove(DB)
    db = sqlite3.connect(DB)
    db.executescript("""
      CREATE TABLE papers (id TEXT PRIMARY KEY, year INTEGER, title TEXT, authors TEXT, abstract TEXT);
      CREATE VIRTUAL TABLE papers_fts USING fts5(id UNINDEXED, title, authors, abstract,
        content='papers', content_rowid='rowid', tokenize='porter unicode61');
    """)
    db.executemany("INSERT INTO papers VALUES (?, ?, ?, ?, '')", [(r["id"], r["year"], r["title"], r["authors"]) for r in rows])
    db.execute("INSERT INTO papers_fts(papers_fts) VALUES('rebuild')")
    db.commit()
    log(f"wrote {DB} ({len(rows)} papers)")


# -------------------------------------------------------------------------------------- extract

HEAD = re.compile(r"^\s*(?:\d+\.?|[A-Z]\.?)?\s*(referen ?c?es|bibliography|literature cited|works cited)\s*$", re.I)
# What ends a reference list: an appendix after the bibliography.
STOP = re.compile(r"^\s*(?:[A-H]\s*$|(?:appendix|supplementary material|auxiliary supporting material)\b|[A-H](?:\.\d+)?\s+[A-Z][a-z]+(?:\s+[A-Za-z][a-z]+){0,6}\s*$)")
LBL_BRACKET = re.compile(r"^\s*\[([^\]\s]{1,24}(?: [^\]\s]{1,10})?)\]\s*(.*)$")
LBL_NUM = re.compile(r"^\s*(\d{1,3})\.\s+(\S.*)$")
YEAR = re.compile(r"\b(19|20)\d\d\b")


def text_of(pdf, layout=False):
    args = ["pdftotext", "-q", "-enc", "UTF-8"] + (["-layout"] if layout else []) + [pdf, "-"]
    return subprocess.run(args, capture_output=True, text=True).stdout


def ref_section(txt):
    lines = txt.replace("\f", "\n").split("\n")
    idx = [i for i, l in enumerate(lines) if HEAD.match(l)]
    # The last heading followed by something that looks like a reference list.
    for i in reversed(idx):
        body = lines[i + 1:]
        if sum(1 for l in body[:80] if LBL_BRACKET.match(l) or LBL_NUM.match(l) or YEAR.search(l)) >= 3:
            return body
    return lines[idx[-1] + 1:] if idx else []


def split_entries(body):
    lines = [l.rstrip() for l in body]
    head = [l for l in lines if l.strip()][:60]
    nb = sum(1 for l in head if LBL_BRACKET.match(l))
    nn = sum(1 for l in head if LBL_NUM.match(l))
    style = "bracket" if nb >= 3 and nb >= nn else ("num" if nn >= 3 else "para")
    entries, cur, expect = [], [], 1
    for l in lines:
        s = l.strip()
        if not s:
            if style == "para" and cur:
                entries.append(" ".join(cur))
                cur = []
            continue
        if STOP.match(s) and len(entries) >= 3 and not YEAR.search(s):
            break
        if re.fullmatch(r"\d{1,3}", s):  # page numbers
            continue
        new = False
        if style == "bracket" and LBL_BRACKET.match(s):
            new = True
        elif style == "num":
            m = LBL_NUM.match(s)
            if m and int(m.group(1)) in (expect, expect + 1):
                new, expect = True, int(m.group(1)) + 1
        if new and cur:
            entries.append(" ".join(cur))
            cur = []
        cur.append(s)
    if cur:
        entries.append(" ".join(cur))
    out = []
    for e in entries:
        e = re.sub(r"\s+", " ", re.sub(r"(\w)- (\w)", r"\1\2", e)).strip()
        if 25 <= len(e) <= 1200:
            out.append(e)
    return out


def good(entries):
    """Entries that look like one reference each: a year and a plausible length."""
    return sum(1 for e in entries if 40 <= len(e) <= 600 and YEAR.search(e))


def extract(pdf):
    plain = split_entries(ref_section(text_of(pdf)))
    layout = split_entries(ref_section(text_of(pdf, layout=True)))
    # -layout keeps labels typeset in their own column; plain keeps two-column reading order.
    return layout if good(layout) > good(plain) * 1.2 else plain


def cmd_extract(a):
    pdfs = {}
    for root in a.folders:
        for d, _, files in os.walk(root):
            for f in files:
                m = re.fullmatch(r"(\d{4})[-_](\d+)\.pdf", f)
                if m and os.path.getsize(os.path.join(d, f)) > 50_000:
                    pdfs.setdefault(f"{m.group(1)}/{int(m.group(2)):03d}", os.path.join(d, f))
    log(f"{len(pdfs)} PDFs")

    def one(item):
        try:
            return item[0], extract(item[1])
        except Exception:  # noqa: BLE001 - a broken PDF just has no references
            return item[0], []

    with ThreadPoolExecutor(8) as ex:
        out = dict(ex.map(one, sorted(pdfs.items())))
    os.makedirs(OUT, exist_ok=True)
    json.dump(out, open(REFS, "w"), ensure_ascii=False)
    log(f"wrote {REFS}: {sum(len(v) for v in out.values())} references, {sum(1 for v in out.values() if not v)} PDFs without")


# ----------------------------------------------------------------------------------------- sets

# An ePrint id in a reference that names ePrint/IACR ("ePrint Archive, Report 2010/560", "2010, p. 560").
CITED_ID = re.compile(r"(?:eprint\.iacr\.org/(?:eprint/)?|(?:e-?print|report|archive|paper)[^0-9]{0,60}?)((?:19|20)\d\d)\s*[/,:]\s*(?:p(?:age|\.)?\s*)?(\d{1,5})\b", re.I)


def without_id(s):
    """The reference with its ePrint id, URL and archive name taken out."""
    s = re.sub(r"https?://\S+", " ", s)
    s = re.sub(r"(?i)eprint\.iacr\.org\S*|\bia\.cr/\S*", " ", s)
    s = re.sub(r"(?i)(cryptology\s*)?e-?print\s*(archive)?[^.;]{0,40}?(19|20)\d\d\s*[/,:]\s*(p(age|\.)?\s*)?\d{1,5}", " ", s)
    s = re.sub(r"(?i)cryptology\s*e-?print\s*arch(ive|\.)?|iacr\s*cryptol(ogy)?\.?|\breport\b|\bpaper\b", " ", s)
    s = re.sub(r"\b(19|20)\d\d/\d{1,5}\b", " ", s)
    return re.sub(r"\s+", " ", s).strip()


def typos(s, rnd, n=2):
    w = s.split()
    for i in rnd.sample([i for i, x in enumerate(w) if len(x) >= 6], min(n, sum(1 for x in w if len(x) >= 6))):
        j = rnd.randrange(1, len(w[i]) - 1)
        w[i] = w[i][:j] + w[i][j + 1:]
    return " ".join(w)


def cmd_sets(a):
    db = sqlite3.connect(f"file:{DB}?mode=ro", uri=True)

    def paper(pid):
        r = db.execute("SELECT title, authors, year FROM papers WHERE id = ?", (pid,)).fetchone()
        return (r[0], json.loads(r[1] or "[]"), r[2]) if r and r[0] else None

    refs = json.load(open(REFS))
    pos, neg, seen = [], [], set()
    for citing, lst in refs.items():
        for r in lst:
            m = CITED_ID.search(r) if re.search(r"(?i)e-?print|iacr|ia\.cr", r) else None
            if m:
                gold = f"{m.group(1)}/{int(m.group(2)):03d}"
                s = without_id(r)
                if gold != citing and paper(gold) and (gold, s[:60]) not in seen:
                    seen.add((gold, s[:60]))
                    pos.append({"citing": citing, "gold": gold, "ref": s})
                continue
            years = [int(y) for y in re.findall(r"(?<![\d/.])((?:19|20)\d\d)(?![\d/]|\.\d)", r)]
            if years and max(years) < 1995 and 40 <= len(r) <= 500:
                neg.append({"citing": citing, "ref": r})
    log(f"{len(pos)} references with an ePrint id, {len(neg)} dated before 1995")

    family = lambda name: name.split()[-1] if name.split() else name  # noqa: E731
    citing = sorted({p["citing"] for p in pos})
    random.Random(11).shuffle(citing)
    held_out = set(citing[: len(citing) // 2])
    random.Random(3).shuffle(neg)
    rnd = random.Random(5)
    sets = {}
    for name in ("dev", "test"):
        ps = [p for p in pos if (p["citing"] in held_out) == (name == "test")]
        sets[f"{name}: cited with an ePrint id (id removed)"] = [{"ref": p["ref"], "gold": p["gold"]} for p in ps]
        sub = random.Random(name).sample(ps, min(250, len(ps)))
        meta = [(p["gold"], *paper(p["gold"])) for p in sub]
        sets[f"{name}:   same, years removed"] = [{"ref": re.sub(r"\b(19|20)\d\d\b", " ", p["ref"]), "gold": p["gold"]} for p in sub]
        sets[f"{name}:   same, two typos"] = [{"ref": typos(p["ref"], rnd), "gold": p["gold"]} for p in sub]
        sets[f"{name}: ePrint title only"] = [{"ref": t, "gold": g} for g, t, _, _ in meta]
        sets[f"{name}: first author et al., title, year"] = [{"ref": f"{family(au[0])} et al. {t} {y}", "gold": g} for g, t, au, y in meta if au]
        sets[f"{name}: author family names and year only"] = [{"ref": " ".join(map(family, au)) + f" {y}", "gold": g} for g, t, au, y in meta if au]
        half = neg[:800] if name == "dev" else neg[800:1600]
        sets[f"{name}: cited before 1995 (none expected)"] = [{"ref": n["ref"], "gold": None} for n in half]
    if a.labels:
        sets.update(json.load(open(a.labels)))
    json.dump(sets, open(SETS, "w"), ensure_ascii=False)
    for k, v in sets.items():
        log(f"{len(v):5} {k}")


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("db")
    s.add_argument("--remote", action="store_true", help="read production D1 (default: local D1)")
    s = sub.add_parser("extract")
    s.add_argument("folders", nargs="+")
    s = sub.add_parser("sets")
    s.add_argument("--labels", help="JSON of more labelled sets")
    a = p.parse_args()
    {"db": cmd_db, "extract": cmd_extract, "sets": cmd_sets}[a.cmd](a)
