"""Offline tests against the same SQL schema used by the Worker."""

import io
import json
import os
import sqlite3
import sys
import unittest
import urllib.error
import urllib.parse
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import citations  # noqa: E402
import common  # noqa: E402


class Database:
    def __init__(self):
        self.conn = sqlite3.connect(":memory:")
        self.conn.row_factory = sqlite3.Row
        self.conn.executescript((Path(__file__).resolve().parents[1] / "db/schema.sql").read_text())

    def query(self, sql, params=()):
        return self.conn.execute(sql, params).fetchall()

    def batch(self, stmts):
        with self.conn:
            for sql, params in stmts:
                self.conn.execute(sql, params)

    def paper(self, pid, title, withdrawn=False):
        self.conn.execute("INSERT INTO papers (id, year, num, title, authors, withdrawn) VALUES (?,?,?,?,?,?)",
                          (pid, int(pid[:4]), int(pid[5:]), title, '["Zoë Smith"]', withdrawn))
        self.conn.commit()


def paper(sid, title="One", count=0, author="Zoe Smith", doi=None):
    return {"paperId": sid, "title": title, "authors": [{"name": author}],
            "citationCount": count, "externalIds": {"DOI": doi}}


def page(*papers, token=None, total=None):
    return json.dumps({"data": papers, "token": token, "total": total if total is not None else len(papers)})


