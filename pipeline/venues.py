#!/usr/bin/env python3
"""Conference paper lists (venue_papers): which ePrint paper each proceedings paper is.

The lists come from Crossref (the IACR conferences' LNCS chapters, and the journal CiC); each is
matched to our papers by title and authors, then by MATCHES below. A paper with no match keeps
paper_id NULL. Run it when new proceedings appear, and now and then to pick up papers posted to
ePrint later. data/venues-unmatched.txt lists the unmatched ones with their nearest candidates:
check them, and add the ones that are the same paper to MATCHES.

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


CIC = "https://api.crossref.org/journals/3006-5496/works?rows=1000&select=DOI,title,author,volume,published"
# Checked by hand: proceedings DOI -> the ePrint paper it is (renamed or with other authors there),
# or None where the automatic match was wrong.
MATCHES = {
    "10.1007/978-3-031-68388-6_5": "2024/878",
    "10.1007/978-3-031-68379-4_3": "2024/914",
    "10.1007/978-3-032-35415-0_5": "2025/913",
    "10.1007/978-3-031-58734-4_12": "2024/599",
    "10.1007/978-3-031-91131-6_15": "2026/3040",
    "10.1007/978-3-031-91101-9_13": "2025/340",
    "10.1007/978-3-032-25327-9_13": "2025/1143",
    "10.1007/978-3-032-25336-1_19": "2026/343",
    "10.1007/978-981-96-0888-1_8": "2024/058",
    "10.1007/978-981-96-0891-1_11": "2024/760",
    "10.1007/978-981-96-0947-5_8": "2024/1478",
    "10.1007/978-3-031-78011-0_2": "2024/1482",
    "10.1007/978-3-031-91820-9_10": "2025/820",
    "10.62056/a33z11w9p": "2023/1825",
    "10.62056/avom-4tw9": "2025/782",
    "10.62056/a66ce0zn4": "2025/1893",
    "10.62056/ahee0iuc": "2023/1873",
    "10.62056/a6ksudy6b": "2022/241",
    "10.62056/a6n56chdj": "2025/934",
    "10.62056/akgyl8n4e": "2024/1684",
    "10.62056/ayzojbkrz": "2022/688",
    "10.62056/a3qj89n4e": "2024/039",
    "10.62056/aby7qjp10": "2024/064",
    "10.62056/a0lmpxqi": "2026/845",
    "10.62056/av4fe0zn4": "2022/1196",
    "10.62056/an-4c3c2h": "2024/265",
    "10.62056/a0fh89n4e": "2023/1931",
    "10.62056/ay11fhbmo": "2023/371",
    "10.62056/ahmp-49p1": "2026/125",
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
    """[(doi, title, [(name, family)])] of one conference year; [] when not published."""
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
    return [entry(i) for i in items if paper_like(i) and any(want.search(c) for c in i.get("container-title", []))]


def paper_like(i):
    return bool(i.get("title") and i.get("author")) and not i["title"][0].startswith("Correction")


def entry(i):
    who = [(f"{a.get('given', '')} {a.get('family', '')}".strip() or a.get("name", ""), a.get("family") or a.get("name", "")) for a in i["author"]]
    return i["DOI"].lower(), " ".join(i["title"][0].split()), who


def journal(items, year):
    """CiC's papers of one year: volume 1 is 2024 (its first issues carry no volume number)."""
    def of(i):
        return 2023 + int(i["volume"]) if i.get("volume") else i.get("published", {}).get("date-parts", [[0]])[0][0]

    return [entry(i) for i in items if paper_like(i) and of(i) == year]


def letters(s):
    """Lower-case letters and digits only, accents and TeX commands dropped."""
    s = re.sub(r"\\(?:textsf|textsc|textit|textbf|texttt|text|mathsf|mathcal|mathbb|mathrm|mathbf)\b", "", s)
    s = unicodedata.normalize("NFKD", s).lower()
    return re.sub(r"[^a-z0-9]", "", s)


def words(name):
    return {letters(w) for w in re.split(r"[\s\-]+", name)} - {""}


