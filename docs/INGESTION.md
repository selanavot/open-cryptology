# Ingestion

How metadata and PDFs get into D1 and R2 in production. Local development uses the Python
pipeline against Wrangler's emulated D1/R2 instead (`pipeline/README.md`).

## Metadata (live)

- **Initial load:** `pipeline/harvest_oai.py` (full OAI-PMH ListRecords, written to remote D1).
- **Updates:** GitHub Actions, every 8 hours (`.github/workflows/harvest.yml`, cron
  `23 */8 * * *`, also runnable by hand) runs `pipeline/harvest_remote.py`: incremental
  `ListRecords&from=<meta.last_harvest minus 30 days>` (a new paper's datestamp is its submission
  time, but it only appears in OAI once approved, often days later; harvesting strictly from the
  watermark missed such papers; records we already hold unchanged are skipped, so the look-back
  costs no D1 writes; the `lookback_days` workflow input does a longer catch-up), following
  resumptionTokens (<= 30 pages per run,
  >= 3 s between pages, one client, descriptive User-Agent), written straight to production D1
  through the Cloudflare D1 HTTP API with the same parsing and upsert as `pipeline/harvest_oai.py`.
  Upserts touch metadata columns only, never move a record backwards in time
  (`excluded.updated >= papers.updated`) and never touch `pdf_*`. On success it advances
  `meta.last_harvest` and writes `meta.harvest_last_run` (JSON summary) and `meta.harvest_last_ok`.
  It runs on GitHub because ePrint's Cloudflare challenges requests from Cloudflare Workers.
  It also appends `paper.new` and `paper.withdrawn` to the event stream (`docs/EVENTS.md`), so
  the `events` table must exist in production D1 before a harvest with that code runs.
  - **Secret:** repository secret `CLOUDFLARE_API_TOKEN`, a Cloudflare API token with
    *Account > D1 > Edit* on the maintainer's account (Settings > Secrets and variables > Actions).
  - **Blocked runner:** ePrint blocks some of the addresses GitHub's runners share ("Your IP address
    has been blocked"). When that happens before anything was read, the script exits 75 and the
    workflow tries once more on another runner. A second block fails the run.
  - **Failure alerts:** the script exits non-zero (and the run fails) on any HTTP status other
    than 200, a non-OAI body (Cloudflare challenge/block page: reported as "blocked"), an OAI error
    other than `noRecordsMatch`, or a D1 API error. GitHub emails the repo owner about failed
    scheduled runs only if *Settings > Notifications > Actions* is set to email with
    "Send notifications for failed workflows only" checked (github.com/settings/notifications).
    Note GitHub disables scheduled workflows after 60 days without repository activity.
  - **Staleness alarm:** the Worker cron (every 4 h, `worker/src/staleness.ts`) emails
    `CONTACT_TO` "[Open Cryptology] Metadata harvest is stale" when `meta.harvest_last_ok` is
    missing or older than 26 h, at most once per 24 h (`meta.harvest_stale_alert_at`).

## PDFs

The cron does **not** fetch PDFs, and nothing fetches PDFs from eprint.iacr.org.

- **Public copies:** R2 was filled from existing public copies (the community GitHub mirror
  `arturo-kong/IACR-eprint-mirror` and Wayback Machine `id_` captures, as listed in `sources` by
  `pipeline/discover_sources.py`) by temporary helper Workers that copied source -> R2 inside
  Cloudflare. That backfill is finished and its helper retired (`docs/VERSIONS.md`); new revisions
  now come in as uploads.
- **Uploads:** anyone can upload a PDF for a paper that lacks an up-to-date copy (web form, or
  the agent API `POST /api/upload/YYYY/NNNN`). A file whose first two pages show the title and an
  author's name (`worker/src/match.ts`, measured with `pipeline/verify_bench.mjs`) goes live at
  once; any other well-formed PDF lands in `quarantine/` until the maintainer approves it at
  `/review` (maintainers only, see docs/ACCOUNTS.md; at most one summary email per 15 minutes).
  The agent API also takes a PDF for a new paper the harvest hasn't brought yet (`worker/src/early.ts`):
  the file is held in `quarantine/` (status `held`, never served) and the hourly cron checks it the
  same way once the paper is listed.
