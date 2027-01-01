# Off-site backup

A copy of what the site and our two bots (Future Work and AI Reviewer) can't make again, outside
Cloudflare and Render, for the day an account or its data is gone. It is private: only people with
access to the storage account can read it.

Every night at 06:38 UTC, `.github/workflows/backup.yml` runs `scripts/backup.sh`, which writes to
one private bucket at an S3 storage provider:

| In the bucket | What | Kept |
|---|---|---|
| `db/open-cryptology-<time>.sql.gz` | A dump of the main D1 database | Every dump for 35 days; the dump of each month's 1st for 2 years |
| `manuscripts/` | The files of manuscripts posted on the site itself, as they are now | Always |
| `manuscripts-removed/<day>/` | The ones the site deleted or replaced that day | 30 days |
| `bots/future-work-<time>.sql.zst`, `bots/ai-reviewer-<time>.sql.zst` | A dump of each bot's own Postgres database: its runs with their whole conversations, findings, reviews, experiments and prompts | As `db/` |

Each run checks its own work: the dump is loaded into SQLite on the runner (`integrity_check`, and
it holds at least the papers the site had before the export), and the backup must hold as many
manuscript files as the site. The copy of the manuscripts stops, leaving the backup as it was, when
the site has lost all of them, or a tenth of 20 or more. Each bot's dump is loaded into a new Postgres
server on the runner, where it must hold at least the papers and runs the bot had before it. The bots
are a job of their own, so a failure there doesn't stop the site's backup, or the other way round. A
failed run emails the repository owner, as any failed scheduled workflow does.

D1 answers no other query while the dump is made, so the site's database pauses once a night, for
about 10 seconds. The pause grows with the rows dumped, and the citation history made it a minute, so
those rows stay out (`SKIP_ROWS` in `scripts/backup-db.mjs`). Every other table is in the dump, a new
one too, or the run fails. The script starts the dump between the Worker's 5-minute crons, so that the pause
doesn't cut into a run that is sending notification emails. The bots' databases stay in use during
their dumps, but a change of their tables waits for the dump to end, and so does what comes after it:
a bot's worker that starts in that minute (it applies its schema first) holds up its reports site.

## What is not in it

All of this can be had again, or isn't worth keeping:

- **The PDFs of ePrint papers** (41,000 files, 32 GB): copies of what is public elsewhere. The dump's
  `sources` and `versions` tables say where each came from: the community GitHub mirror, the Wayback
  Machine, or an upload by a reader (about 3,000), which would have to be sent again.
