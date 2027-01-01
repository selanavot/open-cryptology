"""Offline bibliography matching and incremental updates against both SQLite schemas."""

import json
import sqlite3
import sys
import tempfile
import unittest
import zipfile
from contextlib import closing
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from extract_text import page_rowid  # noqa: E402
from arxiv_metadata import build  # noqa: E402
from references import Arxiv, Catalog, sync  # noqa: E402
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
        self.assertEqual(c.references("2024/001", text), ({"2024/002"}, []))
        self.assertEqual(c.references("2024/001", "See eprint.iacr.org/2024/002"), (set(), []))

    def test_title_requires_author_evidence_in_the_same_entry(self):
        c = self.catalog(TITLE)
        ref = "BIBLIOGRAPHY\n[ML24]\n"
        for authors in ("Müller, Z. and Lee, L.", "Z. Muller et al.", "Müller and Lee.\n2022."):
            self.assertEqual(c.references("2023/001", ref + authors + " Efficient protocols\nfor secure messaging."),
                             ({"2024/001"}, []))
        for authors in ("Smith and Lee.", "Müller and Jones.", "Müller and Lee.\n[2] J. Smith."):
            self.assertEqual(c.references("2023/001", ref + authors + " " + TITLE), (set(), []))

    def test_ambiguous_and_short_titles_need_ids(self):
        text = "References\n1. Müller, Lee. " + TITLE + ".\n2. Müller, Lee. A Short Title."
        self.assertEqual(self.catalog(TITLE, TITLE.upper(), "A Short Title").references("2023/001", text), (set(), []))
        c = self.catalog("Efficient Protocols for Secure", TITLE)
        self.assertEqual(c.references("2023/001", text), ({"2024/002"}, []))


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

    def test_bad_snapshot_preserves_previous_lookup(self):
        with tempfile.TemporaryDirectory() as folder:
            snapshot, dest = Path(folder) / "papers.zip", Path(folder) / "lookup.sqlite"
            dest.write_bytes(b"previous")
            for content in ("", "{"):
                with zipfile.ZipFile(snapshot, "w") as z:
                    z.writestr("arxiv-metadata-oai-snapshot.json", content)
                with self.assertRaises(ValueError):
                    build(snapshot, dest)
                self.assertEqual(dest.read_bytes(), b"previous")

    def test_arxiv_snapshot_and_incremental_replacement(self):
        with tempfile.TemporaryDirectory() as folder:
            snapshot, dest = Path(folder) / "papers.zip", Path(folder) / "lookup.sqlite"
            entries = [
                ("2401.00001", TITLE, "cs.CR", None),
                ("2401.00002", "A Study Outside the Title Index", "stat.ML", None),
                ("quant-ph/0101001", "An older article in another subject", "quant-ph", None),
                ("2401.00003", "A Paper That Has Been Withdrawn", "cs.IT math.IT", "Withdrawn"),
                ("2401.00004", "Another Article With Different Authors", "cs.IT", None),
            ]
            with zipfile.ZipFile(snapshot, "w") as z:
                z.writestr("arxiv-metadata-oai-snapshot.json", "".join(
                    json.dumps(dict(id=k, categories=c, comments=w, title=t,
                                    authors_parsed=[["Smith", "Zoë", ""]])) + "\n" for k, t, c, w in entries))
            build(snapshot, dest)
            with closing(sqlite3.connect(dest)) as metadata:
                self.check_arxiv(metadata)

    def check_arxiv(self, metadata):
        self.db.conn.execute("UPDATE papers SET title=? WHERE id='2024/002'", [TITLE])
        bibliography = f"""[1] Smith. {TITLE}. eprint.iacr.org/2024/002. arXiv:2401.00001v3
[2] Smith. A Study Outside the Title Index.
[3] https://arxiv.org/pdf/quant-ph/0101001v2.pdf
[4] arxiv . org / abs / 2401.00002 and arXiv:2401.00002v1
[5] arXiv:2401.99999, arXiv:2401.00003 and 2401.00004.
[6] Smith. Another Article With Different Authors.
Appendix A
arXiv:2401.77777"""
        self.text.execute("UPDATE pages_fts SET body=? WHERE rowid=?", [bibliography, page_rowid(2024, 1, 2)])
        self.assertEqual(sync(self.db, self, 1, dry_run=True, metadata=metadata), (1, 4))
        self.assertEqual(self.db.query("SELECT * FROM arxiv_references"), [])
        self.assertEqual(sync(self.db, self, 1, metadata=metadata), (1, 4))
        self.assertEqual(self.links(), [("2024/001", "2024/002")])
        rows = self.db.query("SELECT * FROM arxiv_references ORDER BY arxiv_id")
        self.assertEqual([(r["arxiv_id"], r["eprint_id"], r["by_id"]) for r in rows], [
            ("2401.00001", "2024/002", 1), ("2401.00002", None, 1),
            ("2401.00004", None, 0), ("quant-ph/0101001", None, 1)])
        self.assertEqual(json.loads(rows[1]["authors"]), ["Zoë Smith"])
        papers = self.db.query("SELECT id, title, authors FROM papers WHERE withdrawn=0")
        arxiv = Arxiv(metadata, papers)
        for body in ("arXiv:2401.00001", "Smith. A Study Outside the Title Index.", "Jones. " + TITLE):
            self.assertEqual(Catalog(papers).references("2024/002", "References\n" + body, arxiv), (set(), []))
        self.text.execute("UPDATE pages_fts SET body='None'")
        self.text.execute("UPDATE docs SET extracted_at='v2'")
        self.assertEqual(sync(self.db, self, 1, metadata=metadata), (1, 0))
        self.assertEqual(self.db.query("SELECT * FROM arxiv_references"), [])
        self.assertEqual(self.links(), [])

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


if __name__ == "__main__":
    unittest.main()
