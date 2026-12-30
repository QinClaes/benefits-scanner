# Database (SQLite)

- Engine: `node:sqlite` (built into Node 24) — no native addon. File: `$DATA_DIR/state.db` (`/data/state.db` in the container; default `./.data`).
- Pragmas on open: `journal_mode=WAL`, `synchronous=NORMAL`, `busy_timeout=10000`, `foreign_keys=ON`.
- Concurrency: multiple scheduled tasks may run at once; writes are short transactions; each
  platform run is serialized by a lease row.
- Backup: **Litestream** continuously replicates to the private R2 bucket `benefits-scanner-state`
  (path `litestream/state.db`). On container start: `litestream restore -if-db-not-exists -if-replica-exists`.
- Migrations: `backend/migrations/NNN_description.sql`, applied in order inside a transaction,
  recorded in `schema_migrations`. Never edit an applied migration; add a new one.
- The extension never talks to the DB. Feeds on R2 are derived and reproducible.

## Tables (initial migration `001_init.sql`)

Code: `backend/src/db/` (`index.ts` open/migrate/transaction, `state.ts` platforms/leases/schedule/kv,
`runs.ts`, `offers.ts` offers/domains/snapshots, `stores.ts` `AiStore` + `HttpCacheStore`,
`retention.ts`). Typed functions over prepared statements; no ORM.

`schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)` is created by the migration
runner (`migrate()`), not by a migration file. Pointer columns on `platforms` are deliberately **not**
foreign keys (no FK cycle; retention can prune runs/snapshots independently).

```sql
CREATE TABLE platforms (
  id TEXT PRIMARY KEY,                    -- matches platforms/<id>/platform.json
  status TEXT NOT NULL DEFAULT 'active',  -- active | paused | empty
  last_run_id INTEGER,                    -- latest run (any status); not an FK
  last_good_snapshot_id TEXT,             -- moves only after a fully successful upload; not an FK
  updated_at TEXT NOT NULL
);

CREATE TABLE leases (
  key TEXT PRIMARY KEY,                   -- platform id, or "publish" (serialises feed+index publishing)
  owner TEXT NOT NULL,                    -- run uuid / publish id
  acquired_at TEXT NOT NULL,
  expires_at TEXT NOT NULL                -- TTL 30 min (renewed every 10 min); expired leases are taken over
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
  snapshot_id TEXT,                       -- snapshot published by this run (success only)
  stats_json TEXT                         -- {dueSources, partial, coverage, adapter, categories,
                                          --  domainCoverage, diff, ai, translation, adapterMs,
                                          --  guardFailures, invalidOffers}
);
CREATE INDEX runs_platform_started ON runs(platform_id, started_at DESC);

CREATE TABLE offers (
  platform_id TEXT NOT NULL REFERENCES platforms(id),
  local_id TEXT NOT NULL,                 -- platform-local id (e.g. B@W offer id, Cera sku hash)
  id TEXT NOT NULL UNIQUE,                -- "<platformId>:<localId>" public id
  data_json TEXT NOT NULL,                -- schema-normalised ScrapedOfferData (no matching/derived fields)
  data_hash TEXT NOT NULL,                -- sha256(stable JSON of data_json); drives "changed" in the diff
  content_hash TEXT NOT NULL,             -- sha256(translatableContent(offer)) = feed contentHash
  input_hash TEXT NOT NULL,               -- hash of AI-relevant inputs (merchant, title, benefit,
                                          --   categories, known domains, aiHints, AI input version)
  ai_input_hash TEXT,                     -- input_hash that last produced an AI result (NULL = never)
  scraped_domains_json TEXT NOT NULL DEFAULT '[]',  -- DomainCandidate[] from the adapter
  curated_json TEXT,                      -- ScrapedOffer.curated as last observed (replace/add), or NULL
  adapter_state_json TEXT NOT NULL DEFAULT '{}',    -- opaque per-offer adapter state
  quarantined TEXT,                       -- quarantine reason of the latest observation (not published)
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,             -- last successful run that observed it
  missed_runs INTEGER NOT NULL DEFAULT 0, -- consecutive successful non-partial runs without observation
  state TEXT NOT NULL DEFAULT 'active',   -- active | removed
  removed_at TEXT,
  PRIMARY KEY (platform_id, local_id)
);

CREATE TABLE offer_domains (              -- AI-verified domains only (scraped/curated live on offers)
  platform_id TEXT NOT NULL, local_id TEXT NOT NULL,
  basis TEXT NOT NULL,                    -- ai_verified
  hostname TEXT NOT NULL,
  include_subdomains INTEGER NOT NULL,
  relationship TEXT NOT NULL,             -- merchant | direct_platform_benefit
  evidence_url TEXT,
  checked_at TEXT NOT NULL,
  PRIMARY KEY (platform_id, local_id, basis, hostname),
  FOREIGN KEY (platform_id, local_id) REFERENCES offers(platform_id, local_id) ON DELETE CASCADE
);

CREATE TABLE snapshots (
  id TEXT PRIMARY KEY,                    -- snapshotId published in the feed
  platform_id TEXT NOT NULL REFERENCES platforms(id),
  run_id INTEGER REFERENCES runs(id) ON DELETE SET NULL,  -- NULL for generated empty feeds
  generated_at TEXT NOT NULL,
  sha256 TEXT NOT NULL, bytes INTEGER NOT NULL, offer_count INTEGER NOT NULL,
  health_status TEXT NOT NULL,            -- feed health.status (healthy | degraded | empty)
  source_checked_at TEXT,
  feed_json TEXT NOT NULL,                -- exact published bytes
  published_at TEXT                       -- NULL until every upload succeeded
);
CREATE INDEX snapshots_platform_generated ON snapshots(platform_id, generated_at DESC);

CREATE TABLE snapshot_overlays (          -- translation overlays published with a snapshot
  snapshot_id TEXT NOT NULL REFERENCES snapshots(id) ON DELETE CASCADE,
  language TEXT NOT NULL,                 -- fr | en | de
  sha256 TEXT NOT NULL, bytes INTEGER NOT NULL,
  body TEXT NOT NULL,                     -- exact published bytes
  PRIMARY KEY (snapshot_id, language)
);

CREATE TABLE http_cache (                 -- conditional-request cache; bodies are read from raw_path
  url TEXT PRIMARY KEY,
  platform_id TEXT NOT NULL,
  etag TEXT, last_modified TEXT,
  status INTEGER, bytes INTEGER, sha256 TEXT,
  fetched_at TEXT NOT NULL,
  raw_path TEXT                           -- $DATA_DIR/raw/... (may be pruned → full refetch)
);

CREATE TABLE source_schedule (
  platform_id TEXT NOT NULL, source_key TEXT NOT NULL,  -- e.g. cera/webshop, cera/CeraSelect
  last_success_at TEXT,                   -- set when a successful run reported the source "ok"
  next_due_at TEXT,                       -- reserved (adapters compute due-ness in sources())
  last_attempt_at TEXT, last_status TEXT, -- coverage status, or failed/refused for the whole run
  PRIMARY KEY (platform_id, source_key)
);

CREATE TABLE ai_suggestions (
  input_hash TEXT NOT NULL,               -- enrichInputHash() of backend/src/ai/enrich.ts
  prompt_version INTEGER NOT NULL,
  model TEXT NOT NULL,
  suggested_json TEXT NOT NULL,           -- raw structured output
  verified_json TEXT NOT NULL,            -- verification results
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

CREATE TABLE kv (                         -- small runtime state, JSON values
  key TEXT PRIMARY KEY,                   -- e.g. "index:lastGeneratedAt" (index rollback floor)
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
```