class Papers:
    def __init__(self, rows):
        self.ids = set()
        self.by_title = {}
        self.by_word = {}
        for r in rows:
            names = json.loads(r["authors"] or "[]")
            p = (r["id"], letters(r["title"]), [words(a) for a in names], r["title"], names)
            self.ids.add(p[0])
            self.by_title.setdefault(p[1], []).append(p)
            for w in set().union(*p[2]) if p[2] else ():
                self.by_word.setdefault(w, []).append(p)

    @staticmethod
    def shared(who, authors):
        """How alike two author lists are (0 to 1). A family name may be anywhere in the other's
        name: given and family names are sometimes the other way round."""
        families = [letters(f.split()[-1]) for _, f in who if letters(f)]
        found = sum(any(f in a for a in authors) for f in families)
        return found / max(len(families), len(authors), 1)

    def candidates(self, title, who):
        """[(shared authors, title likeness, paper)] of papers with an author in common, best first."""
        t = letters(title)
        near = {p[0]: p for _, family in who if family.split() for p in self.by_word.get(letters(family.split()[-1]), [])}
        out = []
        for p in near.values():
            shared = self.shared(who, p[2])
            m = difflib.SequenceMatcher(None, t, p[1], autojunk=False)
            if not shared or (shared < 0.3 and m.quick_ratio() < 0.8):
                continue
            short, long = sorted((t, p[1]), key=len)
            like = 0.9 if len(short) >= 20 and long.startswith(short) else m.ratio()
            out.append((shared, like, p))
        return sorted(out, key=lambda c: -(c[0] + c[1]))

    def match(self, title, who):
        """The ePrint id of this paper, or None. Authors must agree every time."""
        for p in self.by_title.get(letters(title), []):
            if self.shared(who, p[2]):
                return p[0]
        for shared, like, p in self.candidates(title, who):
            # nearly the same title and mostly the same people, or exactly the same people
            # (two or more) with a reworded title
            if (like >= 0.85 and shared >= 0.5) or (shared == 1 and len(who) >= 2 and like >= 0.6):
                return p[0]
        return None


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

    sql = f"SELECT id, title, authors FROM papers WHERE year >= {FIRST_YEAR - 8} AND withdrawn = 0"
    papers = Papers(json.loads(d1(["--json", "--command", sql], args.local))[0]["results"])

    cic = crossref(CIC)["items"]
    out, unmatched = [], []
    for year in range(FIRST_YEAR, date.today().year + 1):
        for series in (*SERIES, "cic"):
            if series == "cic":
                found = journal(cic, year)
            else:
                found = proceedings(series, year)
                time.sleep(1)  # Crossref asks for a gentle pace
            if not found:
                print(f"{series}-{year}: not on Crossref")
                continue
            venue = f"{series}-{year}"
            here = 0
            out.append(f"DELETE FROM venue_papers WHERE venue = {quote(venue)};")
            for doi, title, who in found:
                pid = MATCHES[doi] if doi in MATCHES else papers.match(title, who)
                if pid and pid not in papers.ids:
                    pid = None
                here += pid is not None
                names = json.dumps([name for name, _ in who], ensure_ascii=False)
                out.append(f"INSERT OR REPLACE INTO venue_papers (venue, doi, title, authors, paper_id) VALUES ({quote(venue)}, {quote(doi)}, {quote(title)}, {quote(names)}, {quote(pid)});")
                if not pid and doi not in MATCHES:
                    near = [f"    {s:.2f} {l:.2f} {p[0]} {p[3]} | {', '.join(p[4])}" for s, l, p in papers.candidates(title, who)[:3]]
                    unmatched.append("\n".join([f"{venue} {doi} {title} | {', '.join(n for n, _ in who)}", *near]))
            print(f"{venue}: {len(found)} papers, {here} on ePrint")

    (ROOT / "data").mkdir(exist_ok=True)
    (ROOT / "data" / "venues-unmatched.txt").write_text("\n".join(unmatched) + "\n")
    path = ROOT / "data" / "venues.sql"
    path.write_text("\n".join(out) + "\n")
    print(f"wrote {path}")
    if args.apply:
        d1(["--yes", "--file", str(path)], args.local)
        print("loaded into D1")


if __name__ == "__main__":
    main()
