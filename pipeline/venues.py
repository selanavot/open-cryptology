#!/usr/bin/env python3
"""Conference paper lists (venue_papers): which ePrint paper each proceedings paper is.

The lists come from Crossref (the IACR conferences' LNCS chapters); each title is matched to our
papers by title and authors. A paper with no match keeps paper_id NULL. Run it when new
proceedings appear, and now and then to pick up papers posted to ePrint later:

  python3 pipeline/venues.py              # writes data/venues.sql and prints the counts
  python3 pipeline/venues.py --apply      # also loads it into D1 (--local: the dev database)
"""
import argparse
import difflib
import json
import re
import subprocess
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
from datetime import date
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
FIRST_YEAR = 2024
# slug -> (what to ask Crossref for, the proceedings' own title; {y} = the year)
SERIES = {
    "crypto": ("Advances in Cryptology CRYPTO {y}", r"Advances in Cryptology . CRYPTO {y}$"),
    "eurocrypt": ("Advances in Cryptology EUROCRYPT {y}", r"Advances in Cryptology . EUROCRYPT {y}$"),
    "asiacrypt": ("Advances in Cryptology ASIACRYPT {y}", r"Advances in Cryptology . ASIACRYPT {y}$"),
    "tcc": ("Theory of Cryptography", r"^Theory of Cryptography$"),  # no year in it: the publication date's
    "pkc": ("Public-Key Cryptography PKC {y}", r"Public.Key Cryptography . PKC {y}$"),
}


def crossref(url):
    req = urllib.request.Request(url, headers={"User-Agent": "open-cryptology-venues/1.0"})
    for wait in (5, 15, 45, None):
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                return json.load(r)["message"]
        except (urllib.error.URLError, TimeoutError):
            if wait is None:
                raise
            time.sleep(wait)


def proceedings(series, year):
    """[(doi, title, author family names)] of one conference year; [] when not published."""
    query, container = SERIES[series]
    last = year if series == "tcc" else year + 1
    params = {
        "query.container-title": query.format(y=year),
        "filter": f"from-pub-date:{year}-01-01,until-pub-date:{last}-12-31,type:book-chapter",
        "rows": 1000,
        "select": "DOI,title,author,container-title",
    }
    items = crossref("https://api.crossref.org/works?" + urllib.parse.urlencode(params))["items"]
    want = re.compile(container.format(y=year))
    out = []
    for i in items:
        if i.get("title") and not i["title"][0].startswith("Correction") and any(want.search(c) for c in i.get("container-title", [])):
            out.append((i["DOI"].lower(), " ".join(i["title"][0].split()), [a.get("family", "") for a in i.get("author", [])]))
    return out


def letters(s):
    """Lower-case letters and digits only, accents and TeX commands dropped."""
    s = re.sub(r"\\(?:textsf|textsc|textit|textbf|texttt|text|mathsf|mathcal|mathbb|mathrm|mathbf)\b", "", s)
    s = unicodedata.normalize("NFKD", s).lower()
    return re.sub(r"[^a-z0-9]", "", s)


def surname(name):
    parts = name.split()
    return letters(parts[-1]) if parts else ""


class Papers:
    def __init__(self, rows):
        self.rows = []
        self.by_title = {}
        self.by_author = {}
        for r in rows:
            p = (r["id"], letters(r["title"]), {surname(a) for a in json.loads(r["authors"] or "[]")} - {""})
            self.rows.append(p)
            self.by_title.setdefault(p[1], []).append(p)
            for a in p[2]:
                self.by_author.setdefault(a, []).append(p)

    def match(self, title, families):
        """The ePrint id of this proceedings paper, or None. Authors must agree every time."""
        t = letters(title)
        who = {surname(f) for f in families} - {""}
        for pid, _, authors in self.by_title.get(t, []):
            if who & authors:
                return pid
        near = {p[0]: p for a in who for p in self.by_author.get(a, [])}
        best, score = None, 0.0
        for pid, other, authors in near.values():
            shared = len(who & authors) / len(who | authors)
            like = difflib.SequenceMatcher(None, t, other, autojunk=False).ratio()
            # nearly the same title and mostly the same people, or exactly the same people
            # (two or more) with a reworded title
            if (like >= 0.85 and shared >= 0.5) or (shared == 1 and len(who) >= 2 and like >= 0.6):
                if like + shared > score:
                    best, score = pid, like + shared
        return best


def d1(args, local):
    cmd = ["npx", "wrangler", "d1", "execute", "DB", "--local" if local else "--remote", *args]
    return subprocess.run(cmd, cwd=ROOT / "worker", check=True, capture_output=True, text=True).stdout


def quote(v):
    return "NULL" if v is None else "'" + v.replace("'", "''") + "'"


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--apply", action="store_true", help="load the result into D1")
    ap.add_argument("--local", action="store_true", help="use the dev database, not production")
    args = ap.parse_args()

    sql = f"SELECT id, title, authors FROM papers WHERE year >= {FIRST_YEAR - 4} AND withdrawn = 0"
    papers = Papers(json.loads(d1(["--json", "--command", sql], args.local))[0]["results"])

    out = []
    for year in range(FIRST_YEAR, date.today().year + 1):
        for series in SERIES:
            found = proceedings(series, year)
            time.sleep(1)  # Crossref asks for a gentle pace
            if not found:
                print(f"{series}-{year}: not on Crossref")
                continue
            venue = f"{series}-{year}"
            rows = [(doi, title, papers.match(title, who)) for doi, title, who in found]
            print(f"{venue}: {len(rows)} papers, {sum(1 for r in rows if r[2])} on ePrint")
            out.append(f"DELETE FROM venue_papers WHERE venue = {quote(venue)};")
            out += [f"INSERT OR REPLACE INTO venue_papers (venue, doi, title, paper_id) VALUES ({quote(venue)}, {quote(doi)}, {quote(title)}, {quote(pid)});" for doi, title, pid in rows]

    path = ROOT / "data" / "venues.sql"
    path.parent.mkdir(exist_ok=True)
    path.write_text("\n".join(out) + "\n")
    print(f"wrote {path}")
    if args.apply:
        d1(["--yes", "--file", str(path)], args.local)
        print("loaded into D1")


if __name__ == "__main__":
    main()
