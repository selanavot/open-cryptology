#!/usr/bin/env python3
"""Make a local citation lookup from Cornell's arXiv metadata ZIP. No abstracts or PDFs."""

import argparse
import json
import re
import sqlite3
import zipfile
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory


def records(lines):
    for line in lines:
        p = json.loads(line)
        title = " ".join(p["title"].split())
        authors = [" ".join((given + " " + family).split()) for family, given, *_ in p["authors_parsed"]]
        # Keep even very long collaboration bylines bounded when sending a bibliography to DB.
        if len(authors) > 4:
            authors = authors[:3] + ["et al."]
        topical = not {"cs.CR", "cs.IT", "math.IT"}.isdisjoint(p["categories"].split())
        withdrawn = bool(re.search(r"\bwithdrawn\b|\bwithdraw (?:the|this|our) paper\b", p.get("comments") or "", re.I))
        yield p["id"].lower(), title, json.dumps(authors, ensure_ascii=False), topical, withdrawn


def build(snapshot, dest):
    # Build beside the current index. A bad download must not replace a usable catalog.
    with TemporaryDirectory(dir=dest.parent) as folder, zipfile.ZipFile(snapshot) as archive:
        tmp = Path(folder) / "lookup.sqlite"
        with archive.open("arxiv-metadata-oai-snapshot.json") as lines, closing(sqlite3.connect(tmp)) as db:
            db.execute("""CREATE TABLE metadata (
                id TEXT PRIMARY KEY, title TEXT, authors TEXT, topical INTEGER, withdrawn INTEGER
            ) WITHOUT ROWID""")
            db.executemany("INSERT INTO metadata VALUES (?,?,?,?,?)", records(lines))
            if not db.total_changes:
                raise ValueError("Empty arXiv metadata snapshot")
            db.commit()
        tmp.replace(dest)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("snapshot", type=Path)
    parser.add_argument("dest", type=Path)
    args = parser.parse_args()
    build(args.snapshot, args.dest)