Manual/reviewed matching rules are not stored separately: the adapter supplies them per observation
(`ScrapedOffer.curated`, from Git) and they are kept in `offers.curated_json`.

## Lifecycle rules

- An offer observed (valid, not quarantined) in a successful run: `last_seen_at = run time`,
  `missed_runs = 0`, `state = active`, `removed_at = NULL` (a removed offer revives with its original
  `first_seen_at`).
- Successful, non-partial run without observing it: `missed_runs += 1`; at `missed_runs >= 2` →
  `state = removed`, `removed_at = run time` (excluded from feeds; row kept for history). A run is
  treated as partial for this purpose when `result.partial` is set **or** any coverage entry is `failed`.
- A quarantined observation of an existing offer sets `quarantined = reason` and counts as seen; the
  offer is not published until a later valid observation clears it. New quarantined offers are not stored.
- Failed/refused/skipped runs never change `offers`, `offer_domains`, `snapshots` or
  `last_good_snapshot_id`. They only finish their `runs` row and record `last_attempt_at/last_status`
  for the due sources (skipped: nothing).
- Guards (see `docs/scraping.md`) run **before** the lifecycle update; a refused run changes nothing.
- The offer rows, `source_schedule` successes and the run's `success` status are committed in the same
  transaction that moves `last_good_snapshot_id`, i.e. only after every upload succeeded. A failing
  upload leaves the run `failed` and the next run recomputes from the previous state.

## Retention (`node backend/src/cli.ts prune`)

- `snapshots`: newest 5 per platform (by `generated_at`) + the current last-good; overlays cascade.
- `runs`: finished runs older than 365 days, except a platform's `last_run_id`.
- `leases`: expired rows are deleted.
- Raw responses on disk: last 5 runs per platform (also pruned after every non-replay run); copies in R2
  `raw/` prefix with an R2 lifecycle rule (90 days).
- Caches (`ai_suggestions`, `translations`, `domain_checks`, `http_cache`): kept; `domain_checks`
  re-validated after 30 days by the AI module.