- **Citation history** (the rows of `citation_snapshots`, about 5 million; the dump has the empty
  table). After a restore, run the "Semantic Scholar citations" workflow with `every_title` ticked: it
  brings back current counts and queues first matches for the
  [monthly history job](INGESTION.md#monthly-citation-history). Restoring an empty citation
  table can mean a full archive scan. Review the **plan** before a manual **publish**.
  The job can recover verified observations back to May 2022 while Semantic Scholar offers
  the releases. The weekly job's exact observations from 2026-12-21 onward cannot be
  reconstructed from releases made on different days or missing some papers.
- **Internal references** (`paper_references`, `arxiv_references` and `reference_sources`). After restoring the text
  database, rerun the [bibliography indexer](INGESTION.md#internal-paper-references).
- **The text database** (`open-cryptology-text-2`): run the "Paper text" workflow with `bulk: yes`
  (`.github/workflows/text.yml`).
- **Search vectors** (Vectorize index `open-cryptology-papers`): the hourly cron embeds every paper
  after `meta.dense_cursor`; set that row to `|` to start from the first paper (`worker/src/dense.ts`).
- **Pre-built pages** (KV namespace `open-cryptology-pages`): the crons make them again
  (`worker/src/prebuilt.ts`).
- **Worker secrets.** Cloudflare never shows them again, so keep the values in a password manager.
  The site has `CONTACT_CC`, `CONTACT_FORM_TO`, `CONTACT_TO`, `GITHUB_CLIENT_SECRET`, `GOOGLE_CLIENT_SECRET`,
  `INDEXNOW_KEY`, `ORCID_CLIENT_SECRET` and `TURNSTILE_SECRET`.
- **Traffic logs** (Workers Logs, Analytics Engine) and the staging database and bucket.
- **The bots' keys to the site** (`oc_auth` in their databases): connect the bot again instead.
- **The folders of reviews in progress** (AI Reviewer's disk on Render): a review whose folder is gone
  starts over.
- **Code and schema:** this repository, and the bots' own, which also keeps their settings
  (`render.yaml`).

## Settings

Repository secrets and variables (Settings > Secrets and variables > Actions):

| Name | Kind | What |
|---|---|---|
| `CLOUDFLARE_API_TOKEN` | secret | The harvest's token (*Account > D1 > Edit*: an export locks the database, so D1 counts it as a write) |
| `R2_BACKUP_ACCESS_KEY_ID`, `R2_BACKUP_SECRET_ACCESS_KEY` | secrets | An R2 API token, *Object Read only*, for `open-cryptology-pdfs` alone |
| `BOTS_DATABASE_URL` | secret | The bots' Postgres server, as the role `backup`: it reads every table but `oc_auth`, and writes none. `scripts/backup_role.sh` in the bots' repository makes the role and sets this; run it again for a new password |
| `BACKUP_S3_ACCESS_KEY_ID`, `BACKUP_S3_SECRET_ACCESS_KEY` | secrets | Keys for the backup bucket, read and write |
| `BACKUP_S3_ENDPOINT` | variable | The storage's S3 address, `https://hel1.your-objectstorage.com` (Hetzner, Helsinki) |
| `BACKUP_S3_BUCKET` | variable | The bucket's name |
| `BACKUP_S3_REGION` | variable | `hel1`; leave it out where the storage has no regions |

## Who can read it

Whoever can sign in to the storage project (Hetzner, `open-cryptology-backup`) or holds a key to the
bucket. The dumps are not encrypted, so that no lost key can make them useless; they hold private
tables (email addresses, for one; log-in tokens only as hashes) and work of the bots that was never
published. Every account with access needs two-factor log-in. To let someone restore, invite them to
the project.

## Restore

You need Node 24 and this repository, and `rclone` for more than a file or two. Point rclone at the
backup bucket once:

```sh
rclone config create offsite s3 provider=Other acl=private endpoint=<BACKUP_S3_ENDPOINT> access_key_id=<key> secret_access_key=<secret>
```

### The database

```sh
rclone lsf offsite:<bucket>/db/ | tail -5
rclone copy offsite:<bucket>/db/open-cryptology-<time>.sql.gz .
gunzip -c open-cryptology-<time>.sql.gz > dump.sql
node scripts/backup-db.mjs check dump.sql
```

(Or download the file from the storage provider's website: the bucket's Files tab, then `db`.)

The dump is what `sqlite3 .dump` prints and loads in SQLite 3.50 or newer
(`sqlite3 site.db < dump.sql`), full-text tables included. D1 can't import that form, so for a D1
database convert it first:

```sh
node scripts/backup-db.mjs to-d1 dump.sql d1.sql
npx wrangler d1 create open-cryptology
npx wrangler d1 execute open-cryptology --remote --file d1.sql
```

Then put the new database's id in `worker/wrangler.jsonc`, `worker/wrangler.text.jsonc` and the
workflows (in a new Cloudflare account, the KV namespace's id too). `to-d1` writes tables and rows
first, makes the full-text tables again and fills them, and adds indexes and triggers last. The import is one transaction: it lands whole or not at all.
Delete `dump.sql` and `d1.sql` when you are done: they hold private tables.

When the Cloudflare account is fine and only data went wrong in the last 30 days, D1 Time Travel
(`wrangler d1 time-travel restore`) is quicker than any of this.

### The manuscripts

With a second rclone remote for the R2 bucket to fill (`provider=Cloudflare`, an R2 token that can
write):

```sh
rclone copy offsite:<bucket>/manuscripts r2:open-cryptology-pdfs/manuscripts --checksum
```

Each file has the same name as in R2 (`manuscript_versions.file_key`). One the site deleted or
replaced in the last 30 days is under `manuscripts-removed/<day>/`.

### After that

Recreate the Worker secrets, deploy, then rebuild the text database and the search vectors
(above).

### A bot's database

You need `zstd` and `psql` 17.6 or newer, and an empty database on any Postgres 17 or newer:

```sh
rclone copy offsite:<bucket>/bots/<bot>-<time>.sql.zst .
zstd -dc <bot>-<time>.sql.zst | psql "<the empty database's URL>" -X -q -v ON_ERROR_STOP=1 --single-transaction
```

It lands whole or not at all. To run the bot on it, make the role its reports site connects as
(`fw_public` for Future Work, `air_public` for AI Reviewer) and point its worker there: when the worker
starts, it makes `oc_auth` again, lets that role in, and takes up the runs that were queued. Then
connect the bot to the site, as its own README says; until then it can post nothing.
