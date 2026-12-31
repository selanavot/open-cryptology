"""Offline bibliography matching and incremental updates against both SQLite schemas."""

import json
import sqlite3
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from extract_text import page_rowid  # noqa: E402
from related import refresh  # noqa: E402
from references import Catalog, sync  # noqa: E402
from test_citations import Database  # noqa: E402

TITLE = "Efficient Protocols for Secure Messaging"


class Matching(unittest.TestCase):
    def catalog(self, *titles):
        return Catalog([{"id": f"2024/{n:03}", "title": t, "authors": '["Zoë Müller", "Lin Lee"]'}
                        for n, t in enumerate(titles, 1)])

    def test_url_variants_deduplication_and_self_links(self):
        c = self.catalog("A", "B", "C")
        text = """Related work https://eprint.iacr.org/2024/003
5. References
[1] https : / / eprint . iacr . org / 2024 / 2.
[2] eprint.iacr.org/2024/002.pdf
[3] eprint.iacr.org/2024/001 and eprint.iacr.org/2024/999
Appendix A
eprint.iacr.org/2024/003"""
        self.assertEqual(c.references("2024/001", text), {"2024/002"})
        self.assertFalse(c.references("2024/001", "See eprint.iacr.org/2024/002"))

    def test_title_requires_author_evidence_in_the_same_entry(self):
        c = self.catalog(TITLE)
        ref = "BIBLIOGRAPHY\n[ML24]\n"
        for authors in ("Müller, Z. and Lee, L.", "Z. Muller et al.", "Müller and Lee.\n2022."):
            self.assertEqual(c.references("2023/001", ref + authors + " Efficient protocols\nfor secure messaging."),
                             {"2024/001"})
        for authors in ("Smith and Lee.", "Müller and Jones.", "Müller and Lee.\n[2] J. Smith."):
            self.assertFalse(c.references("2023/001", ref + authors + " " + TITLE))

    def test_ambiguous_and_short_titles_need_ids(self):
        text = "References\n1. Müller, Lee. " + TITLE + ".\n2. Müller, Lee. A Short Title."
        self.assertFalse(self.catalog(TITLE, TITLE.upper(), "A Short Title").references("2023/001", text))
        c = self.catalog("Efficient Protocols for Secure", TITLE)
        self.assertEqual(c.references("2023/001", text), {"2024/002"})


