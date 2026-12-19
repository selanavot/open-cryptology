#!/usr/bin/env bash
# The nightly off-site backup (.github/workflows/backup.yml; docs/BACKUP.md says how to restore).
# Copies what can't be made again to a private bucket outside Cloudflare:
#
#   db/open-cryptology-<time>.sql.gz.age   a dump of the main database, encrypted to the people in
#                                           scripts/backup-recipients.txt (it holds private tables)
#   pdfs/                                   the PDF bucket as it is now
#   pdfs-removed/<day>/                     files the site deleted or replaced since, kept 30 days
#
#   scripts/backup.sh            # both
#   scripts/backup.sh database
#   scripts/backup.sh pdfs
#
# Needs rclone, age 1.3 or newer and Node 24, and in the environment:
#   CLOUDFLARE_API_TOKEN, CF_ACCOUNT_ID, D1_DATABASE_ID    the database (Account > D1 > Edit)
#   R2_BUCKET, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY      the PDF bucket (an R2 token, read only)
#   BACKUP_S3_ENDPOINT, BACKUP_S3_BUCKET, BACKUP_S3_ACCESS_KEY_ID, BACKUP_S3_SECRET_ACCESS_KEY
#                                                          the backup bucket (any S3 storage)
#   BACKUP_S3_REGION                                       optional, where the storage asks for one
#   R2_ENDPOINT                                            optional, another S3 server as the source (tests)
#
# The workflow's logs are public: this prints counts and sizes, never file names, keys or links.
set -euo pipefail

# On GitHub the message is also the run's error annotation. To stderr, as die also runs inside $(...).
die() {
  [ -z "${GITHUB_ACTIONS:-}" ] || printf '::error title=Off-site backup::%s\n' "$*" >&2
  printf 'backup: %s\n' "$*" >&2
  exit 1
}

part=${1:-all}
case "$part" in all | database | pdfs) ;; *) die "usage: backup.sh [all|database|pdfs]" ;; esac

root=$(cd "$(dirname "$0")/.." && pwd)
recipients=$root/scripts/backup-recipients.txt
keep_removed_days=30  # pdfs-removed/<day>/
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

