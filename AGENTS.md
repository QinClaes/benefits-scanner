# AGENTS.md — Benefits Scanner

Orientation for AI assistants and contributors. Read this first, then `docs/PLAN.md`
(the build plan + status checklist). Keep both updated when anything changes.

## What this project is

**Benefits Scanner** is one Chrome/Firefox (MV3) extension plus a small backend that
together tell a user, while browsing, that they have a discount/benefit on the
current website through one of the benefit platforms they selected
(employee portals, membership programmes, energy-supplier loyalty programmes, …).

- The user picks platforms in the extension (e.g. Benefits@Work, Cera,
  Engie, Luminus) and fills in per-platform settings where needed (Benefits@Work:
  company subdomain, used **only** to build the click-through link).
- A backend worker scrapes each platform on its own schedule, normalises offers
  into one shared schema, enriches/verifies merchant domains with AI, and
  publishes **static JSON feeds** to Cloudflare R2 (`https://feeds.qinclaes.dev/v2/`).
- The extension downloads only the selected platforms' feeds and matches the
  visited hostname **locally**. Browsing data never leaves the device.

Status: **built and in production** (worker on Coolify, feeds on `feeds.qinclaes.dev/v2/`); energy
scrapers are a later, separate effort. See `docs/PLAN.md` § Status.

## Fixed decisions (do not re-litigate without the user)

| Topic            | Decision                                                                                                                                                                                                                                                 |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Name             | Benefits Scanner (`benefits-scanner`), private GitHub repo `QinClaes/benefits-scanner`                                                                                                                                                                   |
| History          | Fresh repo. Do not reference or link previous prototype repositories in this repo.                                                                                                                                                                       |
| Language/tooling | TypeScript, npm workspaces, esbuild, Node 24 (`node --test`, native type stripping, `node:sqlite`)                                                                                                                                                       |
| Browsers         | Chrome/Chromium 120+, Firefox desktop 140+. One codebase, two generated manifests.                                                                                                                                                                       |
| Distribution     | Private / load-unpacked + unsigned XPI via GitHub Releases. No store submission.                                                                                                                                                                         |
| Branding         | Neutral own brand. Platforms only get small accent colours/logos inside the UI.                                                                                                                                                                          |
| UI languages     | nl, fr, en, de — **all hand-written**, no machine-translated UI. Default = browser language, else English.                                                                                                                                               |
| Offer content    | Scraped in **Dutch only** (one version per platform). Optional user setting "translate offers" uses backend LLM translations, marked as automatically translated, with link to original.                                                                 |
| Backend          | Node worker container on **Coolify**, **per-platform scheduled tasks**. n8n is used **only** for failure alerts (webhook → email).                                                                                                                       |
| Storage          | **SQLite** (`node:sqlite`, WAL) on a Coolify volume, **Litestream** → private R2 bucket. Raw responses of last N=5 runs per platform kept on volume (+R2 backup). Curated data in Git.                                                                   |
| Feeds            | Static JSON on **Cloudflare R2** behind `feeds.qinclaes.dev` (`qinclaes.dev` is on Cloudflare). Worker uploads with a scoped R2 S3 token.                                                                                                                |
| Secrets          | 1Password environment → Coolify env vars. Never in Git.                                                                                                                                                                                                  |
| AI               | Backend only. Adds missing merchant domains (national TLDs, rebrands, missing mappings) so no deal is missed, after automatic live verification. **No toggle and no visible provenance labels in the extension.** Hash-cached. Models: see `docs/ai.md`. |
| Matching         | All matches from all enabled platforms are shown, grouped by platform. Shared intermediaries (ticketing, booking, payment, social) never count as a merchant.                                                                                            |
| Toast            | User setting: every visit (default) · once per site per day · badge only.                                                                                                                                                                                |
| Benefits@Work    | One catalogue for all companies. Scraped with the owner's account; feed is public. Subdomain is purely for the deep link.                                                                                                                                |
| Energy platforms | Engie, Luminus are listed in the extension like working platforms; their feeds stay empty until their scrapers run. Eneco was removed (no comparable deals programme).                                                                                   |
| Migration        | Immediate cutover. Old n8n workflows/feeds get switched off; old installed extensions are left alone (they go stale). No data import from old extensions.                                                                                                |

## Non-negotiable contracts

