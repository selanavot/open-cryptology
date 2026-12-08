# pipeline/

Python 3 (stdlib only) scripts that fill the **local** Wrangler D1/R2 emulation for the Worker in
`worker/`. Run them from the repo root with `python3 -I`. They shell out to
`npx --no-install wrangler` inside `worker/` (bindings `DB` and bucket `open-cryptology-pdfs`, `--local`
by default) and to `gh` for GitHub listings.

Nothing here writes data into git: generated SQL, caches and temp PDFs go under `data/`
(gitignored) and are deleted after use. Nothing here fetches PDFs from eprint.iacr.org.
In production, metadata stays current via `harvest_remote.py` on GitHub Actions every 8 h
(`.github/workflows/harvest.yml`, details in `docs/INGESTION.md`); how PDFs get
into R2 is described in `docs/INGESTION.md`.

| Script | Does | Network |
|---|---|---|
| `harvest_oai.py` | OAI-PMH ListRecords (oai_dc) -> `papers`, FTS rebuild, `meta.last_harvest` | eprint.iacr.org/oai, one client, >= 3 s/request, stops at first 403/429 |
| `harvest_remote.py` | production harvest (run by GitHub Actions): OAI-PMH ListRecords from `meta.last_harvest` minus `--lookback-days` (30) -> remote D1 via the D1 HTTP API (same upsert and stream events as `harvest_oai.py`, unchanged records skipped), then one RSS read for current PDF sizes (`pdf_latest_size`, sets/clears `pdf_maybe_stale`; problems only warn), `meta.harvest_last_run` / `harvest_last_ok`; exits non-zero on block pages, HTTP != 200, OAI or D1 errors. Env: `CLOUDFLARE_API_TOKEN` (D1 Edit), optional `OAI_BASE`, `RSS_URL` (`off` to skip) | eprint.iacr.org/oai + /rss/rss.xml, one client, >= 3 s/request, <= 30 pages/run |
| `extract_text.py` | each paper's default PDF -> machine-generated page text in the TEXT D1 (`db/text-schema.sql`): full-text search and `/YYYY/NNN.md`. `pdftotext -tsv` (default reading order, not `-layout`, with word boxes: headers/footers dropped, `^{..}`/`_{..}` for raised/lowered text, line-end hyphens, small caps and glyphs dropped by old fonts repaired), tesseract for pages without a usable text layer (`apt-get install poppler-utils tesseract-ocr wamerican`), NFKC, one row per PDF page; re-extracts when `pdf_sha256` or the extractor changes. A served PDF that isn't a complete file (`pdfcheck.py`) fails the run with the ids to repair. Run by GitHub Actions every 4 h (`.github/workflows/text.yml`, 1,500 papers a run); `--local --pdf-dir DIR` for local D1. Env: `CLOUDFLARE_API_TOKEN`, `TEXT_DATABASE_ID` | opencryptology.org PDFs (served from R2), 4 at a time |
| `text_server.py` | the on-upload extractor: an HTTP server (PDF in, `extract_text.py`'s TEXT statements out) in the Cloudflare Container of the `open-cryptology-text` Worker (`worker/wrangler.text.jsonc`, `worker/src/textjob.ts`), image `text.Dockerfile` (same Ubuntu and packages as the scheduled job). No network | none |
| `pdfcheck.py` | is a PDF complete (`%PDF-` header, `startxref` + `%%EOF`)? The twin of `worker/src/pdfcheck.ts`, for every script that stores or reads PDFs: Wayback captures cut off at crawl time (at 1 or 5 MiB) still start with `%PDF-` | - |
| `repair_truncated.py` | takes cut-off PDFs off the site: `plan --ids ...` (or `--scan` for round sizes) checks every version we hold, `apply` points each paper at its newest complete version (or clears its PDF so it asks for an upload) and deletes the broken versions rows, `delete-r2 --confirm` removes their objects. State in `data/repair-truncated/` (`report.md`, `before.json`) | opencryptology.org (each stored version) |
| `rss_backfill.py` | one-off: ePrint PDF sizes from archived RSS snapshots (Wayback) -> SQL file of the harvest's guarded UPDATEs, for papers unchanged since the snapshot | web.archive.org, >= 2 s/request |
| `discover_sources.py` | where PDFs can be fetched -> `sources` (no downloads) + coverage table | `gh api`; web.archive.org CDX, >= 5 s/request |
| `ingest_sample.py` | ~20 PDFs -> local R2 `pdf/YYYY/NNNN.pdf` + `papers.pdf_*` (local dev only: the only way to get PDFs into the emulated R2, to exercise the PDF route and paper pages with a mirrored copy) | raw.githubusercontent.com, web.archive.org |
| `backfill_withdrawn.py` | metadata of withdrawn papers from archived ePrint abstract pages -> remote `papers` | web.archive.org, 2 clients >= 2 s apart (eprint.iacr.org with `--source eprint`: one client, >= 5 s) |
| `verify_bench.mjs` | benchmark for upload verification (`worker/src/match.ts`): false-reject / false-accept rates on ~300 sampled papers vs the previous matcher (Node >= 23; usage in the file header) | opencryptology.org PDFs, <= 4 at a time, deleted after text extraction |
| `common.py` | polite HTTP GET (per-host spacing, backoff), SQL quoting, wrangler wrappers | |

## Usage

```sh
# 0. (once) local D1 schema
(cd worker && npx --no-install wrangler d1 execute DB --local --file ../db/schema.sql)

# 1. metadata
python3 -I pipeline/harvest_oai.py --from-dir /path/to/saved/oai   # load saved page*.xml (no network)
python3 -I pipeline/harvest_oai.py                                 # incremental from meta.last_harvest
python3 -I pipeline/harvest_oai.py --full --save-dir data/oai      # everything, keep the raw pages
#   --from/--until DATESTAMP, --dry-run, --chunk N (statements per SQL file, default 500)

# 2. sources (GitHub mirror ~1.5 min; Wayback CDX ~2 h: 168 pages of the paged CDX API, one
#    client, >= 5 s apart; reruns resume from data/cache/discover/ with --keep-cache)
python3 -I pipeline/discover_sources.py
python3 -I pipeline/discover_sources.py --skip-github --years 2025-2026 --keep-cache
python3 -I pipeline/discover_sources.py --stats-only

# 3. sample PDFs into local R2 (idempotent; tops up to -n)
python3 -I pipeline/ingest_sample.py --dry-run
python3 -I pipeline/ingest_sample.py
python3 -I pipeline/ingest_sample.py --ids 2024/123 --force

# checks
cd worker
npx --no-install wrangler d1 execute DB --local --command \
  "SELECT id FROM papers_fts WHERE papers_fts MATCH 'isogeny' LIMIT 3"
npx --no-install wrangler r2 object get open-cryptology-pdfs/pdf/2024/1731.pdf --local --file /tmp/x.pdf
```

## Data notes

- `papers.id` keeps ePrint's own spelling (`1996/002`, `2024/048`, `2024/1731`); `num` is the integer.
- Upserts change metadata columns only and never move a record backwards in time
  (`excluded.updated >= papers.updated`); `pdf_*` columns are never touched by the harvest.
- OAI deleted records carry no metadata: a new one is inserted with `title=''`, `authors='[]'`,
  `withdrawn=1`; an existing paper keeps its metadata and PDFs and gets `withdrawn=1` and
  `withdrawn_on` (the record's datestamp, unless already known). `backfill_withdrawn.py` fills
  empty withdrawn rows from archived abstract pages (see `docs/VERSIONS.md`).
- `license_code` is derived from `dc:rights` (`CC BY`, `CC BY-SA`, `CC BY-NC`, `CC BY-NC-SA`,
  `CC BY-NC-ND`, `CC0`); `retro_license = year < 2022`.
- `sources` (one row per paper and kind):
  - `github-mirror`: `arturo-kong/IACR-eprint-mirror`. File names are not always zero-padded
    (`2023/2.pdf` is `2023/002`). `captured_at` = date of the earliest commit containing the
    file's current blob (exact per file, derived from the 32-commit history), i.e. when it was
    pushed, a little after it was downloaded. `tuxxy/IACR-eprint-mirror` is an older ancestor of
    the same history and adds nothing.
  - `wayback`: latest capture of `eprint.iacr.org/YYYY/NNNN.pdf` whose payload is a 200 PDF
    (a `warc/revisit` counts when its digest matches a PDF capture: IA stores unchanged
    re-crawls as revisits, and `id_` replay returns the original bytes). Listed with the CDX
    pagination API (168 pages, ~35 s each, ~2 h). `size` is the CDX `length` (approximate).
- "fresh" in the coverage table = a source captured at/after the OAI datestamp `updated`.
  The datestamp also moves on some metadata-only edits, so this is conservative.

## Known issues

- On 2026-11-10 eprint.iacr.org started answering this machine's harvester with a Cloudflare
  "you have been blocked" 403 for `/oai` (robots.txt still 200). `harvest_oai.py` stops cleanly
  (exit 2, nothing written) and does not try to get around it. The resumptionToken loop was
  verified against a local stub serving saved pages (`--oai-url http://127.0.0.1:PORT/oai`).
- web.archive.org CDX is slow and throttles (504s, HTML "Temporarily Offline", refused
  connections). `discover_sources.py` backs off up to 10-15 min and caches finished pages.
