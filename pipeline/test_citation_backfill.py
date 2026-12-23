"""Exercise monthly citation history without network access or production credentials."""

import gzip
import io
import json
import os
import sqlite3
import sys
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import citation_backfill as backfill  # noqa: E402
import citations  # noqa: E402
import s2_archive as archive  # noqa: E402
from common import FetchError  # noqa: E402
from harvest_remote import HarvestError  # noqa: E402
from test_citations import Database  # noqa: E402

SID = "a" * 40
OTHER = "b" * 40
DAYS = ["2025-09-04", "2025-09-22", "2025-09-23", "2025-09-30"]


def line(cid, count, sid=SID):
    return json.dumps({"corpusid": cid, "url": "https://www.semanticscholar.org/paper/" + sid,
                       "citationcount": count}).encode() + b"\n"


class ArchiveTests(unittest.TestCase):
    def test_release_groups_only_cover_needed_windows(self):
        early = ["2022-05-10", "2022-05-17", "2022-05-24", "2022-05-31", "2022-06-07", "2022-06-14"]
        dates = ["2022-04-01", *early, "2023-08-29", "2023-09-05", *DAYS]
        self.assertEqual(archive.release_groups(dates, [("2025-09-05", "2025-09-30")]), [DAYS[1:3]])
        self.assertEqual(archive.release_groups(dates, [("1999-01-01", "2026-01-01")]),
                         [early[:5], early[5:] + ["2023-08-29"], ["2023-09-05", *DAYS]])
        self.assertEqual(archive.release_groups(dates, [(DAYS[0], DAYS[1]), (DAYS[-1], "2025-10-02")]),
                         [[DAYS[0]], [DAYS[-1]]])
        with self.assertRaises(FetchError):
            archive.release_groups([*dates, dates[-1]], [])

    def test_exact_identity_zeros_conflicts_and_deletions(self):
        wanted = {str(i).encode(): SID for i in range(1, 6)}
        rows = [line(1, 0), line(2, 3, OTHER), line(3, 4), line(3, 0), line(3, 4),
                line(4, None), line(5, -3), line(7, 7)]
        self.assertEqual(archive.scan(rows, wanted, False), (8, {1: 0, 2: None, 3: None, 4: None, 5: None}))
        self.assertEqual(archive.scan([b'{"corpusid":1}'], wanted, True), (1, {1: None}))

    def test_gzip_and_short_download(self):
        class Response(io.BytesIO):
            status = 200
            length = 0
            headers = {"Content-Length": "100"}

        body = gzip.compress(line(1, 9))
        with patch("s2_archive.urllib.request.build_opener") as opener, patch("s2_archive.time.sleep"):
            opener.return_value.open.return_value = Response(body)
            self.assertEqual(archive.download("https://s3.amazonaws.com/a", {b"1": SID}, False), (1, {1: 9}))
            opener.return_value.open.side_effect = lambda *a, **kw: Response(body[:-4])
            with self.assertRaises(FetchError):
                archive.download("https://s3.amazonaws.com/a", {b"1": SID}, False)
            with self.assertRaises(FetchError):
                archive.download("https://example.com/a", {}, False)

    def test_changes_and_deletions_and_fresh_baselines(self):
        def manifest(path, key):
            if path.startswith("release/"):
                return {"name": "papers", "files": ["one", "two"]}
            return {"diffs": [{"from_release": a, "to_release": b,
                               "update_files": [b], "delete_files": ["delete-" + b]}
                              for a, b in zip(DAYS, DAYS[1:])]}

        def download(url, wanted, deleted):
            updates = {"one": {1: 2, 2: 5}, "two": {1: 3}, DAYS[1]: {1: 0},
                       "delete-" + DAYS[2]: {2: None}, DAYS[3]: {1: None, 2: 9}}
            return 1, updates.get(url, {})

        with patch.object(archive, "manifest", side_effect=manifest) as get, \
                patch.object(archive, "download", side_effect=download), \
                patch.object(archive, "ProcessPoolExecutor", ThreadPoolExecutor):
            states = list(archive.snapshots(DAYS, {1: SID, 2: OTHER}, "unused"))
            self.assertEqual([state for day, state in states],
                             [{1: None, 2: 5}, {1: 0, 2: 5}, {1: 0, 2: None}, {1: None, 2: 9}])
            older = ["2022-05-10", "2022-05-17"]
            self.assertEqual(list(archive.snapshots(older, {}, "unused")), [(d, states[0][1]) for d in older])
            self.assertEqual(get.call_count, 4)

    def test_broken_chain_or_missing_file_stops_group(self):
        with patch.object(archive, "manifest", side_effect=[{"name": "papers", "files": ["a"]}, {"diffs": []}]), \
                patch.object(archive, "download", return_value=(1, {})), \
                patch.object(archive, "ProcessPoolExecutor", ThreadPoolExecutor):
            with self.assertRaisesRegex(FetchError, "chain"):
                list(archive.snapshots(DAYS, {1: SID}, "unused"))
        with self.assertRaises(FetchError):
            archive.stage(None, [], {})


