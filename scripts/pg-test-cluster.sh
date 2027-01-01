#!/usr/bin/env bash
# A throwaway PostgreSQL cluster for the Postgres store tests. No Docker.
#
#   scripts/pg-test-cluster.sh start    # initdb if needed, start, print DOGWOOD_PG_URL=...
#   scripts/pg-test-cluster.sh stop     # stop and delete the cluster
#   scripts/pg-test-cluster.sh url      # print DOGWOOD_PG_URL=... for a running cluster
#   scripts/pg-test-cluster.sh log      # print the end of the server's log (for a failed CI run)
#
# The server listens on a unix socket only (no TCP at all), and the socket
# directory is private to the current user. Authentication is `trust` for
# that local socket and nothing else. Never point this at data you care about.
#
# DOGWOOD_PG_DIR   where the cluster lives; default ${TMPDIR:-/tmp}/dogwood-ts-pg-test
#                  (socket paths must stay under ~100 bytes)
# DOGWOOD_PG_PORT  the port number in the socket name (default 54329)
# PG_BINDIR        the directory holding initdb, pg_ctl and psql. Without it
#                  the script looks on PATH, then in `pg_config --bindir`,
#                  then in /usr/lib/postgresql/*/bin, newest version first
#                  (where Debian and Ubuntu, and so GitHub's runners, put them).
set -euo pipefail

DIR="${DOGWOOD_PG_DIR:-${TMPDIR:-/tmp}/dogwood-ts-pg-test}"
PORT="${DOGWOOD_PG_PORT:-54329}"
DB=dogwood_test
ROLE=dogwood
MARK="$DIR/.dogwood-ts-test-cluster"

# A directory qualifies only if it has all three tools, so they are of one version.
has_tools() { [ -x "$1/initdb" ] && [ -x "$1/pg_ctl" ] && [ -x "$1/psql" ]; }
find_bindir() {
  local dir
  if [ -n "${PG_BINDIR:-}" ]; then
    has_tools "$PG_BINDIR" || { echo "PG_BINDIR=$PG_BINDIR does not hold initdb, pg_ctl and psql" >&2; return 1; }
    printf '%s\n' "$PG_BINDIR"
    return 0
  fi
  if dir="$(command -v initdb 2>/dev/null)" && dir="$(dirname "$dir")" && has_tools "$dir"; then
    printf '%s\n' "$dir"
    return 0
  fi
  if dir="$(pg_config --bindir 2>/dev/null)" && has_tools "$dir"; then
    printf '%s\n' "$dir"
    return 0
  fi
  while IFS= read -r dir; do
    if has_tools "$dir"; then
      printf '%s\n' "$dir"
      return 0
    fi
  done < <(printf '%s\n' /usr/lib/postgresql/*/bin | sort -t/ -k5,5nr)
  echo "cannot find initdb, pg_ctl and psql (PostgreSQL 14 or later server binaries): set PG_BINDIR" >&2
  return 1
}
BIN="$(find_bindir)"
initdb() { "$BIN/initdb" "$@"; }
pg_ctl() { "$BIN/pg_ctl" "$@"; }
psql() { "$BIN/psql" "$@"; }

url() { printf 'DOGWOOD_PG_URL=postgresql:///%s?host=%s&port=%s&user=%s\n' "$DB" "$DIR" "$PORT" "$ROLE"; }
running() { [ -f "$DIR/data/postmaster.pid" ] && pg_ctl -D "$DIR/data" status >/dev/null 2>&1; }

case "${1:-}" in
  start)
    if ! running; then
      if [ ! -f "$DIR/data/PG_VERSION" ]; then
        if [ -e "$DIR" ] && [ ! -f "$MARK" ] && [ -n "$(ls -A "$DIR" 2>/dev/null)" ]; then
          echo "$DIR exists, is not empty and is not a cluster made by this script; refusing to use it" >&2; exit 1
        fi
        mkdir -p "$DIR"
        chmod 700 "$DIR"
        echo "using $("$BIN/initdb" --version) from $BIN" >&2
        : > "$MARK"
        initdb -D "$DIR/data" -U "$ROLE" --auth-local=trust --auth-host=reject --encoding=UTF8 --locale=C >&2
        cat >> "$DIR/data/postgresql.conf" <<CONF
listen_addresses = ''
unix_socket_directories = '$DIR'
unix_socket_permissions = 0700
port = $PORT
max_connections = 200
shared_buffers = 32MB
fsync = off
full_page_writes = off
logging_collector = off
CONF
        printf 'local all all trust\n' > "$DIR/data/pg_hba.conf"
      fi
      pg_ctl -D "$DIR/data" -l "$DIR/server.log" -w start >&2
      exists="$(psql -h "$DIR" -p "$PORT" -U "$ROLE" -d postgres -v ON_ERROR_STOP=1 -qAt -c "SELECT 1 FROM pg_database WHERE datname = '$DB'")"
      [ "$exists" = 1 ] || psql -h "$DIR" -p "$PORT" -U "$ROLE" -d postgres -v ON_ERROR_STOP=1 -q -c "CREATE DATABASE $DB" >&2
    fi
    echo "export this before running the Postgres tests:" >&2
    url
    ;;
  url)
    running || { echo "the test cluster in $DIR is not running" >&2; exit 1; }
    url
    ;;
  log)
    if [ -f "$DIR/server.log" ]; then tail -n 200 "$DIR/server.log"; else echo "no server log in $DIR" >&2; fi
    ;;
  stop)
    if [ ! -f "$MARK" ]; then echo "no test cluster in $DIR" >&2; exit 0; fi
    if running; then pg_ctl -D "$DIR/data" -m fast -w stop >&2; fi
    rm -rf -- "$DIR"
    echo "stopped and removed $DIR" >&2
    ;;
  *)
    echo "usage: $0 start|stop|url|log" >&2; exit 2
    ;;
esac