- **Staleness:** `pdf_maybe_stale = 1` when the stored copy may predate ePrint's current PDF.
  The harvest sets it whenever a record's datestamp moves past our copy's capture date. The OAI
  datestamp also moves on metadata-only edits (publication info, typically on acceptance), and OAI
  can't tell them apart, so after the OAI step the harvest reads ePrint's RSS feed once: its 100
  most recently changed papers, each with `<enclosure length>` = the current PDF's byte size. The
  size is stored as `pdf_latest_size` (with `pdf_latest_at` = the datestamp it belongs to), and the
  flag becomes exactly "our size != ePrint's size" (same size: metadata-only edit, flag cleared).
  Checked on 2026-11-11: 36/36 unflagged copies matched ePrint's size; of 36 flagged ones changed
  in the last ~6 days, 3 were metadata-only. Older flags were resolved where an archived feed
  snapshot covers them (`pipeline/rss_backfill.py`; the feed has sizes since August 2026). ePrint's
  per-paper versions page labels "PDF update" vs metadata-only too, but answers GitHub Actions
  with a Cloudflare challenge, so we don't use it.
  Flagged papers are "may be outdated": yellow on the year pages; the paper page asks for the latest
  version ("ePrint has a newer PDF" when the size says so), and the upload endpoints accept one.
  An upload of exactly the copy we serve clears the flag unless ePrint's size says otherwise; an
  upload of a copy we hold as an older version is refused; an accepted upload whose size differs
  from ePrint's known current size stays flagged, and the upload response says so (naming the
  program when the PDF's Producer shows a viewer or print-to-PDF re-save, e.g. PDFium or Skia).
  The exception is an upload whose own creation date is later than the version that size belongs
  to: ePrint has most likely posted a revision since the last harvest (2026/3265, uploaded an hour
  after its revision), so it isn't flagged. The next harvest that reads OAI to the end flags it
  after all if the paper's datestamp did not move (`RECHECK_SIZE` in `pipeline/harvest_remote.py`).

## Lessons and numbers

- **D1 free plan: 100k row writes/day.** The one-time bulk metadata import used ~219k, so bulk
  loads (metadata or `pdf_*` updates) must be split across days or run on Workers Paid.
- Sizes (2026-11-10): 28,512 OAI records (839 deleted/withdrawn); ~35 MB of metadata in D1; the
  GitHub mirror holds ~25.8k PDFs, 19.6 GB, so R2 storage exceeds the 10 GB free tier (a few
  cents a month). Some public copy exists for ~96% of live papers (100% of 1996-2025 except
  `1997/015`, which is PostScript).

## Policy notes

- ePrint's robots.txt says PDFs are under per-paper licenses and must not be used to train AI
  models. The mirror serves PDFs for reading and citation, and relays each paper's license.
- The GitHub mirror's README claims all papers are CC BY; we ignore that and use the per-paper
  license from OAI `dc:rights`.
- We never trigger Save Page Now or anything else that would make a third party fetch ePrint
  PDFs on our behalf.

## Conference lists

Bot profiles say how much of each conference a bot has scanned (`worker/src/venues.ts`).
`python3 pipeline/venues.py --apply` fills `venue_papers`: the IACR proceedings and CiC from Crossref,
each paper matched to ePrint by title and authors, then by the script's `MATCHES` (checked by hand;
`data/venues-unmatched.txt` lists what is left). Run it by hand when proceedings appear, and now and
then to pick up papers posted to ePrint later (`--local` for the dev database).

## Internal paper references