class BackfillTests(unittest.TestCase):
    def setUp(self):
        self.db = Database()
        self.addCleanup(self.db.conn.close)
        self.enterContext(patch.dict(os.environ, {"S2_API_KEY": "unused"}))
        self.lookup = self.enterContext(patch.object(citations, "ask", return_value=[{"paperId": SID, "corpusId": 1}]))
        self.calendar = self.enterContext(patch.object(archive, "manifest", return_value=DAYS))

    def queue(self, pid="2025/001", submitted="2025-08-01", first="2025-10-06", sid=SID):
        self.db.paper(pid, pid)
        self.db.batch([
            ("UPDATE papers SET submitted=?1 WHERE id=?2", [submitted + "T15:43:00Z", pid]),
            ("INSERT INTO citation_snapshots VALUES (?1,?2,?3,9,'doi',?4)", [pid, first, sid, first + "T01:00:00Z"]),
            ("INSERT INTO meta VALUES (?1,?2)", [citations.PENDING + pid, first])])

    def history(self):
        return [tuple(row) for row in self.db.query(
            "SELECT week,citation_count,fetched_at FROM citation_snapshots ORDER BY week")]

    def test_weekly_match_through_backfill_and_next_sync(self):
        self.db.paper("2025/001", "First")
        self.db.batch([("UPDATE papers SET submitted='2025-09-27'", [])])
        with patch.object(citations, "gather", return_value=[("2025/001", SID, 7, "doi")]), \
                patch.object(citations, "now_iso", side_effect=["2025-10-12T23:59:59Z", "2025-10-13T00:00:00Z"]):
            self.assertEqual(citations.sync(self.db)["new"], 1)
            data = backfill.plan(self.db)
            self.assertEqual(data["groups"], [["2025-09-30"]])
            backfill.publish(self.db, data, [{"2025-09-30": {SID: [1, 5]}}], False)
            self.assertEqual(citations.sync(self.db)["new"], 0)
        self.assertFalse(self.db.query(backfill.SELECT))
        self.assertEqual(self.history(), [
            ("2025-09-29", 5, "2025-09-30T00:00:00Z"),
            ("2025-10-06", 7, "2025-10-12T23:59:59Z"),
            ("2025-10-13", 7, "2025-10-13T00:00:00Z")])

    def test_incomplete_id_batch_cannot_shift_matches(self):
        self.queue()
        self.queue("2025/002", sid=OTHER)
        with self.assertRaises(FetchError):
            backfill.plan(self.db)
        self.assertEqual(len(self.db.query(backfill.SELECT)), 2)
        self.calendar.assert_not_called()

    def test_empty_and_same_week_do_not_download(self):
        self.assertEqual(backfill.plan(self.db)["groups"], [])
        self.queue(submitted="2025-10-09")
        data = backfill.plan(self.db)
        self.assertEqual(data["groups"], [[]])
        self.assertEqual(backfill.extract(data, 0, "unused"), {})
        backfill.publish(self.db, data, [{}], False)
        self.assertFalse(self.db.query(backfill.SELECT))
        self.lookup.assert_not_called()
        self.calendar.assert_not_called()

    def test_no_premature_or_synthetic_rows_and_no_overwrite(self):
        self.queue(submitted="2025-09-04")
        self.db.batch([("INSERT INTO citation_snapshots VALUES ('2025/001','2025-09-29',?1,19,'doi','original')", [OTHER])])
        data = backfill.plan(self.db)
        self.assertEqual(data["groups"], [DAYS])
        with patch.object(archive, "snapshots", return_value=zip(DAYS, [{1: 0}, {1: 2}, {1: 3}, {1: 4}])):
            part = backfill.extract(data, 0, "unused")
        backfill.publish(self.db, data, [part], True)
        self.assertEqual(len(self.history()), 2)
        self.assertTrue(self.db.query(backfill.SELECT))
        backfill.publish(self.db, data, [part], False)
        backfill.publish(self.db, data, [part], False)
        self.assertFalse(self.db.query(backfill.SELECT))
        self.assertEqual(self.history(), [
            ("2025-09-01", 0, "2025-09-04T00:00:00Z"),
            ("2025-09-22", 3, "2025-09-23T00:00:00Z"),
            ("2025-09-29", 19, "original"),
            ("2025-10-06", 9, "2025-10-06T01:00:00Z")])

    def test_each_paper_has_its_own_submission_and_first_match_bounds(self):
        self.queue()
        self.queue("2025/002", "2025-09-23", "2025-09-29", OTHER)
        self.lookup.return_value.append({"paperId": OTHER, "corpusId": 2})
        data = backfill.plan(self.db)
        counts = {day: {SID: [1, 5], OTHER: [2, 6]} for day in DAYS}
        backfill.publish(self.db, data, [counts], False)
        rows = self.db.query("SELECT week,citation_count FROM citation_snapshots WHERE paper_id='2025/002' ORDER BY week")
        self.assertEqual([tuple(r) for r in rows], [("2025-09-22", 6), ("2025-09-29", 9)])

    def test_archive_lag_defers_a_new_paper(self):
        self.queue(submitted="2025-10-01")
        self.assertFalse(backfill.plan(self.db)["groups"])
        self.assertTrue(self.db.query(backfill.SELECT))
        self.calendar.return_value = [*DAYS, "2025-10-02"]
        self.assertEqual(backfill.plan(self.db)["groups"], [["2025-10-02"]])

    def test_unresolved_or_ambiguous_records_remain_queued(self):
        self.queue()
        self.lookup.return_value = [{"paperId": OTHER, "corpusId": 1}]
        self.assertFalse(backfill.plan(self.db)["groups"])
        self.queue("2025/002", sid=OTHER)
        self.lookup.return_value = [{"paperId": SID, "corpusId": 1}, {"paperId": OTHER, "corpusId": 1}]
        self.assertFalse(backfill.plan(self.db)["groups"])
        self.assertEqual(len(self.db.query(backfill.SELECT)), 2)
        self.calendar.assert_not_called()

    def test_invalid_results_and_failed_batch_leave_queue_and_counts_intact(self):
        self.queue()
        data = backfill.plan(self.db)
        for bad in [[], [{}], [{d: {SID: [9, 1]} for d in DAYS}], [{d: {SID: [1, -1]} for d in DAYS}]]:
            with self.assertRaises(HarvestError):
                backfill.publish(self.db, data, bad, False)
        self.db.conn.execute("CREATE TRIGGER fail BEFORE DELETE ON meta BEGIN SELECT raise(ABORT,'stop'); END")
        with self.assertRaises(sqlite3.IntegrityError):
            backfill.publish(self.db, data, [{d: {SID: [1, 7]} for d in DAYS}], False)
        self.assertEqual(len(self.history()), 1)
        self.assertTrue(self.db.query(backfill.SELECT))

    def test_withdrawal_or_different_live_id_before_publish(self):
        self.queue()
        data = backfill.plan(self.db)
        self.db.batch([("UPDATE papers SET withdrawn=1", [])])
        backfill.publish(self.db, data, [{d: {SID: [1, 1]} for d in DAYS}], False)
        self.db.batch([("UPDATE papers SET withdrawn=0", []), ("UPDATE citation_snapshots SET s2_id=?1", [OTHER])])
        backfill.publish(self.db, data, [{d: {SID: [1, 1]} for d in DAYS}], False)
        self.assertTrue(self.db.query(backfill.SELECT))
        self.assertEqual(len(self.history()), 1)

    def test_plan_extract_publish_files(self):
        self.queue()
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            output = root / "output"
            with patch.dict(os.environ, {"GITHUB_OUTPUT": str(output)}), \
                    patch.object(backfill, "DIR", root), patch.object(backfill, "PLAN", root / "plan.json"), \
                    patch.object(backfill, "remote_db", return_value=self.db), \
                    patch.object(archive, "snapshots", return_value=zip(DAYS, [{1: 2}, {}, {}, {1: 7}])):
                for args in [["plan"], ["extract", "--group", "0"], ["publish"]]:
                    with patch.object(sys, "argv", ["citation_backfill.py", *args]):
                        backfill.main()
            self.assertEqual(output.read_text(), "groups=[0]\n")
        self.assertEqual([row[1] for row in self.history()], [2, 7, 9])


if __name__ == "__main__":
    unittest.main()
