# Infrastructure and operations

**Every production action below needs the user's explicit go-ahead in the conversation.**

## Overview

| Piece         | Where                                                | Name / value                                                                |
| ------------- | ---------------------------------------------------- | --------------------------------------------------------------------------- |
| Worker image  | GHCR, built by `.github/workflows/backend-image.yml` | `ghcr.io/qinclaes/benefits-scanner-worker:<sha>` (private)                  |
| Worker app    | Coolify, server `contabo-worker` (same host as n8n)  | app `benefits-scanner-worker`, project `Benefits Scanner`, env `production` |
| State volume  | Coolify persistent volume                            | mounted at `/data` (`state.db`, `raw/`)                                     |
| Public feeds  | Cloudflare R2 bucket `benefits-scanner-feeds`        | custom domain `feeds.qinclaes.dev` (zone `qinclaes.dev` is on Cloudflare)   |
| Private state | R2 bucket `benefits-scanner-state`                   | `litestream/` (DB replica), `raw/` (evidence backup, 90-day lifecycle)      |
| Secrets       | 1Password environment `benefits-scanner`             | synced to Coolify env vars                                                  |
| Alerts        | n8n workflow "Benefits Scanner — Alerts"             | Webhook (secret path + header token) → Email                                |

## Environment variables (`.env.example`)