On an ePrint paper, **Cited by** lists other ePrint papers here that cite it.
**References** lists the papers it cites, including optional arXiv matches. Both counts are distinct papers.
The charts still use [Semantic Scholar totals](#weekly-citation-counts), which cover a different corpus.

`pipeline/references.py` reads the existing TEXT database and writes matched pairs to
`paper_references` in DB. It looks for a References or Bibliography heading, then ePrint
URLs or an unambiguous normalized title with nearby author names. It skips short titles
and self-links. Missing PDFs, extraction errors and renamed papers leave gaps, and a
mention can be mistaken for a citation. No PDFs are downloaded.

1. Apply both reference tables and the source tracking table to DB before deploying. Extract them with
   `sed -n '/^-- Internal paper references/,/^-- End arXiv references/p' db/schema.sql`.
2. Try `python3 -I pipeline/references.py --limit 50 --dry-run` with populated local DB and TEXT
   bindings. Omit `--dry-run` to save. The **Paper references** workflow does the same on
   production with `--remote`, using the same credentials as **Paper text**.
3. Run the workflow with `dry_run` unchecked to backfill, newest first. Each completed batch
   replaces its source papers' links and records their PDF hashes and extraction times in
   `reference_sources`, even for empty lists. Repeat until the log shows no papers due.
   Set repository variable `INDEX_REFERENCES=true` to process up to 1,000 sources daily at
   04:27 UTC. New and changed texts take priority. After 90 days the job revisits older
   bibliographies to pick up later deposits and changed titles.

To spot-check a pair, get a row with
`SELECT citing_id, cited_id FROM paper_references LIMIT 1`. Open
`/<citing_id>?links=references` and `/<cited_id>?links=cited-by`. The tabs appear only
when a paper has a visible match in either direction. The Worker filters out withdrawn
papers and links from superseded PDFs. Previously cached pages can still show older lists.

### Optional arXiv references

A work can appear in a bibliography without joining the search index. The Worker serves
these links from DB. Only the offline indexer needs the metadata snapshot.

1. Apply the **arXiv references** block to DB before deploying the Worker, even if
   enrichment is off. On a database that already has internal references, extract just
   the new statements with
   `sed -n '/^-- arXiv references/,/^-- End arXiv references/p' db/schema.sql`.
2. Set `INDEX_ARXIV_REFERENCES=true` to enable enrichment in the **Paper references**
   workflow. On a cache miss the runner downloads the public
   [Cornell arXiv metadata snapshot](https://www.kaggle.com/datasets/Cornell-University/arxiv)
   (about 2 GB compressed) and builds a SQLite lookup cached for the UTC week.
   This step runs before the D1 credentials are provided. A failed download or build
   stops the run before any links are replaced.
3. For a local dry run, download the same ZIP to `data/arxiv.zip` and run
   `python3 -I pipeline/arxiv_metadata.py data/arxiv.zip data/arxiv.sqlite`, then
   `python3 -I pipeline/references.py --arxiv data/arxiv.sqlite --limit 50 --dry-run`.
   Keep both files out of Git. To reprocess previously indexed sources immediately,
   run `UPDATE reference_sources SET indexed_at = '2000-01-01'` once and follow the
   normal backfill above. Otherwise existing sources pick up changes on their next refresh.
   Running without a lookup replaces each processed source with ePrint matches only.

Explicit arXiv identifiers can match any subject. For references without an ID,
the title and author matcher considers Cryptography and Security and Information
Theory, including cross-lists. Withdrawn records flagged in the snapshot are skipped.
An unambiguous normalized title with overlapping author evidence joins an arXiv
record to an ePrint paper. Both links share one row and the local paper gets one
backlink. External-only rows have no local discussion, reads or backlink. Renamed
versions can still appear twice. The table is rebuildable and excluded from backups.

## Weekly citation counts

The **Semantic Scholar citations** workflow (`.github/workflows/citations.yml`) runs
`python3 -I pipeline/citations.py --remote` on Mondays at 05:13 UTC. It uses the same
`CLOUDFLARE_API_TOKEN` and main D1 database as the metadata harvest. Set the repository
secret `S2_API_KEY` to a [Semantic Scholar API key](https://www.semanticscholar.org/product/api)
for a dedicated quota. Without a key, the job shares the public quota and may get throttled.
Each run makes three kinds of requests to the [Semantic Scholar API](https://api.semanticscholar.org/api-docs/graph),
at least 1.5 seconds apart:

1. Its whole IACR ePrint list.
2. The records matched in earlier weeks that aren't on that list, by ID, 500 per request.
3. Title searches, about 50 titles per request, for the papers still without a match, wherever
   they were published. An eighth of the matched papers are searched for too, in turn, since a
   published version can have a record of its own. Tick **every_title** to search for all of them.

It backs off on 429 and server errors, and stops on 403. Title searches that are still refused, or
take over 75 minutes, end early: the matches so far are saved, and the papers still missing are
searched for again next time. No PDF downloads.

Both citation workflows use the same `citation_snapshots` table and week index
in [the main D1 schema](../db/schema.sql). They share the UTC week boundary,
ID lookup and D1 connection in `pipeline/citations.py`. For the last weekly run,
including its number of first matches, check
`SELECT value FROM meta WHERE key='citations_last_run'`. The Monday job can
update the current week. The monthly job can only add missing earlier weeks.

For local development use `--local` in the Wrangler command and run
`python3 -I pipeline/citations.py --dry-run` with a populated local DB. Omit `--dry-run` to
save locally. The workflow also accepts manual runs with a dry-run checkbox. Run the offline
tests with `python3 -I pipeline/test_citations.py`.

The sync considers live ePrint papers only. It prefers a known DOI from `venue_papers`,
then an exact normalized title and an author in common (family name and first initial, since
Semantic Scholar often has only initials). A paper with neither may take a record on the ePrint
list with a nearly identical title, all the same authors, the same year (within one) and the same
numbers in the title. Records that fit several papers are skipped. When Semantic Scholar holds
both the preprint and the published version, the one with more citations is used; they are never
added up. Counts belong to the Semantic Scholar record, which may include a published
version. Credit [Semantic Scholar](https://www.semanticscholar.org/) when displaying them.

The paper page and `/api/papers/YYYY/NNN` read the latest count from D1. The
page hides the citation block at zero. The API distinguishes zero from an
unmatched paper, whose `citations` field is null. The API's
`citations.weekly` covers up to 13 consecutive observations of the same Semantic Scholar
record. The chart defaults to 13 weeks and offers 26 weeks, 52 weeks and all available
history when they add observations. Only counts for the latest record appear. A straight
line connects observations across missing weeks. This interpolation is visual only.
Tooltips show recorded totals and the weekly comparison requires consecutive observations.
The date next to the source is the last successful observation for that paper. A change measures the net
difference between counts, including any corrections to the index.

After fetching all pages, one D1 batch writes `citation_snapshots` and the
`meta.citations_last_run` summary. A snapshot records the latest observation for a paper
in a UTC week starting Monday. Reruns update that week only. Zero and unchanged counts
are recorded, missing matches leave gaps, and previous observations are never carried
forward. When comparing weeks, check that the Semantic Scholar ID stayed the same.
For a paper's history, the first row of this query is its last known count.

```sql
SELECT week, citation_count, s2_id, matched_by, fetched_at
FROM citation_snapshots WHERE paper_id = '2024/120' ORDER BY week DESC;
```

## Monthly citation history

When the weekly sync matches an ePrint paper for the first time, it writes a
`meta` key `citations_pending:YYYY/NNN` with the Monday of the first match in the
same transaction as the snapshot. A change of preferred record for a previously
matched paper does not queue it again. Check the queue with
`SELECT count(*) FROM meta WHERE key GLOB 'citations_pending:*'`.

**Monthly Semantic Scholar citation history** runs on the first of each month
at 12:27 UTC, sharing the weekly workflow's concurrency group and secrets.
The manual modes are **plan** (default, list the amount of work), **dry-run**
(stream and verify without writing) and **publish** (the scheduled behavior).
An empty queue skips the downloads. The first two steps use `S2_API_KEY`.
Only planning and publishing have D1 access.

The job groups papers by the [dated releases](https://api.semanticscholar.org/datasets/v1/release/)
they need. It starts at the later of May 10, 2022 and the ePrint submission date,
and stops before the first matched week. It uses full `papers` files for early
releases and a full baseline plus contiguous updates and deletions from September 5,
2023 onward. A batch reaching back to 2022 can stream several terabytes on GitHub
runners. Only filtered public identifiers, dates and counts are kept in short-lived
artifacts. The data comes from the [Semantic Scholar Academic Graph](https://doi.org/10.48550/arXiv.2301.10140)
by Kinney et al. under [ODC-BY 1.0](https://opendatacommons.org/licenses/by/1-0/).

Both the corpus ID and paper ID must match. A conflicting count, changed ID or
missing record leaves a gap. The last release in a UTC week wins. Archive timestamps
use midnight UTC on the source date. No earlier observations are synthesized.
Unresolved IDs and papers newer than the archive wait in the queue. Withdrawn
papers are skipped. A completed search can legitimately find no earlier counts.

All groups must verify before publication. D1 rechecks the current match and
submission date, inserts only missing weeks, and removes each completed queue
entry in the same transaction. After a failure, rerun **publish** or let the
next monthly run pick up outstanding work. Existing observations remain intact.
Run the offline tests with `python3 -I pipeline/test_citation_backfill.py`.