backup_database() {
  for v in CLOUDFLARE_API_TOKEN CF_ACCOUNT_ID D1_DATABASE_ID; do [ -n "${!v:-}" ] || die "$v is not set"; done
  grep -qE '^(age1|ssh-)' "$recipients" || die "scripts/backup-recipients.txt names nobody: nobody could read the dump"
  local tmp name
  tmp=$(mktemp -d)
  # shellcheck disable=SC2064
  trap "rm -rf '$tmp'" EXIT
  # The export holds up the database, so start it between the Worker's crons: the 5-minute one sends
  # notification emails, and the hourly one runs at :02 (worker/wrangler.jsonc). GitHub starts
  # scheduled jobs late, so the workflow's own minute can't be relied on.
  while [ $((10#$(date -u +%M) % 5)) -ne 3 ]; do sleep 5; done
  name=open-cryptology-$(date -u +%Y-%m-%dT%H%M%SZ).sql.gz.age
  node "$root/scripts/backup-db.mjs" export "$tmp/db.sql"
  gzip -9 <"$tmp/db.sql" | age -R "$recipients" -o "$tmp/$name"
  rm -f "$tmp/db.sql"
  rclone copyto "$tmp/$name" "$dest/db/$name"
  [ "$(rclone lsf "$dest/db/" --include "$name" | wc -l)" -eq 1 ] || die "the dump did not arrive in the backup"
  echo "database: $name stored, $(du -h "$tmp/$name" | cut -f1) encrypted to $(grep -cE '^(age1|ssh-)' "$recipients") keys"
  rm -rf "$tmp"
  trap - EXIT

  # Keep every dump for $keep_dumps_days days, and each month's first for $keep_firsts_days.
  local f day pruned=0
  while IFS= read -r f; do
    day=$(sed -nE 's/^open-cryptology-([0-9]{4}-[0-9]{2}-[0-9]{2})T.*/\1/p' <<<"$f")
    [ -n "$day" ] || continue
    if [ "$(age_days "$day")" -gt "$keep_firsts_days" ] || { [ "$(age_days "$day")" -gt "$keep_dumps_days" ] && [ "${day:8:2}" != 01 ]; }; then
      rclone deletefile "$dest/db/$f"
      pruned=$((pruned + 1))
    fi
  done < <(rclone lsf "$dest/db/" --files-only)
  echo "database: $(rclone lsf "$dest/db/" --files-only | wc -l | tr -d ' ') dumps kept, $pruned old ones removed"
}

# "<files> <bytes>" of a remote path ($2 says which, for the error).
size_of() {
  local json
  json=$(rclone size --json --fast-list "$1") || die "could not list $2"
  node -e 'const s = JSON.parse(process.argv[1]); console.log(s.count, s.bytes)' "$json"
}

backup_pdfs() {
  for v in CF_ACCOUNT_ID R2_BUCKET R2_ACCESS_KEY_ID R2_SECRET_ACCESS_KEY; do [ -n "${!v:-}" ] || die "$v is not set"; done
  export RCLONE_CONFIG_SITE_TYPE=s3 RCLONE_CONFIG_SITE_PROVIDER=Cloudflare RCLONE_CONFIG_SITE_REGION=auto
  export RCLONE_CONFIG_SITE_ENDPOINT=${R2_ENDPOINT:-https://$CF_ACCOUNT_ID.r2.cloudflarestorage.com}
  export RCLONE_CONFIG_SITE_ACCESS_KEY_ID=$R2_ACCESS_KEY_ID
  export RCLONE_CONFIG_SITE_SECRET_ACCESS_KEY=$R2_SECRET_ACCESS_KEY
  local src=site:$R2_BUCKET out have had today
  out=$(size_of "$src" "the site's bucket")
  read -r have _ <<<"$out"
  out=$(size_of "$dest/pdfs" "the backup")
  read -r had _ <<<"$out"
  # A bucket that lost a tenth of its files overnight is the disaster, not something to copy.
  [ "$have" -gt 0 ] && [ $((have * 10)) -ge $((had * 9)) ] ||
    die "the site's bucket holds $have files and the backup $had: not syncing. If that is right, sync by hand"
  today=$(date -u +%F)
  # Files the site no longer has, or has changed, move to pdfs-removed/<today>/ instead of going.
  rclone sync "$src" "$dest/pdfs" --backup-dir "$dest/pdfs-removed/$today" \
    --checksum --fast-list --transfers 32 --checkers 32 --max-delete 5000 \
    --stats 2m --stats-one-line --stats-log-level NOTICE
  local now_files now_bytes src_files src_bytes
  out=$(size_of "$src" "the site's bucket")
  read -r src_files src_bytes <<<"$out"
  out=$(size_of "$dest/pdfs" "the backup")
  read -r now_files now_bytes <<<"$out"
  echo "pdfs: site $src_files files, $((src_bytes / 1000000)) MB; backup $now_files files, $((now_bytes / 1000000)) MB"
  [ "$now_files" -ge "$have" ] || die "the backup holds $now_files files; the site had $have when the sync began"

  local d pruned=0
  while IFS= read -r d; do
    d=${d%/}
    [[ "$d" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]] || continue
    if [ "$(age_days "$d")" -gt "$keep_removed_days" ]; then
      rclone purge "$dest/pdfs-removed/$d"
      pruned=$((pruned + 1))
    fi
  done < <(rclone lsf "$dest/pdfs-removed/" --dirs-only 2>/dev/null || true)
  echo "pdfs: $pruned days of removed files older than $keep_removed_days days dropped"
}

[ "$part" = pdfs ] || backup_database
[ "$part" = database ] || backup_pdfs
echo "backup: done"