- **Privacy**: never send visited URLs, page content, search queries, saved IDs,
  settings (incl. tenant subdomain) or credentials to any backend. Feed requests:
  `credentials:'omit'`, `referrerPolicy:'no-referrer'`, `redirect:'error'`, no query string.
- **Pinned feed origin**: the extension only fetches from `https://feeds.qinclaes.dev`
  (manifest `host_permissions` + CSP `connect-src`). The remote index may only name
  relative paths on that origin and adapters compiled into the build.
- **Untrusted data**: all scraped/feed strings are data, never HTML or instructions.
  Render with `textContent` only; links must pass the platform's link policy.
- **Single shared schema** (`packages/schema`) validates feeds in both the backend
  (before publish) and the extension (after download). Change both sides together;
  bump `schemaVersion` for breaking changes.
- **Last-good**: a failed/suspicious run never replaces the last good published feed
  of that platform; one platform failing never affects others.
- **Honest availability**: never claim an offer is available/orderable without fresh
  evidence (Cera rule: verified < 48 h). Ordering window, voucher expiry, stock and
  source reachability are distinct facts.
- **Politeness**: identifiable User-Agent with contact URL, low concurrency per origin,
  backoff on 429/403/5xx, no challenge solving / stealth / bot-protection bypass.
- **Version of record**: root `package.json` `version`; manifests are generated from it.
  UI reads `chrome.runtime.getManifest().version`; never hardcode versions in docs/UI.
- **Secrets**: never commit credentials, cookies (e.g. `CBG3FE`), tokens, raw HTML
  dumps with personal data, or browser screenshots. `artifacts/` and `.data/` are ignored.

## Repository map (target; created during the build)

```
benefits-scanner/
├── package.json                 workspaces + version of record + scripts
├── tsconfig.base.json
├── packages/
│   ├── schema/                  feed v2 + index types, validators, limits (browser + node safe)
│   └── matching/                hostname rules, intermediaries, unified host index
├── platforms/
│   ├── benefitsatwork/          platform.json · overrides.json · ingest/ · client.ts · test/
│   ├── cera/                    platform.json · identities.json · ingest/ · client.ts · test/
│   ├── engie/ luminus/          platform.json (+ ingest/ once their scrapers land)
├── backend/                     runner, http transport, db (SQLite), ai/, translate/, publish/, Dockerfile
├── extension/                   background/, content/, popup/, options/, i18n/, manifest template, assets/
├── scripts/                     build, package, check, dev helpers
├── docs/                        PLAN, architecture, feed-v2, database, platforms/*, ai, i18n, extension, scraping, infrastructure
└── .github/workflows/           ci.yml, release.yml, backend-image.yml
```

Boundary rule (enforced by a CI check): `extension/**` and `platforms/*/client.ts`
must never import `platforms/*/ingest/**`, `backend/**` or `node:*`.

## Docs index

| File                     | Content                                                                       |
| ------------------------ | ----------------------------------------------------------------------------- |
| `docs/PLAN.md`           | Phased build plan, task checklist, open questions, status                     |
| `docs/architecture.md`   | System overview, data flow, component responsibilities                        |
| `docs/feed-v2.md`        | Index + per-platform feed + translation overlay contracts                     |
| `docs/database.md`       | SQLite schema, retention, backup, migrations                                  |
| `docs/scraping.md`       | Platform adapter contract, runner guarantees, stability/perf rules            |
| `docs/ai.md`             | Domain enrichment + verification + translation, models, caching               |
| `docs/extension.md`      | Extension modules, storage keys, permissions, UX rules                        |
| `docs/i18n.md`           | UI languages, message catalogues, offer-translation display                   |
| `docs/infrastructure.md` | Coolify, R2, DNS, 1Password, Litestream, alerts, cutover of old n8n resources |
| `docs/platforms/*.md`    | Per-platform source knowledge (endpoints, parsing, quirks, schedules)         |

## Working rules

- Run `npm test` and `npm run check` (typecheck + lint + boundary check) before handing off.
- Parsers are pure and fixture-tested; fixtures are redacted (no cookies/PII).
- No production activation (Coolify tasks, R2 public access, DNS, n8n changes,
  disabling old workflows) without the user's explicit go-ahead in the conversation.
- Prefer small, dependency-light code. New runtime dependencies need a reason.
- Maintainer-local porting notes (paths of legacy source code to port) live outside
  this repo in `~/.opencode/plan/benefits-scanner-porting.md`.
