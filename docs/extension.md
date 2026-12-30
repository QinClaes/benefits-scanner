# Extension design

MV3, Chrome/Chromium 120+ and Firefox desktop 140+. TypeScript compiled by esbuild into
`dist/chrome` and `dist/firefox`. No remote code, no `eval`, no `innerHTML` with data.

## Modules

```
extension/src/
├── background/
│   ├── index.ts            service worker (Chrome) / background script (Firefox) entry
│   ├── registry.ts         bundled platform descriptors + remote index merge
│   ├── sync.ts             per-platform feed sync (+ overlays)
│   ├── store.ts            typed storage access + migrations
│   ├── host-index.ts       builds unified HostIndex from enabled platforms (packages/matching)
│   ├── tabs.ts             tab evaluation, badge, toast injection, per-tab dismissals
│   ├── router.ts           runtime message router with strict allowlist + sender checks
│   └── alarms.ts           24 h index/feed sync, cleanup
├── content/toast.ts        injected on demand via scripting.executeScript (no static content script)
├── popup/                  current site, search, saved, status
├── options/                onboarding + settings
├── i18n/                   catalogues + runtime (docs/i18n.md)
├── platforms/              client adapters: tenant-path@1, absolute-link@1 (link building + policy)
└── ui/                     shared components, tokens, icons
```

## Sync

- Index: `GET https://feeds.qinclaes.dev/v2/index.json` daily (alarm) and on startup if older than 24 h.
- Per enabled platform: compare index `sha256` with cached; if different → fetch feed, verify bytes ≤ cap,
  verify sha256 equals the index value, validate with `packages/schema`, rollback guard
  (`generatedAt` never older than cached), then replace that platform's cache atomically.
- Overlays: only when "translate offers" is on and UI language ≠ `nl`; same verification.
- Fetch options: `credentials:'omit'`, `referrerPolicy:'no-referrer'`, `redirect:'error'`, `cache:'no-cache'`
  with `If-None-Match`, 20 s timeout. Failures keep the last good cache and set per-platform status.
- Single writer: Web Locks `benefits-scanner-sync-<platformId>`. Concurrent sync requests coalesce.

## Storage (`chrome.storage.local`, versioned keys)

| Key                              | Content                                                                              |
| -------------------------------- | ------------------------------------------------------------------------------------ |
| `settings.v1`                    | `{ enabledPlatforms: string[], platformSettings: { [id]: {...} }, uiLanguage: 'auto' | 'nl' | 'fr' | 'en' | 'de', toastMode: 'every_visit' | 'daily' | 'badge_only', translateOffers: boolean, onboardingDone: boolean }` |
| `index.v1`                       | last validated index + ETag + receivedAt                                             |
| `feed.v1.<platformId>`           | validated feed + ETag + sha256 + receivedAt                                          |
| `overlay.v1.<platformId>.<lang>` | validated overlay                                                                    |
| `saved.v1`                       | `string[]` of offer ids (prefixed with platform id)                                  |
| `syncStatus.v1`                  | per platform: lastAttemptAt, lastSuccessAt, error code                               |
| `toastSeen.v1`                   | `{ [hostname]: dateString }` for "daily" mode; pruned after 7 days                   |

`chrome.storage.session`: per-tab dismissals and last evaluated host. `unlimitedStorage` is requested
because several feeds together may exceed the 10 MiB default.

Disabling a platform deletes its cached feed and overlays. "Reset" in options deletes everything.

## Matching

- `HostIndex` is rebuilt when enabled platforms or feeds change, kept in memory, rebuilt on worker wake.
- Lookup: normalise hostname (lowercase, strip `www.` & trailing dot, IDN → punycode), exact match, then
  walk parent labels for `includeSubdomains` rules. IPs, `localhost`, non-http(s) never match.
- Intermediaries never match unless `relationship: direct_platform_benefit` on that exact host.
- All matching offers of all enabled platforms are returned; UI groups by platform. Ordering within a
  group: positive availability first, then by title.
- Platforms requiring settings (B@W tenant) still match; the link button asks the user to complete
  settings when missing.

## UI

- **Toast**: closed shadow root, fixed position bottom-right, plain text only, platform groups with
  accent colour + name, up to 5 offers per group ("+N more" opens popup), buttons: open offer, save,
  dismiss for this tab. Respects `toastMode`. Honest availability wording (`docs/feed-v2.md` rules).
- **Badge**: count of matches for the active tab; neutral colour.
- **Popup** (340 px wide): current-site matches; search across enabled platforms with platform filter
  chips; saved offers; per-platform sync status + "sync now"; link to options.
- **Options / onboarding** (opens on install): choose platforms (all bundled platforms listed; a platform with
  an empty feed shows "no offers yet"), per-platform settings, language, toast frequency, translate offers, website access.
- Offer links: built only by the platform client adapter. `tenant-path@1`: `https://<tenant>.benefitsatwork.be<path>`
  with tenant `^[a-z0-9][a-z0-9-]{0,62}$`. `absolute-link@1`: URL must be https and within the descriptor's
  `allowedOrigins`. Links open in a new tab with `noopener,noreferrer`.

## Permissions

- `permissions`: `storage`, `unlimitedStorage`, `alarms`, `tabs`, `scripting`.
- `host_permissions`: `https://feeds.qinclaes.dev/*`.
- `optional_host_permissions`: `https://*/*`, `http://*/*` (requested from onboarding with an explanation).
  Without it: badge works via `tabs` URL access only after user grants; otherwise popup shows
  "grant website access" — no toast injection possible.
  Firefox treats host permissions as optional by default anyway; onboarding requests them explicitly.
- CSP: `default-src 'self'; script-src 'self'; object-src 'none'; connect-src https://feeds.qinclaes.dev; img-src 'self' https: data:; base-uri 'none'; frame-ancestors 'none'`.
  (`img-src https:` for platform logo URLs in feeds; reconsider bundling logos instead.)
- Firefox: `browser_specific_settings.gecko.id = benefits-scanner@qinclaes.dev`,
  `strict_min_version: "140.0"`, `data_collection_permissions: { required: ["none"] }`.

## Messages (router allowlist)

`getTabMatches`, `search`, `setSaved`, `getSaved`, `syncNow`, `getStatus`, `getSettings`, `setSettings`,
`dismissToast`, `openOffer`. Each validates its payload shape; sender must be an extension page, except
`dismissToast`/`openOffer`/`setSaved` which may come from the toast and are checked against the tab's
current matches.

## Testing

Unit tests run with `node --test` (TS via type stripping): sync (200/304/size/sha/rollback/failure),
store migrations, HostIndex, link adapters, router validation, i18n completeness (all keys in all 4
catalogues, placeholders consistent), toast rendering via `linkedom`/jsdom, manifest generation parity,
package allowlist. Manual smoke checklist in `docs/release.md` (to be written in Phase 4).
