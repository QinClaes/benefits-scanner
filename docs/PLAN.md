# Build plan — Benefits Scanner

This is the single source of truth for **what to build next**. Tick boxes as work
lands. Details live in the topic docs linked per phase.

## Status

- [x] Discovery & decisions (all decisions recorded in `AGENTS.md` § Fixed decisions)
- [x] Repo created with plan + docs
- [ ] Phase 1 — Scaffold + shared packages
- [ ] Phase 2 — Backend worker (local)
- [ ] Phase 3 — Infrastructure + cutover
- [ ] Phase 4 — Unified extension
- [ ] Phase 5 — Energy platforms (Eneco, Engie, Luminus) as empty platforms → later real scrapers

Current phase: **Phase 1** (not started).

## How to resume (after a context reset)

1. Read `AGENTS.md` (decisions + contracts), then this file, then the topic doc of the current phase.
2. Read the maintainer-local porting notes `~/.opencode/plan/benefits-scanner-porting.md` for where
   legacy code to port lives (kept outside this repo on purpose).
3. Start at the first unticked box of the current phase. Tick boxes and update "Current phase" as you go.
4. Never perform production actions (Coolify, R2, DNS, 1Password, n8n changes) without the user's
   explicit go-ahead in the conversation.

---

## Phase 1 — Scaffold + shared packages

Goal: a typed monorepo with the shared contract that backend and extension both use.

- [ ] Root: `package.json` (workspaces, `"type":"module"`, engines `node >=24`), `tsconfig.base.json`
      (strict, `module: nodenext`, `verbatimModuleSyntax`, `erasableSyntaxOnly` so Node can run TS directly),
      ESLint (flat config) or Biome, Prettier-equivalent, `.editorconfig`, `.nvmrc` (24).
- [ ] Scripts: `test` (`node --test` over `**/*.test.ts`), `check` (tsc `--noEmit` + lint + boundary
      check `scripts/check-boundaries.ts`), `build` (esbuild → `dist/chrome`, `dist/firefox`),
      `package` (zip/xpi, allowlisted files), `dev` (watch build).
- [ ] `packages/schema`: types + validators for **index v2**, **platform feed v2**, **translation overlay v1**
      exactly as specified in `docs/feed-v2.md`. Hand-written validators (no runtime dep), byte/length caps,
      `parseFeed(body)` with size cap, strict ISO timestamps, URL policy helpers (`safeHttpsUrl`, origin checks).
      Dates: Temporal (`temporal-polyfill`) or minimal own helpers for `PlainDate` in `Europe/Brussels`.
- [ ] `packages/matching`: `validHostname`, intermediary list, `HostIndex` (exact map + label-walk suffix
      lookup over all enabled platforms) returning `[{platformId, offerId}]`, tests incl. IDN/punycode,
      ports, IPs, `www.`, trailing dot, `.local`.
- [ ] Platform descriptors `platforms/*/platform.json` for benefitsatwork, cera, eneco, engie, luminus
      (shape in `docs/feed-v2.md` § Platform descriptor) + schema test that all descriptors validate.
- [ ] Fixtures: capture redacted copies of the two current live legacy feeds (see `docs/platforms/*.md`
      for URLs) into `packages/schema/fixtures/legacy/` and write converters legacy → v2 used in tests.
- [ ] CI `ci.yml`: Node 24, `npm ci`, `npm test`, `npm run check`, `npm run build`, upload artifacts.

Exit: `npm test && npm run check` green; schema documented and frozen as v2.0.

## Phase 2 — Backend worker (local)

Goal: `node backend/src/cli.ts run --platform=<id>` scrapes, stores in SQLite, publishes to a local
`dist/feeds/` directory (R2 upload behind a flag). Details: `docs/scraping.md`, `docs/database.md`, `docs/ai.md`.

- [ ] `backend/src/db`: `node:sqlite` wrapper, WAL, `busy_timeout`, numbered SQL migrations
      (`backend/migrations/NNN_*.sql`), schema from `docs/database.md`.
- [ ] `backend/src/http`: transport with origin allowlist per adapter, per-origin concurrency + min interval,
      timeouts, byte caps, retries with jittered backoff (429/5xx/timeouts, honours `Retry-After`),
      conditional requests (ETag / Last-Modified via `http_cache`), raw-response archiving (sha256, gzip)
      into `.data/raw/<platform>/<runId>/`, identifiable UA.
- [ ] `backend/src/runner`: adapter contract (`docs/scraping.md`), lease per platform, run records,
      guards (count-drop, field-coverage, empty category), diff vs last good, offers lifecycle
      (`first_seen_at`, `last_seen_at`, removed after 2 missed successful runs), last-good pointer.
- [ ] `platforms/cera/ingest`: port the existing Cera ingestion (catalogue GraphQL, magazine index +
      CeraSelect/ENJOY editions, sitemap optional/monthly) to TS on the runner; keep normalizer rules
      (conditions, practical wording, redemption, ordering, 48 h verification semantics);
      move reviewed merchant identities to `platforms/cera/identities.json`. Fixtures + replay tests.
- [ ] `platforms/benefitsatwork/ingest`: port login + 11 category overviews + card parsing + detail CTA
      `data-href` extraction to TS with a real HTML parser (`parse5`), category discovery from navigation
      (fallback to known IDs), fail-closed on session loss (302→/login), never overwrite domains on failed
      detail fetch, bounded concurrency (2) with 500 ms spacing, card-fingerprint incremental detail
      fetching. Port the 51 manual overrides into `platforms/benefitsatwork/overrides.json`.
      Export current `domains_manual` values from the live n8n Data Table once (read-only) and merge.
