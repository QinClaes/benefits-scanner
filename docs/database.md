# Database (SQLite)

- Engine: `node:sqlite` (built into Node 24) — no native addon. File: `/data/state.db`.
- Pragmas on open: `journal_mode=WAL`, `synchronous=NORMAL`, `busy_timeout=10000`, `foreign_keys=ON`.
- Concurrency: multiple scheduled tasks may run at once; writes are short transactions; each
  platform run is serialized by a lease row.
- Backup: **Litestream** continuously replicates to the private R2 bucket `benefits-scanner-state`
  (path `litestream/state.db`). On container start: `litestream restore -if-db-not-exists -if-replica-exists`.
- Migrations: `backend/migrations/NNN_description.sql`, applied in order inside a transaction,
  recorded in `schema_migrations`. Never edit an applied migration; add a new one.
- The extension never talks to the DB. Feeds on R2 are derived and reproducible.

## Tables (initial migration `001_init.sql`)

```sql
CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);

CREATE TABLE platforms (
  id TEXT PRIMARY KEY,                    -- matches platforms/<id>/platform.json
  status TEXT NOT NULL DEFAULT 'active',  -- active | paused | empty
  last_run_id INTEGER REFERENCES runs(id),
  last_good_snapshot_id TEXT REFERENCES snapshots(id),
  updated_at TEXT NOT NULL
);

CREATE TABLE leases (
  platform_id TEXT PRIMARY KEY REFERENCES platforms(id),
  owner TEXT NOT NULL,                    -- run uuid
  acquired_at TEXT NOT NULL,
  expires_at TEXT NOT NULL                -- stale leases may be taken over after expiry
);

CREATE TABLE runs (
  id INTEGER PRIMARY KEY,
  platform_id TEXT NOT NULL REFERENCES platforms(id),
  uuid TEXT NOT NULL UNIQUE,
  trigger TEXT NOT NULL,                  -- schedule | manual | replay
  started_at TEXT NOT NULL, finished_at TEXT,
  status TEXT NOT NULL,                   -- running | success | skipped | failed | refused
  reason TEXT,                            -- guard name / error summary (no secrets)
  requests INTEGER NOT NULL DEFAULT 0, bytes INTEGER NOT NULL DEFAULT 0,
  offers_total INTEGER, offers_added INTEGER, offers_removed INTEGER, offers_changed INTEGER,
  adapter_version TEXT NOT NULL,
  stats_json TEXT                         -- per-category counts, coverage ratios, timings
);
CREATE INDEX runs_platform_started ON runs(platform_id, started_at DESC);

CREATE TABLE offers (
  platform_id TEXT NOT NULL REFERENCES platforms(id),
  local_id TEXT NOT NULL,                 -- platform-local id (e.g. B@W offer id, Cera sku hash)
  id TEXT NOT NULL UNIQUE,                -- "<platformId>:<localId>" public id
  data_json TEXT NOT NULL,                -- normalized Offer without matching/derived fields
  content_hash TEXT NOT NULL,             -- hash of translatable text
  input_hash TEXT NOT NULL,               -- hash of AI-relevant inputs (name, category, scraped domains)
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,             -- last successful run that observed it
  missed_runs INTEGER NOT NULL DEFAULT 0, -- consecutive successful runs without observation
  state TEXT NOT NULL DEFAULT 'active',   -- active | removed
  PRIMARY KEY (platform_id, local_id)
);

CREATE TABLE offer_domains (
  platform_id TEXT NOT NULL, local_id TEXT NOT NULL,
  hostname TEXT NOT NULL,
  include_subdomains INTEGER NOT NULL,
  relationship TEXT NOT NULL,             -- merchant | direct_platform_benefit
  basis TEXT NOT NULL,                    -- scraped | ai_verified   (manual/reviewed come from Git at publish)
  evidence_url TEXT,
  checked_at TEXT NOT NULL,
  PRIMARY KEY (platform_id, local_id, hostname),
  FOREIGN KEY (platform_id, local_id) REFERENCES offers(platform_id, local_id) ON DELETE CASCADE
);

CREATE TABLE snapshots (
  id TEXT PRIMARY KEY,                    -- snapshotId published in the feed
  platform_id TEXT NOT NULL REFERENCES platforms(id),
  run_id INTEGER REFERENCES runs(id),
  generated_at TEXT NOT NULL,
  sha256 TEXT NOT NULL, bytes INTEGER NOT NULL, offer_count INTEGER NOT NULL,
  feed_json TEXT NOT NULL,                -- exact published bytes (keep last 5 per platform)
  published_at TEXT
);

CREATE TABLE http_cache (
  url TEXT PRIMARY KEY,
  platform_id TEXT NOT NULL,
  etag TEXT, last_modified TEXT,
  status INTEGER, bytes INTEGER, sha256 TEXT,
  fetched_at TEXT NOT NULL,
  raw_path TEXT                           -- /data/raw/... (may be pruned)
);

CREATE TABLE source_schedule (
  platform_id TEXT NOT NULL, source_key TEXT NOT NULL,  -- e.g. cera/webshop, cera/CeraSelect
  last_success_at TEXT, next_due_at TEXT, last_attempt_at TEXT, last_status TEXT,
  PRIMARY KEY (platform_id, source_key)
);

CREATE TABLE ai_suggestions (
  input_hash TEXT NOT NULL,               -- sha256(platform|name|category|sorted scraped domains|promptVersion)
  prompt_version INTEGER NOT NULL,
  model TEXT NOT NULL,
  suggested_json TEXT NOT NULL,           -- raw structured output
  verified_json TEXT NOT NULL,            -- [{hostname, verdict, checks:{dns,https,brand,parked,intermediary}, verifierModel}]
  created_at TEXT NOT NULL,
  PRIMARY KEY (input_hash, prompt_version)
);

CREATE TABLE domain_checks (              -- cache of live verification per hostname+brand
  hostname TEXT NOT NULL, brand_key TEXT NOT NULL,
  result_json TEXT NOT NULL, checked_at TEXT NOT NULL,
  PRIMARY KEY (hostname, brand_key)
);

CREATE TABLE translations (
  content_hash TEXT NOT NULL, language TEXT NOT NULL, -- fr | en | de
  model TEXT NOT NULL, prompt_version INTEGER NOT NULL,
  text_json TEXT NOT NULL, created_at TEXT NOT NULL,
  PRIMARY KEY (content_hash, language, prompt_version)
);
```

## Lifecycle rules

- An offer observed in a successful run: `last_seen_at = run time`, `missed_runs = 0`, `state = active`.
- Successful run without observing it: `missed_runs += 1`; at `missed_runs >= 2` → `state = removed`
  (excluded from feeds; row kept for history). Failed/refused runs never change lifecycle.
- Guards (see `docs/scraping.md`) run **before** the lifecycle update; a refused run changes nothing.

## Retention

- `snapshots`: last 5 per platform (+ the current last-good).
- `runs`: 365 days.
- Raw responses on disk: last 5 runs per platform; nightly prune job; copies in R2 `raw/` prefix
  with an R2 lifecycle rule (90 days).
- Caches (`ai_suggestions`, `translations`, `domain_checks`): keep; `domain_checks` re-validated
  after 30 days.
