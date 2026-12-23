"""Offline tests against the same SQL schema used by the Worker."""

import io
import json
import os
import sqlite3
import sys
import unittest
import urllib.error
import urllib.parse
from datetime import date, timedelta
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

    def sync(self, *pages, at="2026-12-21T05:13:00Z", dry_run=False, known=(), titles=(), every_title=False):
        """`pages`: the ePrint list. `known`: records found by ID. `titles`: records of the title searches."""
        pages = iter(pages)
        self.asked = {"venue": [], "ids": [], "query": []}

        def get(url, **kwargs):
            params = urllib.parse.parse_qs(urllib.parse.urlsplit(url).query)
            if kwargs.get("data"):
                ids = json.loads(kwargs["data"])["ids"]
                self.asked["ids"] += ids
                return json.dumps([next((r for r in known if r["paperId"] == i), None) for i in ids])
            if "query" in params:
                self.asked["query"] += params["query"]
                return titles if isinstance(titles, str) else page(*titles)
            self.asked["venue"] += params["venue"]
            answer = next(pages)
            if isinstance(answer, Exception):
                raise answer
            return answer

        with patch.object(citations, "now_iso", return_value=at), \
                patch.object(citations, "polite_get", side_effect=get) as mock:
            citations.sync(self.db, dry_run=dry_run, every_title=every_title)
        return mock.call_args_list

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
        self.assertEqual(self.asked["venue"], [citations.VENUE] * 2)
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

    def test_missing_papers_are_searched_for_by_title(self):
        self.db.paper("2024/002", "A Paper Published Elsewhere")
        self.db.paper("2024/003", "Another Paper")
        self.db.batch([("INSERT INTO venue_papers VALUES ('test','10.123/test','Published','[]','2024/003')", [])])
        self.sync(page(paper("a", count=5), paper("c", "Another Paper", 4)),
                  titles=[paper("b", "A paper published elsewhere", 9, author="Z. Smith"),
                          paper("d", "Published", 0, doi="10.123/TEST"), paper("x", "Unrelated", 99)])
        self.assertIn('"A Paper Published Elsewhere"', self.asked["query"][0])
        self.assertEqual(self.snapshots(), [
            ("2024/001", "2026-12-21", "a", 5, "title_author"),
            ("2024/002", "2026-12-21", "b", 9, "title_author"),
            ("2024/003", "2026-12-21", "c", 4, "title_author"),
        ])
        # The next week asks for that record by ID.
        eprint = page(paper("a", count=5), paper("c", "Another Paper", 4))
        self.sync(eprint, at="2026-12-28T05:13:00Z", known=[paper("b", "A paper published elsewhere", 10)])
        self.assertEqual(self.asked["ids"], ["b"])
        self.assertEqual(self.snapshots()[3], ("2024/002", "2026-12-28", "b", 10, "title_author"))
        with self.assertRaises(citations.FetchError):  # a failed search: write nothing
            self.sync(eprint, at="2027-01-04T05:13:00Z", titles='{"error":"bad"}', every_title=True)
        self.assertEqual(len(self.snapshots()), 6)

    def test_every_title_gets_its_turn(self):
        for n in range(2, 10):
            self.db.paper(f"2024/{n:03}", f"Some Long Title {n}")
        listed = [paper(str(n), f"Some Long Title {n}") for n in range(2, 10)]
        asked = []
        for week in range(citations.ROTATION):
            at = (date(2026, 12, 21) + timedelta(weeks=week)).isoformat() + "T05:13:00Z"
            self.sync(page(paper("a"), *listed), at=at, dry_run=True)
            asked += self.asked["query"]
        self.assertEqual(sorted(asked), [f'"Some Long Title {n}"' for n in range(2, 10)])
        self.sync(page(paper("a"), *listed), dry_run=True, every_title=True)
        self.assertEqual(self.asked["query"][0].count(" | "), 7)

    def test_title_phrases_and_request_size(self):
        self.assertEqual(citations.phrase("Zero-Knowledge: a proof"), '"Zero Knowledge a proof"')
        self.assertEqual(citations.phrase(r"$\Sigma$-Protocols and their many uses in $\mathbb{F}_q$"),
                         '"Protocols and their many uses in"')
        self.assertIsNone(citations.phrase("Keccak"))
        self.assertIsNone(citations.phrase(r"The state diagram of $\chi$"))
        with patch.object(citations, "polite_get", return_value=page()) as get:
            citations.title_records([f"Título número {n} with several more words" for n in range(300)])
        self.assertGreater(get.call_count, 1)
        urls = [c.args[0] for c in get.call_args_list]
        self.assertLessEqual(max(map(len, urls)), citations.MAX_URL)
        self.assertEqual(sum(urllib.parse.unquote_plus(u).count(" several ") for u in urls), 300)

    def test_a_title_too_broad_to_search_for_is_left_out(self):
        def get(url, **kwargs):
            query = urllib.parse.unquote_plus(url)
            if "of the and" in query:
                raise citations.FetchError(f"HTTP 400 for {url}")
            return page(*(paper(w, w) for w in ("alpha", "beta", "gamma") if w in query))

        titles = ["one two alpha", "of the and", "one two beta", "one two gamma"]
        with patch.object(citations, "polite_get", side_effect=get):
            self.assertEqual([r["title"] for r in citations.title_records(titles)], ["alpha", "beta", "gamma"])
        with patch.object(citations, "polite_get", side_effect=citations.FetchError("HTTP 403 for x")) as denied:
            with self.assertRaises(citations.FetchError):
                citations.title_records(titles)
            self.assertEqual(denied.call_count, 1)

    def test_searches_that_stop_early_keep_what_was_found(self):
        titles = [f"Some title number {n} with several more words" for n in range(300)]
        busy = citations.FetchError("giving up on x after 30 tries (HTTP 429)")
        with patch.object(citations, "polite_get", side_effect=[page(paper("a")), busy]) as get:
            self.assertEqual(citations.title_records(titles), [paper("a")])
            self.assertEqual(get.call_count, 2)
        with patch.object(citations, "polite_get", return_value=page(paper("a"))) as get, \
                patch.object(citations.time, "monotonic", side_effect=[0, 1, citations.SEARCH_MINUTES * 60 + 1]):
            self.assertEqual(citations.title_records(titles), [paper("a")])
            self.assertEqual(get.call_count, 1)

    def test_nearly_identical_titles_on_the_eprint_list(self):
        for n, title in enumerate(["Sonic: Snarks from Updateable Reference Strings", "Attacks on a Cipher Part II",
                                   "Fast Hashing on Big Primes v2", "Fresh Results on Old Lattice Problems"], 2):
            self.db.paper(f"2024/{n:03}", title)
        old = {**paper("o", "Fresh Results on Old Lattice Problem", 7), "year": 2015}
        self.sync(page(
            {**paper("s", "Sonic: Snarks from Updatable Reference Strings", 3, author="Z. Smith"), "year": 2024},
            {**paper("p", "Attacks on a Cipher Part I", 8), "year": 2024},
            {**paper("h", "Fast Hashing on Big Primes", 8), "year": 2024}, old))
        self.assertEqual(self.snapshots(), [("2024/002", "2026-12-21", "s", 3, "title_author")])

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
            self.assertEqual(citations.eprint_records(), [paper("a")])
            sleep.assert_any_call(30)
            with self.assertRaisesRegex(citations.FetchError, "HTTP 403"):
                citations.eprint_records()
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
        self.assertEqual(dict(self.db.query("SELECT key,value FROM meta WHERE key GLOB 'citations_pending:*'")), {
            "citations_pending:2024/001": "2026-12-21", "citations_pending:2024/002": "2026-12-21"})

    def test_first_matches_only_including_late_matches(self):
        self.db.paper("2024/002", "Two")
        self.sync(page(paper("a")))
        self.db.batch([("DELETE FROM meta WHERE key='citations_pending:2024/001'", [])])
        self.sync(page(paper("b", count=5), paper("c", "Two")), at="2026-12-28T05:13:00Z")
        self.assertEqual(dict(self.db.query("SELECT key,value FROM meta WHERE key GLOB 'citations_pending:*'")),
                         {"citations_pending:2024/002": "2026-12-28"})

    def test_failed_download_and_dry_run_write_nothing(self):
        first = page(paper("a"), token="more", total=2)
        for pages in [(first, citations.FetchError("HTTP 403")), (first, first), (page(),),
                      (page(paper("a"), total=10),), (page(paper("a", count=-1)),),
                      (page(paper("a", count=None)),), ('{"error":"bad page"}',)]:
            with self.subTest(pages=pages), self.assertRaises((citations.FetchError, citations.HarvestError)):
                self.sync(*pages)
        self.sync(page(paper("a")), dry_run=True)
        self.assertEqual(self.snapshots(), [])
        self.assertFalse(self.db.query("SELECT * FROM meta WHERE key GLOB 'citations_pending:*'"))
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
        self.assertEqual(len(self.db.query("SELECT * FROM meta WHERE key GLOB 'citations_pending:*'")), 501)
        summary = self.db.query("SELECT value FROM meta WHERE key='citations_last_run'")[0][0]
        self.assertEqual(json.loads(summary)["matched"], 501)


if __name__ == "__main__":
    unittest.main()
