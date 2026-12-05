#!/usr/bin/env bash
# Backs up the resolver's PostgreSQL database, and restores it.
#
#   scripts/database-backup.sh backup [--unencrypted]
#   scripts/database-backup.sh restore --yes FILE
#
# A backup is one pg_dump archive (custom format, compressed), streamed
# straight into age and encrypted to the recipients in BACKUP_RECIPIENTS_FILE,
# so the plain dump never touches the disk. Use post-quantum recipients
# (age-keygen -pq, age 1.3 or newer): a backup kept for years must not become
# readable to whoever copies it today and has a quantum computer later. Keep
# the identity, the private half, off this server.
#
# A restore replaces the database's contents with the backup's, in a single
# transaction: if anything fails, the database is left as it was.
#
# Where the database is:
#   DATABASE_URL set    pg_dump and pg_restore on this machine connect to it.
#                       They must be at least the server's major version.
#   DATABASE_URL unset  the postgres service of the Compose stack, run from the
#                       repository's directory, with the tools inside its
#                       container, whose version always matches the server's.
#
# Settings, from the environment:
#   BACKUP_DIR              where backups go (default: backups)
#   BACKUP_RECIPIENTS_FILE  age recipients a backup is encrypted to
#   BACKUP_IDENTITY_FILE    age identity a .age backup is decrypted with
#   BACKUP_KEEP_DAYS        after a backup, older ones in BACKUP_DIR are
#                           removed (default 14; 0 keeps them all)
#   POSTGRES_SERVICE, POSTGRES_USER, POSTGRES_DB
#                           the Compose service, role and database
#                           (default postgres, fiber_offers, fiber_offers)
#   AGE                     the age command (default: age)
#
# See "Backup and restore" in docs/deployment.md.
set -euo pipefail
umask 077

AGE="${AGE:-age}"
POSTGRES_SERVICE="${POSTGRES_SERVICE:-postgres}"
POSTGRES_USER="${POSTGRES_USER:-fiber_offers}"
POSTGRES_DB="${POSTGRES_DB:-fiber_offers}"

usage() {
  sed -n '2,6p' "$0" | sed 's/^# \{0,1\}//' >&2
  exit 2
}

die() {
  echo "database-backup: $*" >&2
  exit 1
}

# Runs pg_dump or pg_restore against the database, given as described above.
pg_tool() {
  local tool="$1"
  shift
  if [ -n "${DATABASE_URL:-}" ]; then
    command -v "$tool" > /dev/null || die "$tool is not installed; install the PostgreSQL client tools, or unset DATABASE_URL to use the Compose stack's"
    "$tool" --dbname="$DATABASE_URL" "$@"
  else
    if [ -z "${COMPOSE_FILE:-}" ] && [ ! -f docker-compose.yml ]; then
      die "set DATABASE_URL, or run this from the repository's directory to use the Compose stack's database"
    fi
    docker compose exec -T "$POSTGRES_SERVICE" "$tool" --username="$POSTGRES_USER" --dbname="$POSTGRES_DB" "$@"
  fi
}

require_age() {
  command -v "$AGE" > /dev/null || die "age is not installed; post-quantum keys need age 1.3 or newer"
}

backup() {
  local encrypt=1
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --unencrypted) encrypt=0 ;;
      *) usage ;;
    esac
    shift
  done
  if [ "$encrypt" = 1 ]; then
    [ -n "${BACKUP_RECIPIENTS_FILE:-}" ] || die "set BACKUP_RECIPIENTS_FILE to a file of age recipients, or pass --unencrypted"
    [ -r "$BACKUP_RECIPIENTS_FILE" ] || die "cannot read BACKUP_RECIPIENTS_FILE ($BACKUP_RECIPIENTS_FILE)"
    require_age
  fi
  local keep_days="${BACKUP_KEEP_DAYS:-14}"
  [[ "$keep_days" =~ ^[0-9]+$ ]] || die "BACKUP_KEEP_DAYS must be a whole number of days"

  local dir="${BACKUP_DIR:-backups}"
  mkdir -p "$dir"
  local name
  name="fiber-offers-$(date -u +%Y%m%dT%H%M%SZ).dump"
  [ "$encrypt" = 1 ] && name="$name.age"
  # Written under a hidden name and renamed when complete, so a backup that
  # failed half way is never mistaken for a good one.
  partial="$dir/.$name.partial"
  trap 'rm -f "$partial"' EXIT

  # --no-owner and --no-privileges let the backup be restored as another
  # role, on another server. pg_dump writes to a pipe in both cases: given a
  # file it adds a tail that a restore does not read, so a copy cut short
  # there would still restore and pass for whole. Written to a pipe, the
  # archive ends with its data, and any cut is an error on restore.
  if [ "$encrypt" = 1 ]; then
    pg_tool pg_dump --format=custom --no-owner --no-privileges |
      "$AGE" --encrypt --recipients-file "$BACKUP_RECIPIENTS_FILE" --output "$partial"
  else
    pg_tool pg_dump --format=custom --no-owner --no-privileges | cat > "$partial"
  fi
  mv "$partial" "$dir/$name"
  echo "backup written: $dir/$name ($(wc -c < "$dir/$name") bytes)"

  # Only after a backup has succeeded, so the newest good one always stays.
  if [ "$keep_days" -gt 0 ]; then
    find "$dir" -maxdepth 1 -type f -name 'fiber-offers-*.dump*' -mtime "+$keep_days" -print -delete |
      sed 's/^/removed old backup: /'
  fi
}

restore() {
  local confirmed=0
  local file=""
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --yes) confirmed=1 ;;
      -*) usage ;;
      *)
        [ -z "$file" ] || usage
        file="$1"
        ;;
    esac
    shift
  done
  [ -n "$file" ] || usage
  [ -r "$file" ] || die "cannot read $file"
  [ "$confirmed" = 1 ] || die "a restore replaces the database's contents with the backup's. Stop the resolver and the worker, then run this again with --yes"

  # One transaction: the whole backup is in place, or nothing changed.
  local options=(--clean --if-exists --no-owner --no-privileges --single-transaction --exit-on-error)
  case "$file" in
    *.age)
      [ -n "${BACKUP_IDENTITY_FILE:-}" ] || die "set BACKUP_IDENTITY_FILE to the age identity that decrypts $file"
      [ -r "$BACKUP_IDENTITY_FILE" ] || die "cannot read BACKUP_IDENTITY_FILE ($BACKUP_IDENTITY_FILE)"
      require_age
      "$AGE" --decrypt --identity "$BACKUP_IDENTITY_FILE" "$file" | pg_tool pg_restore "${options[@]}"
      ;;
    *)
      pg_tool pg_restore "${options[@]}" < "$file"
      ;;
  esac
  echo "restored: $file"
}

case "${1:-}" in
  backup)
    shift
    backup "$@"
    ;;
  restore)
    shift
    restore "$@"
    ;;
  *) usage ;;
esac
