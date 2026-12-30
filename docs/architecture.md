# Architecture

## Overview

```
┌──────────────────────── Coolify (existing server) ────────────────────────┐
│  benefits-scanner-worker image (Node 24)                                   │
│   scheduled task per platform ──► runner ──► adapter(platform)             │
│                                     │  discover → fetch → parse →          │
│                                     │  normalize → validate → guards       │
│                                     ▼                                       │
│                         SQLite /data/state.db (WAL) ◄── Litestream ──► R2 (private: benefits-scanner-state)
│                         /data/raw/<platform>/<run>/  (last 5 runs) ──────► R2 (private, backup)
│                                     │                                       │
│                     AI enrich + verify (LLM gateway), translations          │
│                                     ▼                                       │
│                     publisher: index.json + platforms/*.json + translations │
└─────────────────────────────────────┬──────────────────────────────────────┘
                                      │ S3 PUT (scoped token)
                                      ▼
                 R2 public bucket benefits-scanner-feeds  ──►  https://feeds.qinclaes.dev/v2/...
                                      │  (CDN, ETag, Cache-Control)
                                      ▼
            Extension (Chrome/Firefox): registry → per-platform sync → local HostIndex
                                          → badge / toast / popup  (all on-device)

 Failures/health ──► n8n webhook ──► email (only remaining n8n use)
 Curated data (overrides, identities, platform descriptors) ──► Git (reviewed) ──► baked into worker image
```

## Components

| Component                               | Responsibility                                                                                       | Never does                                                  |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| **Adapter** (`platforms/<id>/ingest`)   | Platform-specific discovery, fetching via injected transport, pure parsing, normalization to `Offer` | Raw `fetch`, DB access, publishing, reading other platforms |
| **Runner** (`backend/src/runner`)       | Lease, budgets, transport, guards, diff, lifecycle, last-good pointer, run records                   | Platform-specific parsing                                   |
| **DB** (`backend/src/db`)               | Durable state + caches (`docs/database.md`)                                                          | Serve the extension                                         |
| **AI** (`backend/src/ai`)               | Suggest + verify merchant domains; cached                                                            | Publish unverified domains; run on unchanged inputs         |
| **Translate** (`backend/src/translate`) | nl → fr/en/de offer texts; cached                                                                    | Translate UI strings                                        |
| **Publisher** (`backend/src/publish`)   | Build + validate + upload static feeds atomically                                                    | Publish a feed that fails schema/guards                     |
| **Feeds** (R2 + Cloudflare)             | Static, cacheable, read-only distribution                                                            | Accept writes from the public                               |
| **Extension** (`extension/`)            | Settings, sync, local matching, UI                                                                   | Send browsing data, choose arbitrary endpoints              |

## Sources of truth

| Data                                                                                            | Source of truth                                             |
| ----------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| Platform descriptors, curated domain overrides, reviewed merchant identities, intermediary list | Git (`platforms/*`, `packages/matching`)                    |
| Scraped observations, offer lifecycle, run history, AI/translation caches, HTTP cache           | SQLite                                                      |
| Raw responses (evidence/replay)                                                                 | `/data/raw` (last 5 runs/platform) + R2 backup              |
| What users receive                                                                              | Published feeds on R2 (derived; reproducible from DB + Git) |

Merge order for an offer's matching rules at publish time:

1. Curated override for the offer (Git) — **replaces** everything else if present (`[]` suppresses).
2. Scraped domains (from the platform's own outbound links, e.g. B@W CTA `data-href`).
3. Reviewed identities (Git, e.g. Cera).
4. AI-suggested domains **that passed verification** (DB cache).
   Then: normalize, dedupe, drop intermediaries, drop invalid hostnames.

## Scheduling

Per-platform Coolify scheduled tasks (cron, Europe/Brussels):

- `benefitsatwork`: weekly, Sunday 04:00.
- `cera`: daily 04:30 due-check; the adapter decides what's due (webshop weekly; CeraSelect on
  31 March + 30 September; ENJOY on 31 May; missed slots stay due until success).
- `engie`: daily 05:00 (one overview request).
- `luminus`: daily 05:15 (robots.txt + one overview request).
- `publish-all`: after any platform run the runner republishes `index.json`; a daily 05:30
  `publish-all` re-validates and republishes everything (cheap, idempotent).

Each run takes a per-platform lease in SQLite, so overlapping triggers are harmless.

## Failure isolation

- Each platform has its own lease, budgets, run history and last-good snapshot.
- A run that fails or trips a guard stores the run as `failed`/`refused` and leaves the published
  feed untouched; `index.json` reflects `health: degraded|stale` for that platform.
- The extension caches each platform's feed separately; a broken feed only affects that platform.

## Why not n8n for scraping (decision record)

Previous prototypes ran scrapers inside n8n Code nodes with Data Tables as storage. That required
sandbox shims (no `URL`, no `structuredClone`), esbuild bundles patched for the sandbox, a hand-made
lease/slot protocol on Data Tables (4 MiB rows), duplicated workflow JSON/TS archives and hardcoded
table/workflow IDs. It doesn't scale to N platforms. A plain Node worker removes all of that and is
testable in CI with the exact production code. n8n remains useful for notifications.
