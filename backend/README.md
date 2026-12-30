# Backend worker

Node 24 worker that scrapes the platforms, stores state in SQLite (`$DATA_DIR/state.db`) and publishes the
static feeds. Architecture and contracts: `docs/scraping.md`, `docs/database.md`, `docs/infrastructure.md`.

## Local

```sh
npm ci
cp .env.example .env                       # fill locally; never commit
node backend/src/cli.ts migrate
node backend/src/cli.ts run --platform=cera --no-upload
node backend/src/cli.ts run --platform=cera --replay=<runUuid>   # re-parse an archived run, no network
```

Raw responses are archived under `$DATA_DIR/raw/<platform>/<runUuid>/` (`<sha256>.gz` + `index.jsonl`,
no cookies/auth headers/request bodies) and pruned to the last 5 runs per platform.

## Container

Image `ghcr.io/qinclaes/benefits-scanner-worker:<sha>` is built by `.github/workflows/backend-image.yml`
from `backend/Dockerfile` (context = repo root). It contains Litestream (pinned, checksum-verified), runs
as user `app` (uid 10001) and only writes to the `/data` volume. No port is exposed.

```sh
docker build -f backend/Dockerfile -t benefits-scanner-worker .
docker run --rm --env-file .env -v bs-data:/data benefits-scanner-worker              # serve-idle (default)
docker run --rm --env-file .env -v bs-data:/data benefits-scanner-worker run --platform=cera --no-upload
```

Entrypoint (`backend/docker/entrypoint.sh`):

1. When all R2 state vars are set (`R2_ACCOUNT_ID`, `R2_STATE_BUCKET`, `R2_STATE_ACCESS_KEY_ID`,
   `R2_STATE_SECRET_ACCESS_KEY`): `litestream restore -if-db-not-exists -if-replica-exists`.
2. `node backend/src/cli.ts migrate`.
3. With R2 state: `litestream replicate -exec "node backend/src/cli.ts <args>"` (continuous replication,
   final sync on exit); otherwise `node backend/src/cli.ts <args>` directly.

On Coolify the app runs the default command `serve-idle` (keeps the container and Litestream replication
alive). Scheduled tasks run inside that container, e.g. `node backend/src/cli.ts run --platform=cera`;
their writes go to the same `/data/state.db` that Litestream is already replicating. Schedules:
`docs/infrastructure.md` § Schedules.
