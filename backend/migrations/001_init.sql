-- Initial schema. See docs/database.md. `schema_migrations` is created by the migration runner itself.
-- Pointers from platforms to runs/snapshots are deliberately NOT foreign keys (avoids FK cycles and lets
-- retention prune runs/snapshots without touching the pointer rows).

CREATE TABLE platforms (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'active',
  last_run_id INTEGER,
  last_good_snapshot_id TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE leases (
  key TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  acquired_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE runs (
  id INTEGER PRIMARY KEY,
  platform_id TEXT NOT NULL REFERENCES platforms(id),
  uuid TEXT NOT NULL UNIQUE,
  trigger TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  status TEXT NOT NULL,
  reason TEXT,
  requests INTEGER NOT NULL DEFAULT 0,
  bytes INTEGER NOT NULL DEFAULT 0,
  offers_total INTEGER,
  offers_added INTEGER,
  offers_removed INTEGER,
  offers_changed INTEGER,
  adapter_version TEXT NOT NULL,
  snapshot_id TEXT,
  stats_json TEXT
);
CREATE INDEX runs_platform_started ON runs(platform_id, started_at DESC);

CREATE TABLE offers (
  platform_id TEXT NOT NULL REFERENCES platforms(id),
  local_id TEXT NOT NULL,
  id TEXT NOT NULL UNIQUE,
  data_json TEXT NOT NULL,
  data_hash TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  input_hash TEXT NOT NULL,
  ai_input_hash TEXT,
  scraped_domains_json TEXT NOT NULL DEFAULT '[]',
  curated_json TEXT,
  adapter_state_json TEXT NOT NULL DEFAULT '{}',
  quarantined TEXT,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  missed_runs INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL DEFAULT 'active',
  removed_at TEXT,
  PRIMARY KEY (platform_id, local_id)
);

CREATE TABLE offer_domains (
  platform_id TEXT NOT NULL,
  local_id TEXT NOT NULL,
  basis TEXT NOT NULL,
  hostname TEXT NOT NULL,
  include_subdomains INTEGER NOT NULL,
  relationship TEXT NOT NULL,
  evidence_url TEXT,
  checked_at TEXT NOT NULL,
  PRIMARY KEY (platform_id, local_id, basis, hostname),
  FOREIGN KEY (platform_id, local_id) REFERENCES offers(platform_id, local_id) ON DELETE CASCADE
);

CREATE TABLE snapshots (
  id TEXT PRIMARY KEY,
  platform_id TEXT NOT NULL REFERENCES platforms(id),
  run_id INTEGER REFERENCES runs(id) ON DELETE SET NULL,
  generated_at TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  offer_count INTEGER NOT NULL,
  health_status TEXT NOT NULL,
  source_checked_at TEXT,
  feed_json TEXT NOT NULL,
  published_at TEXT
);
CREATE INDEX snapshots_platform_generated ON snapshots(platform_id, generated_at DESC);

CREATE TABLE snapshot_overlays (
  snapshot_id TEXT NOT NULL REFERENCES snapshots(id) ON DELETE CASCADE,
  language TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  body TEXT NOT NULL,
  PRIMARY KEY (snapshot_id, language)
);

CREATE TABLE http_cache (
  url TEXT PRIMARY KEY,
  platform_id TEXT NOT NULL,
  etag TEXT,
  last_modified TEXT,
  status INTEGER,
  bytes INTEGER,
  sha256 TEXT,
  fetched_at TEXT NOT NULL,
  raw_path TEXT
);

CREATE TABLE source_schedule (
  platform_id TEXT NOT NULL,
  source_key TEXT NOT NULL,
  last_success_at TEXT,
  next_due_at TEXT,
  last_attempt_at TEXT,
  last_status TEXT,
  PRIMARY KEY (platform_id, source_key)
);

CREATE TABLE ai_suggestions (
  input_hash TEXT NOT NULL,
  prompt_version INTEGER NOT NULL,
  model TEXT NOT NULL,
  suggested_json TEXT NOT NULL,
  verified_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (input_hash, prompt_version)
);

CREATE TABLE domain_checks (
  hostname TEXT NOT NULL,
  brand_key TEXT NOT NULL,
  result_json TEXT NOT NULL,
  checked_at TEXT NOT NULL,
  PRIMARY KEY (hostname, brand_key)
);

CREATE TABLE translations (
  content_hash TEXT NOT NULL,
  language TEXT NOT NULL,
  model TEXT NOT NULL,
  prompt_version INTEGER NOT NULL,
  text_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (content_hash, language, prompt_version)
);

CREATE TABLE kv (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