- [ ] `backend/src/ai`: domain suggestion + verification pipeline (`docs/ai.md`), OpenAI-compatible client
      to the existing LLM gateway, structured JSON output, hash cache in `ai_suggestions`, live checks
      (DNS, HTTPS fetch, brand token, parked-domain heuristics, intermediary exclusion).
- [ ] `backend/src/translate`: offer-text translation nl → fr/en/de, cached by text hash in `translations`,
      emits per-platform translation overlays.
- [ ] `backend/src/publish`: build `index.json` + `platforms/<id>.json` + `translations/<id>.<lang>.json`,
      validate with `packages/schema`, write atomically to `dist/feeds/`, optional upload to R2
      (S3 API, `@aws-sdk/client-s3` or minimal SigV4), `Cache-Control`, strong ETag via content hash.
- [ ] `backend/src/alerts`: POST failure/health summary to n8n alert webhook (URL from env).
- [ ] `backend/Dockerfile` (node:24-slim, non-root, read-only rootfs except `/data`), `litestream.yml`,
      entrypoint `litestream replicate -exec "node backend/src/cli.ts run --platform=$PLATFORM"`
      or a restore-then-run wrapper (see `docs/infrastructure.md`).
- [ ] `.env.example` listing every env var (no values).

Exit: both platforms produce valid v2 feeds locally from fixtures **and** from one real live run each;
diff report against the current live legacy feeds reviewed with the user.

## Phase 3 — Infrastructure + cutover

Details: `docs/infrastructure.md`. **Every step needs explicit user go-ahead.**

- [ ] 1Password environment `benefits-scanner` with all secrets.
- [ ] R2 buckets: `benefits-scanner-feeds` (public via custom domain `feeds.qinclaes.dev`) and
      `benefits-scanner-state` (private: Litestream + raw backups). Scoped API tokens.
- [ ] Cloudflare: custom domain, cache rules, CORS (GET only), `X-Content-Type-Options: nosniff`.
- [ ] Coolify: app from this repo's backend image, persistent volume `/data`, env from 1Password,
      scheduled tasks per platform (cron in `docs/infrastructure.md`).
- [ ] n8n: one small alert workflow (Webhook → Email). This is the only n8n workflow we keep.
- [ ] First production runs, verify feeds on `feeds.qinclaes.dev/v2/`.
- [ ] Cutover: deactivate the legacy n8n scraper/enrichment/publish workflows (both old platforms)
      once the user confirms; keep their Data Tables untouched (read-only archive) until the user
      decides to delete them.

## Phase 4 — Unified extension

Details: `docs/extension.md`, `docs/i18n.md`.

- [ ] Manifest template → Chrome + Firefox manifests (version from root `package.json`; Firefox gecko id
      `benefits-scanner@qinclaes.dev`, `strict_min_version: "140.0"`, `data_collection_permissions: none`;
      Chrome `minimum_chrome_version: "120"`; stable Chrome `key` for a fixed extension ID).
- [ ] Background: registry (bundled descriptors + remote index), per-platform sync (Web Locks,
      ETag/sha256 skip, size caps, last-good, rollback guard), unified HostIndex, tab evaluation,
      badge, toast injection, alarms (24 h), message router with strict allowlist.
- [ ] Toast (closed shadow root, text-only, grouped by platform, max 5 per group, dismiss per tab,
      frequency setting).
- [ ] Popup (340 px): current site matches, search across platforms + platform filter, saved offers,
      sync status per platform.
- [ ] Options/onboarding page: platform selection, per-platform settings (B@W subdomain), language,
      toast frequency, "translate offers" toggle, optional host permission request (Firefox + Chrome).
- [ ] i18n catalogues nl/fr/en/de, runtime language switch.
- [ ] Neutral brand: name, icon set (16/32/48/128), colour tokens, `DESIGN.md`.
- [ ] Tests: sync, cache, matcher integration, message router, link policy, toast rendering (jsdom),
      manifest parity, packaging allowlist.
- [ ] `release.yml`: tag `v*.*.*` → build + package → GitHub Release with
      `benefits-scanner-chrome.zip` and `benefits-scanner-firefox.xpi`.

## Phase 5 — More platforms

- [ ] Eneco, Engie, Luminus: descriptor + empty feed published (visible and selectable now).
- [ ] Later (separate effort): research + adapters per energy platform (`docs/platforms/energy.md`).

---

## Open questions / to verify during build

1. Cera storefront headers (`x-api-key`, environment ID) rotate occasionally → implement auto-discovery
   from the public storefront JS with fail-closed fallback (`docs/platforms/cera.md`).
2. Exact LLM model IDs as exposed by the user's OpenAI-compatible gateway (names in `docs/ai.md`
   are the user's model names; confirm the gateway IDs on first run).
3. AI model benchmark: build the golden set (≥ 60 offers from B@W overrides + Cera identities) and pick
   final models per task before enabling AI in production.
4. Litestream + scheduled tasks: confirm Coolify scheduled tasks run inside the app container with the
   volume mounted; otherwise run a long-lived container with an internal scheduler (see infra doc).
5. Cera "verified" availability is currently never reachable from the server (detail pages are
   bot-protected). Keep all Cera offers `unconfirmed` unless a legitimate source proves availability.
