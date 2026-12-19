#!/usr/bin/env bash
# The nightly off-site backup (.github/workflows/backup.yml; docs/BACKUP.md says how to restore).
# Copies what can't be made again to a private bucket outside Cloudflare:
#
#   db/open-cryptology-<time>.sql.gz        a dump of the main database (private tables included)
#   manuscripts/                            the files of manuscripts posted on the site itself
#   manuscripts-removed/<day>/              the ones the site deleted or replaced, kept 30 days
#   bots/<bot>-<time>.sql.zst               a dump of each bot's own Postgres database
#
# The PDFs of ePrint papers are left out: they are copies of what is public elsewhere.
#
#   scripts/backup.sh                        # everything
#   scripts/backup.sh database manuscripts   # or any of: database, manuscripts, bots
#
# Needs rclone and Node 24; for the bots zstd and Postgres (client and server tools, of the version the
# bots' server runs or newer). And in the environment:
#   CLOUDFLARE_API_TOKEN, CF_ACCOUNT_ID, D1_DATABASE_ID    the database (Account > D1 > Edit)
#   R2_BUCKET, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY      the PDF bucket (an R2 token, read only)
#   BOTS_DATABASE_URL                                      the bots' Postgres server, as a role that can only read
#   BOTS_DATABASES                                         "<bot>=<database> ..." on that server
#   BACKUP_S3_ENDPOINT, BACKUP_S3_BUCKET, BACKUP_S3_ACCESS_KEY_ID, BACKUP_S3_SECRET_ACCESS_KEY
#                                                          the backup bucket (any S3 storage)
#   BACKUP_S3_REGION                                       optional, where the storage asks for one
#   R2_ENDPOINT, BOTS_SSLMODE                              optional, for tests: another S3 server as the source, a
#                                                          Postgres server without a certificate
#
# The workflow's logs are public: this prints counts and sizes, never file names, keys or links.
set -euo pipefail

# On GitHub the message is also the run's error annotation. To stderr, as die also runs inside $(...).
die() {
  [ -z "${GITHUB_ACTIONS:-}" ] || printf '::error title=Off-site backup::%s\n' "$*" >&2
  printf 'backup: %s\n' "$*" >&2
  exit 1
}

[ $# -gt 0 ] || set -- database manuscripts bots
for part in "$@"; do
  case "$part" in database | manuscripts | bots) ;; *) die "usage: backup.sh [database] [manuscripts] [bots]" ;; esac
done

root=$(cd "$(dirname "$0")/.." && pwd)
keep_removed_days=30  # manuscripts-removed/<day>/
keep_dumps_days=35    # every dump
keep_firsts_days=730  # the dump of the 1st of each month

for v in BACKUP_S3_ENDPOINT BACKUP_S3_BUCKET BACKUP_S3_ACCESS_KEY_ID BACKUP_S3_SECRET_ACCESS_KEY; do
  [ -n "${!v:-}" ] || die "$v is not set"
done

# rclone reads its two remotes from the environment: "site" (R2) and "offsite" (the backup).
export RCLONE_CONFIG_OFFSITE_TYPE=s3 RCLONE_CONFIG_OFFSITE_PROVIDER=Other RCLONE_CONFIG_OFFSITE_ACL=private
export RCLONE_CONFIG_OFFSITE_ENDPOINT=$BACKUP_S3_ENDPOINT
export RCLONE_CONFIG_OFFSITE_ACCESS_KEY_ID=$BACKUP_S3_ACCESS_KEY_ID
export RCLONE_CONFIG_OFFSITE_SECRET_ACCESS_KEY=$BACKUP_S3_SECRET_ACCESS_KEY
[ -z "${BACKUP_S3_REGION:-}" ] || export RCLONE_CONFIG_OFFSITE_REGION=$BACKUP_S3_REGION
export RCLONE_S3_NO_CHECK_BUCKET=true # the buckets exist; the keys may not create one
dest=offsite:$BACKUP_S3_BUCKET

# Days since a YYYY-MM-DD date (GNU date, as on the runner).
age_days() { echo $(( ($(date -u +%s) - $(date -u -d "$1" +%s)) / 86400 )); }

tmp=$(mktemp -d)
cleanup() {
  [ ! -f "$tmp/pg/postmaster.pid" ] || pg_ctl -D "$tmp/pg" -m immediate stop >/dev/null 2>&1 || true
  rm -rf "$tmp"
}
trap cleanup EXIT

# store_dump <label> <dir> <file>: put $tmp/<file> in <dir>/ of the backup.
store_dump() {
  rclone copyto "$tmp/$3" "$dest/$2/$3"
  [ "$(rclone lsf "$dest/$2/" --include "$3" | wc -l)" -eq 1 ] || die "$1: the dump did not arrive in the backup"
  echo "$1: $3 stored, $(du -h "$tmp/$3" | cut -f1)"
}

