#!/bin/sh
# Container entrypoint: restore the SQLite state from R2 (first start only), migrate, then run the CLI
# command under `litestream replicate` so every write is streamed to R2 (final sync on exit).
# Without R2 state credentials (local runs) the command runs directly.
set -eu

DATA_DIR="${DATA_DIR:-/data}"
export DATA_DIR
DB_PATH="$DATA_DIR/state.db"
CONFIG=/app/backend/docker/litestream.yml
cd /app

if [ "$#" -eq 0 ]; then
  set -- serve-idle
fi

has_r2_state() {
  [ -n "${R2_ACCOUNT_ID:-}" ] && [ -n "${R2_STATE_BUCKET:-}" ] \
    && [ -n "${R2_STATE_ACCESS_KEY_ID:-}" ] && [ -n "${R2_STATE_SECRET_ACCESS_KEY:-}" ]
}

mkdir -p "$DATA_DIR"

if has_r2_state; then
  litestream restore -config "$CONFIG" -if-db-not-exists -if-replica-exists "$DB_PATH"
else
  echo "entrypoint: R2 state env not set; running without Litestream replication" >&2
fi

# Nothing else runs in this fresh container yet: leases/running rows left by a killed process are stale.
node backend/src/cli.ts migrate --recover

if has_r2_state; then
  # Litestream parses -exec like a shell command line: single-quote every argument.
  cmd="node backend/src/cli.ts"
  for arg in "$@"; do
    case "$arg" in
      *\'*)
        echo "entrypoint: single quotes are not supported in arguments" >&2
        exit 64
        ;;
    esac
    cmd="$cmd '$arg'"
  done
  exec litestream replicate -config "$CONFIG" -exec "$cmd"
fi

exec node backend/src/cli.ts "$@"