class Updates(unittest.TestCase):
    def setUp(self):
        self.db = Database()
        self.addCleanup(self.db.conn.close)
        self.db.paper("2024/001", "Source")
        self.db.paper("2024/002", "Target")
        self.db.paper("2024/003", "Withdrawn", withdrawn=True)
        self.db.conn.execute("UPDATE papers SET pdf_key='pdf', pdf_sha256='ABC' WHERE id='2024/001'")
        self.text = sqlite3.connect(":memory:")
        self.addCleanup(self.text.close)
        self.text.row_factory = sqlite3.Row
        self.text.executescript((Path(__file__).resolve().parents[1] / "db/text-schema.sql").read_text())
        self.text.execute("INSERT INTO docs VALUES ('2024/001', 'abc', 'test', 2, 128, 'v1')")
        self.text.executemany("INSERT INTO pages_fts(rowid, body) VALUES (?,?)", [
            (page_rowid(2024, 1, 1), "References"),
            (page_rowid(2024, 1, 2), "eprint.iacr.org/2024/002 eprint.iacr.org/2024/003"),
            (page_rowid(2024, 2, 1), "References\neprint.iacr.org/2024/001"),
        ])

    def query(self, sql, params=()):
        return self.text.execute(sql, params).fetchall()

    def links(self):
        return [tuple(r) for r in self.db.query("SELECT * FROM paper_references")]

    def test_incremental_replacement_and_empty_result(self):
        self.assertEqual(sync(self.db, self, 1, dry_run=True), (1, 1))
        self.assertEqual(self.links(), [])
        self.assertEqual(sync(self.db, self, 1), (1, 1))
        self.assertEqual(self.links(), [("2024/001", "2024/002")])
        self.assertEqual(sync(self.db, self, 1), (0, 0))
        self.text.execute("UPDATE pages_fts SET body='No links' WHERE rowid=?", (page_rowid(2024, 1, 2),))
        self.text.execute("UPDATE docs SET extracted_at='v2'")
        self.assertEqual(sync(self.db, self, 1), (1, 0))
        self.assertEqual(self.links(), [])
        self.assertEqual(sync(self.db, self, 1), (0, 0))

    def test_changed_text_during_read_keeps_previous_index(self):
        sync(self.db, self, 1)
        self.db.conn.execute("UPDATE reference_sources SET indexed_at='2000-01-01'")
        self.assertEqual(sync(self.db, self, 1), (1, 1))
        self.text.execute("UPDATE docs SET extracted_at='v2'")
        read = self.query

        def race(sql, params=()):
            if params:
                self.text.execute("UPDATE docs SET pdf_sha256='different'")
            return read(sql, params)

        self.query = race
        self.assertEqual(sync(self.db, self, 1), (0, 0))
        self.assertEqual(self.links(), [("2024/001", "2024/002")])
        self.assertEqual(self.db.query("SELECT extracted_at FROM reference_sources")[0][0], "v1")

    def test_limit_and_multiple_papers_in_one_batch(self):
        self.db.conn.execute("UPDATE papers SET pdf_key='other', pdf_sha256='def' WHERE id='2024/002'")
        self.text.execute("INSERT INTO docs VALUES ('2024/002', 'def', 'test', 1, 81, 'v1')")
        self.assertEqual(sync(self.db, self, 1), (1, 1))
        self.assertEqual(self.links(), [("2024/002", "2024/001")])
        self.text.execute("UPDATE docs SET extracted_at='v2'")
        self.assertEqual(sync(self.db, self, 2), (2, 2))
        self.assertCountEqual(self.links(), [("2024/001", "2024/002"), ("2024/002", "2024/001")])


class Related(unittest.TestCase):
    def test_shortlists_and_invalidation(self):
        db = Database()
        self.addCleanup(db.conn.close)
        ids = [f"2024/{n:03}" for n in range(1, 18)]
        seed, ref, source, *others = ids
        for i in ids:
            db.paper(i, i)
            db.conn.execute("INSERT INTO reference_sources VALUES (?, 'abc', 'v1', 'v1')", (i,))
        db.conn.execute("UPDATE papers SET pdf_sha256='ABC', pdf_key='pdf'")
        # One common reference and one common citing paper. Only the last
        # two candidates have no direct citation to the seed.
        edges = [(i, ref) for i in [seed, *others]] + [(source, i) for i in [seed, *others]]
        edges.extend((i, seed) for i in others[:-2])
        db.conn.executemany("INSERT INTO paper_references VALUES (?, ?)", edges)
        self.assertGreater(refresh(db), 0)
        self.assertEqual(refresh(db), 0)

        def lists():
            rows = db.query("SELECT candidates FROM related_papers WHERE paper_id=?", (seed,))
            return json.loads(rows[0][0]) if rows else {}

        self.assertEqual(lists()["best_indirect"], others[-2:])
        self.assertEqual(lists()["shared"][:2], others[-2:])
        self.assertEqual(lists()["together"], [ref, *others[:9]])
        self.assertEqual(len(lists()["best"]), 10)
        db.conn.execute("UPDATE papers SET withdrawn=1 WHERE id=?", (others[-1],))
        refresh(db)
        self.assertEqual(lists()["best_indirect"], [others[-2]])
        db.conn.execute("UPDATE papers SET pdf_sha256='def' WHERE id=?", (source,))
        refresh(db)
        self.assertEqual(lists(), {"best": [ref], "together": [ref]})


if __name__ == "__main__":
    unittest.main()