| Var                                                                                        | Purpose                                                                             |
| ------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------- |
| `DATA_DIR`                                                                                 | `/data`                                                                             |
| `BENEFITSATWORK_EMAIL`, `BENEFITSATWORK_PASSWORD`                                          | B@W login (owner's account)                                                         |
| `BENEFITSATWORK_HOST`                                                                      | e.g. `https://<owner-tenant>.benefitsatwork.be` (scrape host only; never published) |
| `LLM_BASE_URL`, `LLM_API_KEY`                                                              | OpenAI-compatible gateway                                                           |
| `AI_SUGGEST_MODELS`, `AI_VERIFY_MODEL`, `AI_TRANSLATE_MODEL`                               | gateway model IDs                                                                   |
| `AI_MAX_CALLS_PER_RUN`                                                                     | default 400                                                                         |
| `R2_ACCOUNT_ID`, `R2_FEEDS_BUCKET`, `R2_FEEDS_ACCESS_KEY_ID`, `R2_FEEDS_SECRET_ACCESS_KEY` | feed upload (Object Read & Write on feeds bucket only)                              |
| `R2_STATE_BUCKET`, `R2_STATE_ACCESS_KEY_ID`, `R2_STATE_SECRET_ACCESS_KEY`                  | Litestream + raw backup (state bucket only)                                         |
| `ALERT_WEBHOOK_URL`, `ALERT_WEBHOOK_TOKEN`                                                 | n8n alert webhook                                                                   |
| `PUBLIC_BASE_URL`                                                                          | `https://feeds.qinclaes.dev`                                                        |
| `UPLOAD`                                                                                   | `r2` \| `none` (local dev writes `dist/feeds/` only)                                |

## Container

- `node:24-slim` + Litestream binary (pinned version + checksum), non-root user, `/data` writable only.
- Entrypoint `backend/docker/entrypoint.sh`:
  1. `litestream restore -if-db-not-exists -if-replica-exists /data/state.db`
  2. `node backend/src/cli.ts migrate`
  3. `litestream replicate -exec "node backend/src/cli.ts $*"` (replicates while the command runs, final sync on exit)
- Long-running vs one-shot: Coolify **scheduled tasks** execute a command inside the running app
  container. Plan A: the app runs `node backend/src/cli.ts serve-idle` (a tiny process that only keeps
  the container alive and runs `litestream replicate` continuously; exposes **no** port); scheduled tasks
  call `node backend/src/cli.ts run --platform=...`. Verify on first deploy (PLAN open question 4).
  Plan B: internal scheduler (`croner`) inside the long-running process, same commands.

## Schedules (Coolify scheduled tasks, cron in UTC)

The Coolify server runs in UTC, so the crons are UTC: 04:00–06:00 Brussels in winter, one hour later in
summer (harmless, nothing depends on the wall-clock time).

| Task           | Cron (UTC)   | Command                                                           | Timeout |
| -------------- | ------------ | ----------------------------------------------------------------- | ------- |
| benefitsatwork | `0 3 * * 0`  | `run --platform=benefitsatwork`                                   | 2 h     |
| cera           | `30 3 * * *` | `run --platform=cera` (adapter decides what is due)               | 1 h     |
| engie          | `0 4 * * *`  | `run --platform=engie`                                            | 1 h     |
| luminus        | `15 4 * * *` | `run --platform=luminus`                                          | 1 h     |
| publish-all    | `30 4 * * *` | `publish --all` (re-validates every feed, refreshes index health) | 15 min  |
| prune          | `0 5 * * *`  | `prune`                                                           | 15 min  |

Commands are run as `node backend/src/cli.ts …` inside the running `serve-idle` container (Plan A), so
Litestream (the container's main process) replicates their writes. A platform's first run (no AI or
translation cache yet) can take well over 15 minutes, hence the 1 h timeouts.

Deploys: **auto-deploy on push is disabled**. A redeploy replaces the container and kills a running
task, so deploy manually (Coolify → Deploy) when no task is running. On container start the entrypoint
runs `migrate --recover`, which clears leases and marks runs left in `running` as `failed: interrupted`.

## Cloudflare

- R2 bucket `benefits-scanner-feeds`: public access **only** via custom domain `feeds.qinclaes.dev`
  (r2.dev URL disabled). CORS: `GET, HEAD` from `*`, no credentials.
- Cache rule for `feeds.qinclaes.dev/v2/*`: respect origin `Cache-Control` (set as object metadata by the
  publisher). Transform rule: `X-Content-Type-Options: nosniff`.
- API tokens: two R2 S3 tokens scoped to one bucket each.
- No Worker in front for now.

## Alerts

Worker POSTs `{ platform, runUuid, status, reason, counts, durationMs, aiAccepted, aiRejected }`
(no secrets, no bodies) on `failed`/`refused`, on a platform turning `stale` (> 2× its interval without
success), and weekly digest. n8n workflow: Webhook (header auth) → format → Send Email to the owner.

## Cutover from the old n8n setup

Legacy n8n workflows (instance `https://n8n.qinclaes.dev`). **Cutover done 2026-12-30**: the five
workflows below were unpublished (not deleted); their webhooks now return 404.

| ID                 | Name                                                           | State                          |
| ------------------ | -------------------------------------------------------------- | ------------------------------ |
| `NFJp7ok1KAJiATza` | Benefits@Work — Scraper (weekly)                               | inactive (since 2026-12-30)    |
| `hZ8RXCqu0NkYblga` | Benefits@Work — AI domain enrichment                           | inactive (since 2026-12-30)    |
| `0s5zRkxl2B0wbtbp` | Benefits@Work — Publish Webhook (`/webhook/benefits-partners`) | inactive (since 2026-12-30)    |
| `AoglmuWKfA0LOhNq` | Cera — Retrieve deals and magazines                            | inactive (since 2026-12-30)    |
| `k2vXTEmh2IqBF7h1` | Cera — Public benefits feed (`/webhook/cera-benefits-v1`)      | inactive (since 2026-12-30)    |
| `5CBHoeibUUNhUAO8` | Cera — Setup isolated storage                                  | inactive, must never run again |

Data Tables: B@W `partners` `AszlR72OLpvemUAf`; Cera `cera_runtime_v1` `x0MASEJ6JQMvC7WT`
(+ historical `XjPWDAt446Kz9VAu`).

Steps (user decision: immediate cutover, old installs go stale):

1. Before Phase 2 import: **read-only** export of `AszlR72OLpvemUAf` (`offer_id`, `name`, `domains_manual`,
   `domains_auto`, `status`) → merge `domains_manual` into `platforms/benefitsatwork/overrides.json`;
   keep `domains_auto` only as a benchmark/diff reference (not committed if it contains nothing curated).
2. New worker live and feeds verified on `feeds.qinclaes.dev/v2/` + new extension working for the user.
3. Deactivate (unpublish) the five active workflows above. Do not delete; archive later on request.
4. Data Tables stay as read-only archive until the user asks to delete them.
5. Remove the old B@W env vars from n8n (`BENEFITS_EMAIL`, `BENEFITS_PASSWORD`, `BENEFITS_PLATFORM_HOST`)
   once the worker has its own copies — only with the user's go-ahead.

## Local development

```sh
nvm use            # Node 24
npm ci
cp .env.example .env    # fill locally; never commit
npm run backend -- run --platform=cera --no-upload    # writes dist/feeds/
npm run build && npm run dev   # extension; load dist/chrome unpacked
```

A dev build can point at `http://localhost:8787` (`npm run feeds:serve`) via a build-time flag
`--feed-origin`; release builds hard-pin `https://feeds.qinclaes.dev` (CI asserts this).
