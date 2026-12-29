# Architecture

Open Cryptology: an unofficial, non-commercial mirror of the Cryptology ePrint Archive that makes papers easy to
obtain and search for humans and AI assistants, while respecting each paper's license.

## Principles

- **Git holds code only.** No PDFs, no metadata dumps. Data lives in a database and a bucket.
- **Never crawl ePrint PDFs.** eprint.iacr.org/robots.txt disallows PDF crawling and PDFs are
  behind a Cloudflare challenge; we do not bypass it. PDFs come from existing public copies
  (community GitHub mirror, Wayback Machine, arXiv/open-access copies) and verified uploads.
- **Metadata from OAI-PMH** (`https://eprint.iacr.org/oai`, CC0), harvested incrementally with
  `from=<last datestamp>`, politely (≥3 s between requests).
- **No bulk data on laptops.** Locally we use Wrangler's emulated D1/R2 with a ~20-paper PDF
  sample. Bulk copies run inside Cloudflare and stream source → R2.
- **Polite to IACR.** Metadata is harvested every 8 hours at most; PDFs are never fetched from
  eprint.iacr.org.

## Components

| Piece | Where | Notes |
|---|---|---|
| Metadata | Cloudflare D1 (`db/schema.sql`) | papers, FTS5 search, candidate sources, uploads |
| PDFs | Cloudflare R2 bucket `open-cryptology-pdfs` | `pdf/YYYY/NNNN.pdf`; more versions `pdf/YYYY/NNNN/<stamp>.pdf`; uploads under `quarantine/` |
| Site + API | Cloudflare Worker (`worker/`) | server-rendered HTML, JSON API, `llms.txt` |
| Pipeline | `pipeline/` (Python, stdlib) | initial OAI harvest → D1; source discovery; local-dev PDF sample |
| Updates | GitHub Actions every 8 h (`.github/workflows/harvest.yml`) | incremental OAI `from=` metadata harvest (30-day look-back) + RSS PDF sizes → D1 via the D1 HTTP API (`pipeline/harvest_remote.py`); PDFs come from public copies and uploads (`docs/INGESTION.md`) |
| Backup | GitHub Actions every night (`.github/workflows/backup.yml`) | the database, the manuscripts posted on the site and our bots' databases, copied to a private bucket outside Cloudflare (`docs/BACKUP.md`) |
| Site check | GitHub Actions every hour and after every deploy (`.github/workflows/site-check.yml`) | uses the live site in Chromium and WebKit (`sitecheck/check.mjs`): home page, a paper and its PDF, search, each log-in button as far as the provider. What fails twice becomes one GitHub issue assigned to the maintainer (`sitecheck/report.mjs`), closed when it works again |
| Monitoring | Worker Cron Trigger every 4 h | emails the maintainer if the harvest hasn't succeeded for 26 h (`worker/src/staleness.ts`), or if one of the two checks below stops running; failed workflow runs email via GitHub; also pings IndexNow (`worker/src/indexnow.ts`). Every 5 min: logs as errors what visitors' browsers report as blocked by our security policy or failing in our scripts (`worker/src/browserreports.ts`); nobody is emailed about these directly. A Claude Code scheduled task (cloud, the maintainer's account) runs `scripts/health.mjs` once a day, and is started by Cloudflare Issues when something new fails; it opens a PR when there is a fix, never merges, and emails the maintainer only when visitors lose something and the maintainer has to act. It reads Cloudflare with a read-only token |

## Routes (Worker)

- `/` — purpose, search box, stats, recent papers, license guidance, issues link
- `/search?q=` — FTS over title/authors/abstract and, ranked by relevance, PDF text (`worker/src/rank.ts`)
- `/YYYY/NNNN` — paper page (ePrint-like layout, yellow theme): title, authors, abstract,
  metadata (category, license, dates), PDF link if mirrored else upload form, link to the
  original ePrint page, BibTeX
- `/YYYY/NNNN.pdf` — PDF from R2 with license headers (`Link: <license>; rel="license"`) and the
  paper's comment counts (`X-Comments`, `X-Open-Issues`, `Link: <comments>; rel="replies"`); the
  text, JSON and search views say the same in their bodies (`worker/src/commentinfo.ts`)
- `/YYYY/NNNN/versions/<stamp>.pdf` — one stored version (see `docs/VERSIONS.md`)
- `/YYYY/NNNN/upload` (POST) — upload (live if verified, else quarantine); `/api/upload/YYYY/NNNN`
  (POST) — the same for agents, JSON: 201 live, 202 queued for review, 202 held (paper not listed yet)
- `/review`, `/review/<uploadId>` — maintainer review of quarantined uploads (maintainer log-in, docs/ACCOUNTS.md)
- `/report` — signed-in people report a comment, original manuscript or account; `/review/reports`,
  `/review/users/<id>`, `/review/comments/<id>` and `/review/act` (POST) — maintainer moderation:
  hide, remove, suspend, reset names, every action logged (`worker/src/moderation.ts`)
- `/api/papers/YYYY/NNNN` — JSON metadata; `/api/search?q=` — JSON search
- `/missing`, `/api/missing` — papers that need a PDF (missing or outdated), as a page and as JSON
- `/api/events?after=` — public changes, as pointers (`docs/EVENTS.md`)
- `/comments?q=`, `/api/comments?q=` — search over every comment, or the newest, with filters for
  issues; `/search` and `/api/search` show the first matches (`worker/src/commentsearch.ts`)
- `/notifications` — what happened on the papers and conversations a person follows, also in the navbar's bell (`docs/NOTIFICATIONS.md`)
- `/llms.txt` (guidance for agents), `/robots.txt`, `/contact` (POST:
  contact form on the homepage)
- `/YYYY` — a year: coverage tiles and one square per paper (green = PDF here, yellow = may be outdated, grey = missing), then
  every paper of the year (indexable: search is `noindex`, so this is how crawlers reach papers)
- `/sitemap.xml` (homepage, `/eprint`, `/popular`, `/manuscripts`, year pages, every paper page and every manuscript page that is not withdrawn); `/sitemap-text.xml` (every text page, papers' and manuscripts'); `/<INDEXNOW_KEY>.txt` (IndexNow key file)
- `/YYYY/NNN/text` — the text of the PDF as a web page, for search engines (indexable; `/YYYY/NNN.md`, the same text for agents, is `noindex` so engines see it once)

## Search engines and agents

Paper pages are their own canonical (`https://opencryptology.org/YYYY/NNN`), so search engines and
AI search (Bing feeds ChatGPT search and Copilot) send people and agents to a page where the PDF is
reachable. Credit to ePrint is for people and lives on the page (link to the original, BibTeX,
footer). Paper pages carry Google Scholar `citation_*` tags and Open Graph tags (`worker/src/seo.ts`).
The Worker cron pings IndexNow with new and changed paper pages when the `INDEXNOW_KEY` secret is
set (`worker/src/indexnow.ts`; the first run only records watermarks).

## License handling

Every live ePrint paper lists a CC license in its metadata (~93% CC BY 4.0, plus CC0, BY-SA,
BY-NC, BY-NC-SA, BY-NC-ND). Pages and API responses always show the license, the authors and a
link to the original. Papers posted before 2022 had their license assigned retroactively by
IACR; their pages say so. ND-licensed papers are served verbatim only (no derived text).
Withdrawn papers keep their page, like on ePrint: full metadata, a "withdrawn" notice and the
last PDF we hold (served with `X-Withdrawn: 1`); see `docs/VERSIONS.md`.