# prune_dumps <label> <dir> <name>: of the dumps <dir>/<name>-<time>..., keep every one for
# $keep_dumps_days days, and each month's first for $keep_firsts_days.
prune_dumps() {
  local f day kept=0 pruned=0
  while IFS= read -r f; do
    day=$(sed -nE "s/^$3-([0-9]{4}-[0-9]{2}-[0-9]{2})T.*/\\1/p" <<<"$f")
    [ -n "$day" ] || continue
    if [ "$(age_days "$day")" -gt "$keep_firsts_days" ] || { [ "$(age_days "$day")" -gt "$keep_dumps_days" ] && [ "${day:8:2}" != 01 ]; }; then
      rclone deletefile "$dest/$2/$f"
      pruned=$((pruned + 1))
    else
      kept=$((kept + 1))
    fi
  done < <(rclone lsf "$dest/$2/" --files-only)
  echo "$1: $kept dumps kept, $pruned old ones removed"
}

backup_database() {
  for v in CLOUDFLARE_API_TOKEN CF_ACCOUNT_ID D1_DATABASE_ID; do [ -n "${!v:-}" ] || die "$v is not set"; done
  local name
  # The export holds up the database, so start it between the Worker's crons: the 5-minute one sends
  # notification emails, and the hourly one runs at :02 (worker/wrangler.jsonc). GitHub starts
  # scheduled jobs late, so the workflow's own minute can't be relied on.
  while [ $((10#$(date -u +%M) % 5)) -ne 3 ]; do sleep 5; done
  name=open-cryptology-$(date -u +%Y-%m-%dT%H%M%SZ).sql.gz
  node "$root/scripts/backup-db.mjs" export "$tmp/db.sql"
  gzip -9 <"$tmp/db.sql" >"$tmp/$name"
  rm -f "$tmp/db.sql"
  store_dump database db "$name"
  rm -f "${tmp:?}/$name"
  prune_dumps database db open-cryptology
}

# "<files> <bytes>" of a remote path ($2 says which, for the error).
size_of() {
  local json
  json=$(rclone size --json --fast-list "$1") || die "could not list $2"
  node -e 'const s = JSON.parse(process.argv[1]); console.log(s.count, s.bytes)' "$json"
}

backup_manuscripts() {
  for v in CF_ACCOUNT_ID R2_BUCKET R2_ACCESS_KEY_ID R2_SECRET_ACCESS_KEY; do [ -n "${!v:-}" ] || die "$v is not set"; done
  export RCLONE_CONFIG_SITE_TYPE=s3 RCLONE_CONFIG_SITE_PROVIDER=Cloudflare RCLONE_CONFIG_SITE_REGION=auto
  export RCLONE_CONFIG_SITE_ENDPOINT=${R2_ENDPOINT:-https://$CF_ACCOUNT_ID.r2.cloudflarestorage.com}
  export RCLONE_CONFIG_SITE_ACCESS_KEY_ID=$R2_ACCESS_KEY_ID
  export RCLONE_CONFIG_SITE_SECRET_ACCESS_KEY=$R2_SECRET_ACCESS_KEY
  local src=site:$R2_BUCKET/manuscripts out have had today
  out=$(size_of "$src" "the site's bucket")
  read -r have _ <<<"$out"
  out=$(size_of "$dest/manuscripts" "the backup")
  read -r had _ <<<"$out"
  # A bucket that lost all its files, or a tenth of many, overnight is the disaster, not something to copy.
  if [ "$have" -eq 0 ] && [ "$had" -gt 0 ] || { [ "$had" -ge 20 ] && [ $((have * 10)) -lt $((had * 9)) ]; }; then
    die "the site holds $have manuscript files and the backup $had: not syncing. If that is right, sync by hand"
  fi
  if [ "$have" -eq 0 ]; then
    echo "manuscripts: none yet"
    return
  fi
  today=$(date -u +%F)
  # Files the site no longer has, or has changed, move to manuscripts-removed/<today>/ instead of going.
  rclone sync "$src" "$dest/manuscripts" --backup-dir "$dest/manuscripts-removed/$today" --checksum --fast-list
  local now_files now_bytes src_files src_bytes
  out=$(size_of "$src" "the site's bucket")
  read -r src_files src_bytes <<<"$out"
  out=$(size_of "$dest/manuscripts" "the backup")
  read -r now_files now_bytes <<<"$out"
  echo "manuscripts: site $src_files files, $((src_bytes / 1000)) kB; backup $now_files files, $((now_bytes / 1000)) kB"
  [ "$now_files" -ge "$have" ] || die "the backup holds $now_files files; the site had $have when the sync began"

  local d pruned=0
  while IFS= read -r d; do
    d=${d%/}
    [[ "$d" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]] || continue
    if [ "$(age_days "$d")" -gt "$keep_removed_days" ]; then
      rclone purge "$dest/manuscripts-removed/$d"
      pruned=$((pruned + 1))
    fi
  done < <(rclone lsf "$dest/manuscripts-removed/" --dirs-only 2>/dev/null || true)
  echo "manuscripts: $pruned days of removed files older than $keep_removed_days days dropped"
}

# The bots keep their runs, conversations and findings in databases of their own, on one Postgres
# server outside Cloudflare. Their site keys (oc_auth) stay out: the role can't read that table, and
# the bots' schema makes it again.
backup_bots() {
  for v in BOTS_DATABASE_URL BOTS_DATABASES; do [ -n "${!v:-}" ] || die "$v is not set"; done
  [[ "$BOTS_DATABASE_URL" =~ ^postgres(ql)?://([^:/@]+):([^:/@]+)@([^:/@]+)(:([0-9]+))?/ ]] ||
    die "BOTS_DATABASE_URL is not postgresql://user:password@host/database"
  local user=${BASH_REMATCH[2]} password=${BASH_REMATCH[3]} host=${BASH_REMATCH[4]} port=${BASH_REMATCH[6]:-5432}
  local sslmode=${BOTS_SSLMODE:-verify-full} sslroot=system
  [ "$sslmode" = verify-full ] || sslroot=
  export LC_ALL=C PGCONNECT_TIMEOUT=30

  # "there" is the bots' server; "here" a throwaway one on this machine, to load the dumps into.
  there() { PGHOST=$host PGPORT=$port PGUSER=$user PGPASSWORD=$password PGSSLMODE=$sslmode PGSSLROOTCERT=$sslroot "$@"; }
  here() { PGHOST=$tmp PGPORT=5432 PGUSER=postgres "$@"; }
  # What went wrong there, without the server's address.
  why() { { grep -m1 -i error "$tmp/err" || echo "no error message"; } | sed -E "s/$host/the server/g; s/[0-9]+(\.[0-9]+){3}/-/g"; }
  initdb -D "$tmp/pg" -U postgres --auth=trust --encoding=UTF8 --locale=C >/dev/null
  pg_ctl -D "$tmp/pg" -l "$tmp/pg.log" -w start >/dev/null \
    -o "-c listen_addresses='' -k $tmp -c fsync=off -c wal_level=minimal -c max_wal_senders=0" ||
    die "bots: could not start a Postgres server to check the dumps"

  local pair bot db name counts papers runs tables rows began
  for pair in $BOTS_DATABASES; do
    bot=${pair%%=*} db=${pair#*=}
    counts="select (select count(*) from papers), (select count(*) from runs)"
    IFS='|' read -r papers runs < <(there psql -XqAt -d "$db" -c "$counts" 2>"$tmp/err") || die "$bot: $(why)"
    name=$bot-$(date -u +%Y-%m-%dT%H%M%SZ).sql.zst
    began=$SECONDS
    # Render's Postgres sets a column option of its own (pg_attver), which any other Postgres refuses.
    # Rows can't match: none of the tables' first columns holds free text, and a COPY line has no breaks.
    there pg_dump -d "$db" --no-owner --no-privileges --exclude-table=public.oc_auth --lock-wait-timeout=30s 2>"$tmp/err" |
      sed -E '/^ALTER TABLE ONLY [^ ]+ ALTER COLUMN [^ ]+ SET \(pg_attver=[0-9]+\);$/d' |
      zstd -q -9 -T0 -o "$tmp/$name" || die "$bot: the dump failed: $(why)"
    echo "$bot: dumped in $((SECONDS - began)) s"
    store_dump "$bot" bots "$name"

    # Load it, as a restore would. Errors by code alone: their text can hold a row.
    here createdb -T template0 "$bot"
    zstd -q -dc "$tmp/$name" | here psql -Xq -v ON_ERROR_STOP=1 -v VERBOSITY=sqlstate --single-transaction -d "$bot" >/dev/null 2>"$tmp/err" ||
      die "$bot: the dump is stored, but does not load in Postgres ($(tail -1 "$tmp/err" | grep -oE '[0-9A-Z]{5}$' || echo 'no code'))"
    IFS='|' read -r tables rows < <(
      here psql -XqAt -d "$bot" -c "select format('select count(*) from %I.%I;', schemaname, tablename) from pg_tables where schemaname not in ('pg_catalog', 'information_schema')" |
        here psql -XqAt -d "$bot" | awk '{ n++; s += $1 } END { printf "%d|%d\n", n, s }'
    )
    here psql -XqAt -d "$bot" -c "$counts" | awk -F'|' -v p="$papers" -v r="$runs" '{ exit !($1 >= p && $2 >= r && $1 > 0) }' ||
      die "$bot: the dump is stored, but holds fewer papers or runs than the database did before it"
    echo "$bot: $tables tables, $rows rows; loads in Postgres $(here psql -XqAt -d "$bot" -c 'show server_version' | cut -d' ' -f1)"
    here dropdb "$bot"
    rm -f "${tmp:?}/$name"
    prune_dumps "$bot" bots "$bot"
  done
}

for part in "$@"; do "backup_$part"; done
echo "backup: done"
