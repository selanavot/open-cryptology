"""Stream only the requested paper totals from dated Semantic Scholar releases.

Semantic Scholar Academic Graph, Kinney et al. https://doi.org/10.48550/arXiv.2301.10140
Open Data Commons Attribution License https://opendatacommons.org/licenses/by/1-0/
"""

import gzip
import io
import json
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ProcessPoolExecutor, as_completed
from datetime import date

from common import FetchError, log

API = "https://api.semanticscholar.org/datasets/v1/"
EARLIEST = "2022-05-10"
DIFFS = "2023-09-05"  # earlier papers releases are full downloads only
PREFIX = b'{"corpusid":'


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def manifest(path, key):
    # Only the API gets the key. A download uses its own short-lived, signed URL.
    req = urllib.request.Request(API + path, headers={
        "x-api-key": key, "User-Agent": "open-cryptology-citations/1.0 (https://opencryptology.org)"})
    opener = urllib.request.build_opener(NoRedirect)
    for delay in (2, 10, 20, *([35] * 20)):
        time.sleep(delay)
        try:
            with opener.open(req, timeout=60) as response:
                return json.load(response)
        except urllib.error.HTTPError as e:
            if e.code != 429 and e.code < 500:
                raise FetchError(f"Dataset manifest returned HTTP {e.code}") from None
        except OSError:
            pass
    raise FetchError("Dataset manifest unavailable after retries")


def release_groups(calendar, windows):
    """Bound each runner's work. A gap in the requested dates starts a new full baseline."""
    if not calendar or sorted(set(calendar)) != calendar:
        raise FetchError("Invalid Semantic Scholar release calendar")
    groups = []
    group = []
    for day in calendar:
        if date.fromisoformat(day).isoformat() != day:
            raise FetchError("Invalid release date")
        if day < EARLIEST or not any(start <= day < stop for start, stop in windows):
            group = []
            continue
        if not group or group[0] < DIFFS <= day or len(group) >= (5 if day < DIFFS else 20):
            group = []
            groups.append(group)
        group.append(day)
    return groups


def include(records, cid, count):
    # Conflicting duplicates can occur within a shard or across files. Once invalid
    # for this release the ID stays invalid, even if a third copy agrees with one.
    records[cid] = count if records.get(cid, count) == count else None


def scan(lines, wanted, deleted):
    records = {}
    size = 0
    for size, line in enumerate(lines, 1):
        # A full release has hundreds of millions of rows. Skip irrelevant JSON before
        # decoding, but fall back to parsing if the field order or spacing changes.
        if line.startswith(PREFIX):
            raw = line[len(PREFIX):len(PREFIX) + 24].split(b",", 1)[0].split(b"}", 1)[0].strip()
            if raw.isdigit() and raw not in wanted:
                continue
        row = json.loads(line)
        cid = int(row["corpusid"])
        sid = wanted.get(str(cid).encode())
        if sid is None:
            continue
        count = row.get("citationcount")
        if deleted or (row.get("url") or "").rsplit("/", 1)[-1] != sid or type(count) is not int or count < 0:
            count = None
        include(records, cid, count)
    return size, records


def download(url, wanted, deleted):
    parsed = urllib.parse.urlsplit(url)
    if parsed.scheme != "https" or not (parsed.hostname or "").endswith(".amazonaws.com"):
        raise FetchError("Unexpected archive host")
    opener = urllib.request.build_opener(NoRedirect)
    for delay in (0, 5, 10, 20, 40):
        time.sleep(delay)
        try:
            with opener.open(url, timeout=120) as response:
                if response.status != 200 or int(response.headers["Content-Length"]) <= 0:
                    raise ValueError("Invalid shard")
                with gzip.GzipFile(fileobj=io.BufferedReader(response, 1024 * 1024)) as stream:
                    result = scan(stream, wanted, deleted)
                if response.length != 0:
                    raise EOFError("Short shard")
                return result
        except Exception as e:
            # Neither exception text nor a traceback with a signed URL belongs in public logs.
            log("Shard download failed:", type(e).__name__)
            if isinstance(e, urllib.error.HTTPError) and e.code in (401, 403):
                break
    raise FetchError("Could not verify every shard")


def stage(pool, files, wanted, deleted=False):
    if not files or not isinstance(files, list) or len(files) != len(set(files)):
        raise FetchError("Missing or repeated shards")
    records = {}
    total = 0
    for future in as_completed([pool.submit(download, url, wanted, deleted) for url in files]):
        size, rows = future.result()
        total += size
        for cid, count in rows.items():
            include(records, cid, count)
    if not total and not deleted:
        raise FetchError("Empty papers release")
    return records


def snapshots(days, targets, key):
    """Yield exact counts by corpus ID. Keep unchanged records only across verified diffs."""
    if not days:
        return
    wanted = {str(cid).encode(): sid for cid, sid in targets.items()}
    full = days if days[0] < DIFFS else days[:1]
    with ProcessPoolExecutor(max_workers=4) as pool:
        for day in full:
            data = manifest(f"release/{day}/dataset/papers", key)
            if data.get("name") != "papers":
                raise FetchError("Unexpected dataset")
            state = stage(pool, data["files"], wanted)
            yield day, state.copy()
        if len(full) == len(days):
            return
        # Request small consecutive ranges so signed links remain fresh.
        for i in range(0, len(days) - 1, 8):
            segment = days[i:i + 9]
            data = manifest(f"diffs/{segment[0]}/to/{segment[-1]}/papers", key)
            diffs = data["diffs"]
            if [(d["from_release"], d["to_release"]) for d in diffs] != list(zip(segment, segment[1:])):
                raise FetchError("Incomplete release chain")
            for diff in diffs:
                state.update(stage(pool, diff["update_files"], wanted))
                state.update(stage(pool, diff["delete_files"], wanted, deleted=True))
                yield diff["to_release"], state.copy()