class CitationTests(unittest.TestCase):
    def setUp(self):
        self.db = Database()
        self.addCleanup(self.db.conn.close)
        self.db.paper("2024/001", "One!")

    def sync(self, *pages, at="2026-12-21T05:13:00Z", dry_run=False, published=()):
        with patch.object(citations, "now_iso", return_value=at), \
                patch.object(citations, "PUBLISHED", published), \
                patch.object(citations, "polite_get", side_effect=pages) as get:
            citations.sync(self.db, dry_run=dry_run)
        return get.call_args_list

    def snapshots(self):
        return [tuple(r) for r in self.db.query(
            "SELECT paper_id, week, s2_id, citation_count, matched_by FROM citation_snapshots ORDER BY 1, 2")]

    def test_bulk_pagination_and_matching(self):
        self.db.paper("2024/002", "Two")
        self.db.paper("2024/003", "Three", withdrawn=True)
        self.db.batch([("INSERT INTO venue_papers VALUES ('test','10.123/test','Published','[]','2024/002')", [])])
        first = page(paper("a"), paper("b", "Two", 30), token="next+/=", total=6)
        last = page(paper("c", "Published", 8, doi="10.123/TEST"), paper("d", "Three"),
                    paper("e", author="Other Smith"), paper("f", count=None))
        with patch.dict(os.environ, {"S2_API_KEY": "test-key"}):
            calls = self.sync(first, last)
        self.assertEqual(len(calls), 2)
        query = urllib.parse.parse_qs(urllib.parse.urlsplit(calls[1].args[0]).query)
        self.assertEqual(query["token"], ["next+/="])
        self.assertEqual(query["venue"], [citations.VENUE])
        self.assertNotIn("test-key", calls[1].args[0])
        self.assertEqual(calls[1].kwargs["headers"]["x-api-key"], "test-key")
        self.assertEqual(self.snapshots(), [
            ("2024/001", "2026-12-21", "a", 0, "title_author"),
            ("2024/002", "2026-12-21", "b", 30, "title_author"),
        ])

    def test_same_person_with_initials(self):
        for name, author, same in [
            ("C. Komlo", "Chelsea Komlo", True), ("D. Dachman-Soled", "Dana Dachman-Soled", True),
            ("I. Damgård", "Ivan Damgard", True), ("Colm O'hEigeartaigh", "Colm O hEigeartaigh", True),
            ("Z. Jones", "Zoë Smith", False), ("Other Smith", "Zoë Smith", False), ("", "Zoë Smith", False), ("王", "Zoë Smith", False),
        ]:
            with self.subTest(name=name):
                self.assertEqual(citations.same_person(name, author), same)

    def test_published_versions_come_from_their_venues(self):
        self.db.paper("2024/002", "Two")
        self.db.paper("2024/003", "Three")
        self.db.batch([("INSERT INTO venue_papers VALUES ('test','10.123/test','Published','[]','2024/003')", [])])
        eprint = page(paper("a", count=5), paper("c", "Three", 4))
        conference = page(paper("a", count=5), paper("b", "Two", 9, author="Z. Smith"),
                          paper("d", "Published", 0, doi="10.123/TEST"))
        calls = self.sync(eprint, conference, page(), published=("Conf", "Renamed Conf"))
        asked = [urllib.parse.parse_qs(urllib.parse.urlsplit(c.args[0]).query)["venue"][0] for c in calls]
        self.assertEqual(asked, [citations.VENUE, "Conf", "Renamed Conf"])
        self.assertEqual(self.snapshots(), [
            ("2024/001", "2026-12-21", "a", 5, "title_author"),
            ("2024/002", "2026-12-21", "b", 9, "title_author"),
            ("2024/003", "2026-12-21", "c", 4, "title_author"),
        ])
        with self.assertRaises(citations.FetchError):  # one failed venue: write nothing
            self.sync(eprint, citations.FetchError("HTTP 500"), at="2026-12-28T05:13:00Z", published=("Conf",))
        self.assertEqual(len(self.snapshots()), 3)

    def test_records_that_fit_several_papers_are_skipped(self):
        self.db.paper("2024/002", "Two")
        self.db.paper("2024/003", "Two")
        self.db.paper("2024/004", "Four")
        self.sync(page(paper("c", "Two"), paper("d", "Four"), paper("d", "Four")))
        self.assertEqual(self.snapshots(), [("2024/004", "2026-12-21", "d", 0, "title_author")])

    def test_rate_limit_backs_off_but_forbidden_stops(self):
        limited = urllib.error.HTTPError(citations.BULK, 429, "Slow down", {"Retry-After": "30"}, None)
        denied = urllib.error.HTTPError(citations.BULK, 403, "Forbidden", {}, None)
        response = io.BytesIO(page(paper("a")).encode())
        with patch.dict(common._last_request, clear=True), patch("common.time.sleep") as sleep, \
                patch("common.urllib.request.urlopen", side_effect=[limited, response, denied]) as get:
            self.assertEqual(list(citations.venue_records()), [paper("a")])
            sleep.assert_any_call(30)
            with self.assertRaisesRegex(citations.FetchError, "HTTP 403"):
                list(citations.venue_records())
            self.assertEqual(get.call_count, 3)

    def test_weekly_history_same_week_retry_and_missing_papers(self):
        self.db.paper("2024/002", "Two")
        self.sync(page(paper("a", count=5), paper("b", "Two")))
        self.sync(page(paper("a", count=4)), at="2026-12-27T23:59:59Z")
        self.sync(page(paper("a", count=4)), at="2026-12-28T00:00:00Z")
        self.assertEqual(self.snapshots(), [
            ("2024/001", "2026-12-21", "a", 4, "title_author"),
            ("2024/001", "2026-12-28", "a", 4, "title_author"),
            ("2024/002", "2026-12-21", "b", 0, "title_author"),
        ])

    def test_failed_download_and_dry_run_write_nothing(self):
        first = page(paper("a"), token="more", total=2)
        for pages in [(first, citations.FetchError("HTTP 403")), (first, first), (page(),),
                      (page(paper("a"), total=10),), (page(paper("a", count=-1)),),
                      (page(paper("a", count=None)),), ('{"error":"bad page"}',)]:
            with self.subTest(pages=pages), self.assertRaises((citations.FetchError, citations.HarvestError)):
                self.sync(*pages)
        self.sync(page(paper("a")), dry_run=True)
        self.assertEqual(self.snapshots(), [])
        self.assertFalse(self.db.query("SELECT * FROM meta WHERE key='citations_last_run'"))

    def test_all_chunks_and_marker_commit_together(self):
        records = [paper("a")]
        for n in range(2, 502):
            self.db.paper(f"2024/{n:03}", str(n))
            records.append(paper(str(n), str(n)))
        self.db.conn.execute("""CREATE TRIGGER fail_before_last BEFORE INSERT ON citation_snapshots
                              WHEN new.paper_id = '2024/501' BEGIN SELECT raise(ABORT, 'forced'); END""")
        with self.assertRaises(sqlite3.IntegrityError):
            self.sync(page(*records))
        self.assertEqual(self.snapshots(), [])
        self.db.conn.execute("DROP TRIGGER fail_before_last")
        self.sync(page(*records))
        self.assertEqual(len(self.snapshots()), 501)
        summary = self.db.query("SELECT value FROM meta WHERE key='citations_last_run'")[0][0]
        self.assertEqual(json.loads(summary)["matched"], 501)


if __name__ == "__main__":
    unittest.main()
