# Off-site backup

A copy of what the site can't make again, outside Cloudflare, for the day the Cloudflare account or
its data is gone. It is private: a few people hold keys, nobody else can read it.

Every night at 06:38 UTC, `.github/workflows/backup.yml` runs `scripts/backup.sh`, which writes to
one private bucket at an S3 storage provider:

| In the bucket | What | Kept |
|---|---|---|
| `db/open-cryptology-<time>.sql.gz.age` | A dump of the main D1 database, encrypted | Every dump for 35 days; the dump of each month's 1st for 2 years |
| `pdfs/` | The PDF bucket (`open-cryptology-pdfs`) as it is now | Always |
| `pdfs-removed/<day>/` | Files the site deleted or replaced that day | 30 days |

Each run checks its own work: the dump is loaded into SQLite on the runner (`integrity_check`, and
it holds at least the papers the site had before the export), and the bucket must hold as many
files as the site's. The sync stops without touching the backup when the site's bucket holds under
nine tenths of the backup's files. A failed run emails the repository owner, as any failed
scheduled workflow does.

D1 answers no other query while the dump is made, so the site's database pauses for those seconds
once a night. The script starts the dump between the Worker's 5-minute crons, so that the pause
doesn't cut into a run that is sending notification emails.

## What is not in it

All of this is made again from the database and the PDFs, or isn't worth keeping:

- **The text database** (`open-cryptology-text-2`): run the "Paper text" workflow with `bulk: yes`
  (`.github/workflows/text.yml`).
- **Search vectors** (Vectorize index `open-cryptology-papers`): the hourly cron embeds every paper
  after `meta.dense_cursor`; set that row to `|` to start from the first paper (`worker/src/dense.ts`).
- **Pre-built pages** (KV namespace `open-cryptology-pages`): the crons make them again
  (`worker/src/prebuilt.ts`).
- **Worker secrets.** Cloudflare never shows them again, so keep the values in a password manager.
  The site has `CONTACT_FORM_TO`, `CONTACT_TO`, `GITHUB_CLIENT_SECRET`, `GOOGLE_CLIENT_SECRET`,
  `INDEXNOW_KEY`, `ORCID_CLIENT_SECRET` and `TURNSTILE_SECRET`.
- **Traffic logs** (Workers Logs, Analytics Engine) and the staging database and bucket.
- **Code and schema:** this repository.

## Settings

Repository secrets and variables (Settings > Secrets and variables > Actions):

| Name | Kind | What |
|---|---|---|
| `CLOUDFLARE_API_TOKEN` | secret | The harvest's token (*Account > D1 > Edit*: an export locks the database, so D1 counts it as a write) |
| `R2_BACKUP_ACCESS_KEY_ID`, `R2_BACKUP_SECRET_ACCESS_KEY` | secrets | An R2 API token, *Object Read only*, for `open-cryptology-pdfs` alone |
| `BACKUP_S3_ACCESS_KEY_ID`, `BACKUP_S3_SECRET_ACCESS_KEY` | secrets | Keys for the backup bucket, read and write |
| `BACKUP_S3_ENDPOINT` | variable | The storage's S3 address, `https://hel1.your-objectstorage.com` (Hetzner, Helsinki) |
| `BACKUP_S3_BUCKET` | variable | The bucket's name |
| `BACKUP_S3_REGION` | variable | `hel1`; leave it out where the storage has no regions |

## Who can read it

The PDFs are public papers and are stored as they are. The database holds private tables (emails,
sessions), so each dump is encrypted with [age](https://age-encryption.org) to every public key in
`scripts/backup-recipients.txt`. Each person makes their own key and keeps the private half in
their password manager:

```sh
age-keygen -o backup-key.txt
```

With age 1.4 or newer it prints a post-quantum public key (`age1pq1...`) for the recipients file;
`backup-key.txt` holds the private key, to keep. age won't encrypt to a mix of these and the older
kind (`age1...`, about 60 characters), so everyone needs the new kind. A key added to the file reads the dumps made from then on; a key
removed from it still reads the earlier ones. The people who should be able to restore also need
their own read access to the bucket at the storage provider.

## Restore

You need `rclone`, `age` 1.3 or newer, Node 24 and this repository. Point rclone at the backup bucket once:

```sh
rclone config create offsite s3 provider=Other acl=private endpoint=<BACKUP_S3_ENDPOINT> access_key_id=<key> secret_access_key=<secret>
```

### The database

```sh
rclone lsf offsite:<bucket>/db/ | tail -5
rclone copy offsite:<bucket>/db/open-cryptology-<time>.sql.gz.age .
age -d -i <your private key file> open-cryptology-<time>.sql.gz.age | gunzip > dump.sql
node scripts/backup-db.mjs check dump.sql
```

The dump is what `sqlite3 .dump` prints and loads in SQLite 3.50 or newer
(`sqlite3 site.db < dump.sql`), full-text tables included. D1 can't import that form, so for a D1
database convert it first:

```sh
node scripts/backup-db.mjs to-d1 dump.sql d1.sql
npx wrangler d1 create open-cryptology
npx wrangler d1 execute open-cryptology --remote --file d1.sql
```

Then put the new database's id in `worker/wrangler.jsonc`, `worker/wrangler.text.jsonc` and the
workflows (in a new Cloudflare account, the KV namespace's id too). `to-d1` writes tables and rows first, makes the full-text tables again and fills them,
and adds indexes and triggers last. The import is one transaction: it lands whole or not at all.
Delete `dump.sql` and `d1.sql` when you are done: they hold the private tables in the clear.

When the Cloudflare account is fine and only data went wrong in the last 30 days, D1 Time Travel
(`wrangler d1 time-travel restore`) is quicker than any of this.

### The PDFs

With a second rclone remote for the R2 bucket to fill (`provider=Cloudflare`, an R2 token that can
write):

```sh
rclone copy offsite:<bucket>/pdfs r2:open-cryptology-pdfs --checksum --transfers 32
```

A single file is at the same key as in R2: `pdfs/pdf/2024/123.pdf`. One the site deleted or
replaced in the last 30 days is under `pdfs-removed/<day>/` at that key.

### After that

Recreate the Worker secrets, deploy, then rebuild the text database and the search vectors
(above).
