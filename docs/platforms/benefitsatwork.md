# Platform: Benefits@Work

|                  |                                                                                                                                  |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| id               | `benefitsatwork`                                                                                                                 |
| kind             | employer benefits portal (Belgium)                                                                                               |
| adapter (client) | `tenant-path@1`: link = `https://<tenant>.benefitsatwork.be<path>`                                                               |
| user setting     | company subdomain `tenant` (`^[a-z0-9][a-z0-9-]{0,62}$`), stored locally only                                                    |
| catalogue        | one catalogue for all companies (user-confirmed); tenant only affects the link host                                              |
| access           | login required; scraped with the owner's account (`BENEFITSATWORK_*` env)                                                        |
| schedule         | weekly, Sunday 04:00 Europe/Brussels                                                                                             |
| expected size    | 944 offers with ≥ 1 domain in the legacy feed on 2026-12-30 (earlier ~977); total offers incl. those without a domain are higher |
| source language  | nl: the portal UI language is an account setting, switched per run with `GET /?lang=nl` (see Session)                            |
| live size        | 2026-12-30: 11 categories, 837 cards, **789 unique offers** (46 in several categories)                                           |

The published feed is public and contains no account data. The owner accepts this.

## Origins

`BENEFITSATWORK_HOST` (`https://<tenant>.benefitsatwork.be`) is a secret, so the static
`adapter.origins` only holds `https://cdn.mitarbeiterangebote.de` (logo CDN). The adapter additionally
exports `resolveOrigins(secrets)`, which validates the host against
`^https://[a-z0-9][a-z0-9-]*\.benefitsatwork\.be$` (else `AdapterError('config')`) and returns
`[host, cdn]`; the runner must build the transport allowlist from it. The tenant subdomain never
appears in Git, fixtures or logs.

## Session

1. `POST {HOST}/login`, `application/x-www-form-urlencoded`:
   `loginData[email]`, `loginData[password]`, `cbg3-submit=Inloggen`.
   Headers: `Accept: text/html…`, `Accept-Language: nl,en;q=0.9`, `Origin: {HOST}`,
   `Referer: {HOST}/login`, `retry: false`. Redirects **not** followed. The default identifiable
   User-Agent works (checked 2026-12-30); no browser UA is needed.
2. Success = `302` with `Location: /` or `/?…` **and** a `Set-Cookie: CBG3FE=<value>` (empty body).
   A failed login returns `200` with the login form and
   `<div class="… error"><small class="cbg3-form--error">Gelieve jouw invoer na te kijken.</small>` (it
   still sets an anonymous `CBG3FE`, so status + location decide). The run reason carries only that text.
   **Never retry a failed login in the same run** (account lockout risk).
3. All further requests send `Cookie: CBG3FE=<value>` and do not follow redirects.
   - **Quirk:** logged-in overview and detail pages are served as `302 Location: /` **with the full
     requested page as body**. A 3xx counts as success only when the location is `/` and the body has
     `id="main-content"`; an empty 3xx is "redirected" (detail: keep previous data).
   - Session lost (→ **fail the run**, never "no offers"): `302` to `/login`; a body with
     `id="cbg-login--form"` or `cbg3IsUser = false`; or `403` "Request forbidden by administrative
     rules." (the answer to an unknown/expired cookie). Without a cookie: `302 → /login`, empty body.
   - Challenges (`cf-mitigated`, "Just a moment") → `AdapterError('blocked')`, no bypass.
4. The cookie is held in memory only; never logged, archived or stored.
5. Language: the UI language is stored on the account, not taken from `Accept-Language`
   (`window.cbg3PlatformLanguage`, `<html lang>`). Any page with `?lang=xx` switches it for the session
   and the account. The run reads `GET /`, and when it isn't `nl` fetches `GET /?lang=nl` (also the
   navigation page) and restores the original language with `GET /?lang=<original>` at the end.
   Card alt prefixes depend on it: "Naar het voordeel " (nl) / "To the offer " (en); both are stripped.

### Raw archive: `archive: false` on every request

Every logged-in page embeds the account holder's data: full name in
`#cbg3-meta-navigation` / `[data-flyout-id="cbg3-flyout--user"] span`, and first/last name, e-mail
and a user hash in the analytics data layer script; `<title>` and the home `h1` carry the employer
(tenant) name. The login POST carries the credentials. So the adapter sets `archive: false` on all
B@W requests; B@W runs therefore can't be replayed (`--replay`). Test fixtures are trimmed to
`<main>`, scripts removed, tenant/name redacted, `vouchers-at-work.com?p=` tokens replaced.

## Discovery: category overviews

`GET {HOST}/overview/<catId>`. Categories are discovered from the main navigation
`nav#cbg3-navigation-globalnav a[href="/overview/<id>"][data-flyout-id]` (label = its `<span>`; the
flyout "alle aanbiedingen …" links have no `data-flyout-id`). Fallback list (also the source of the Dutch
labels used as feed `categories`):

| id   | label (nl)  | cards 2026-12-30 |
| ---- | ----------- | ---------------- |
| 23   | Reizen      | 161              |
| 35   | Mode        | 52               |
| 36   | Ontspanning | 68               |
| 1740 | Sport       | 24               |
| 2814 | Vouchers    | 55               |
| 42   | Tickets     | 134              |
| 37   | Wonen       | 52               |
| 4428 | Food        | 29               |
| 38   | Elektro     | 57               |
| 2795 | Mobiliteit  | 23               |
| 41   | Regionaal   | 182              |

Navigation unparsable → fallback list, source `degraded`. Ids added/missing vs the list are logged as a
warning and counted (`nav_categories_added` / `nav_categories_missing`). Each overview contains all
offers of the category on one page (sub-category accordions `div.cbg3-accordion[id=<subCatId>]
h2 "Sub <span>(n)</span>"`, `input#cbg3-category-id[value]`); there is no pagination.

## Card parsing (port of the legacy regex parser to `parse5`)

Restrict to the subtree after `id="main-content"`. Three passes, dedupe by offer id (first wins):

1. Elements whose class list contains `cbg3-list-item` and that have `data-id=<offerId>` (match the class
   **token**: Regional cards are `cbg3-list-item hidden-list`). Within the card: link
   `a[href="/offer/<offerId>/cat/<subCatId>"]` (the cat id is the **sub-category**, e.g. 4438 under Food);
   name from `img[alt]` minus the "Naar het voordeel "/"To the offer " prefix, else the own text of
   `h3.notMobile` (`Name<span> - </span>`); logo from `img[data-original|src]` on
   `https://cdn.mitarbeiterangebote.de/…` (https only); `.cbg3-list-item--discount` (e.g.
   "10% korting") and `p.cbg3-list-item--copy` (teaser) as fallbacks for benefit/summary.
2. Banners: `[data-wt-teaser-tracking]` JSON, `ck["521"]` = `"<Name> -AN<offerId>[ -NAME…]"`; link as
   above. Banners before `<main>` (sidebar skyscrapers) are ignored; the ones inside main were all also
   cards on 2026-12-30.
3. Any remaining `a[href="/offer/<id>/cat/<catId>"]` in main: name from `title`/`aria-label` or the
   nearest container that doesn't link to another offer.

Across categories the first occurrence wins (card fields), categories accumulate (navigation order).
Output per offer: `localId=<offerId>`, `link.path=/offer/<offerId>/cat/<subCatId>`, merchant name,
categories, logo URL. No name or "Unknown" → `quarantined` (not published, reported, no detail fetch).
Run stats: `category:<label>`, `cards_pass1..3`, `offers`.

Guards specific to B@W: every category must produce ≥ 1 card (else fail); total unique offers must not
drop > 25 % vs last good.

## Detail pages (domains)

`GET {HOST}/offer/<offerId>/cat/<catId>` with the session cookie.

- The detail page must carry the requested id (`input[name="offerData[offerId]"]`, else the bookmark
  button `data-id`); otherwise it counts as a failed fetch.
- Extract outbound merchant URLs from `[data-href^="http"]` within `main` (the "to the shop" CTAs,
  `.cbg3-salesoption--item button.referrerShopButton`, entity-encoded) and, **only when no CTA survives
  filtering**, absolute `a[href^="http"]` links within `main` (in-store offers such as Sleep Design have
  no CTA; gift cards point the CTA at the excluded `vouchers-at-work.com` and link the brand site in the
  text). Footer/app-store links are outside `main`.
- Normalise to hostname, strip `www.`, drop excluded hosts:
  `benefitsatwork.be, play.google.com, itunes.apple.com, apps.apple.com, cdn.mitarbeiterangebote.de,
  text.mitarbeiterangebote.de, vouchers-at-work.com, wt-safetag.com, wbtrk.net, newrelic.com,
  nr-data.net, jsctool.com, here.com, facebook.com, twitter.com, instagram.com, linkedin.com,
  youtube.com, tiktok.com` (+ subdomains) and hosts starting with `support. help. status. cdn. static.
  api. img. images.`. Also drop shared intermediaries from `packages/matching`.
- Result → `basis: "scraped"` domains. Affiliate/tracking hosts (e.g. `go.nordvpn.net`,
  `simplebooking.it`, `wbiprod.storedvalue.com`) should be recognised and resolved by the AI step.
- Evidence URLs are stored without query string (CTA queries can carry per-user tokens).
- `benefit` = `.cbg3-discount-and-location .cbg3-discount-and-location--uppercase` (e.g. "15% korting",
  "< 40% korting"; hidden distance spans skipped), fallback the left sidebar `h2`, then the card discount.
  `summary` = text of the `p`/`li` leaves in `.cbg3-offer--standard .cbg3-offer-content--item` (not the
  left sidebar), ≤ 1 000 chars, fallback the card teaser. `h1` = name, `.cbg3-text-claim h3` = claim.
  `title` = `"<name>: <benefit>"`.
- `type`: `ticket` for offers in Tickets (42); `voucher` when name/claim/sale options mention
  e-voucher, cadeaubon, cadeaukaart or gift card, or the CTA goes to `vouchers-at-work.com`; else
  `discount`. Live 2026-12-30: 611 discount, 134 ticket, 44 voucher (before detail wording).
- **Incremental** (`adapterState = { fingerprint, detailFetchedAt, detailVersion, detailError, voucher,
  aiHints }`): fetch details only for new offers, offers whose card fingerprint (name+path+logo)
  changed, whose last fetch failed, whose `detailVersion` is older than the parser's, or whose last
  detail fetch is > 28 days old. Others reuse stored domains, benefit and summary. Order under budget
  pressure: new, changed, retry, oldest stale; the rest is deferred (`details_deferred`) to the next run.
- A failed (network/timeout/size), non-200, empty-redirect or wrong-offer detail fetch keeps the
  previous domains/benefit/summary and sets `carriedOver` (the legacy scraper wrote `[]`). The stored
  fingerprint and `detailFetchedAt` are kept so it is fetched again next run. > max(5, 5 %) failures →
  source `degraded`. Session loss or a challenge during details fails the run.
- Budgets: ≤ 1 500 requests (a first run needs ~805: login, 2 home, 11 overviews, ~789 details,
  language restore), 600 MiB, 50 min, concurrency 2, ≥ 500 ms spacing, timeout 30 s.

## Curated overrides

`platforms/benefitsatwork/overrides.json`:

```jsonc
{
  "checkedAt": "2026-12-03",
  "offers": [
    {
      "offerId": 28055,
      "name": "Garmin",
      "domains": ["garmin-partner.com", "garmin.com"],
      "evidence": ["https://www.garmin.com/fr-BE/"]
    }
  ]
}
```

- A present entry **replaces** all other domains (`curated: { mode: 'replace', basis: 'manual' }`) and
  sets `skipAi`; `domains: []` suppresses matching for that offer. Domains must already be normalised
  hostnames (a malformed file fails the run).
- `name` must still match the scraped name (case-insensitive) — mismatch = warning in the run report
  (offer id reused for another merchant); stats `overrides_applied`, `override_name_mismatch`,
  `overrides_unseen` (entries whose offer is no longer listed: 9 of 51 on 2026-12-30).
- Sources at migration: the 51 researched overrides from the legacy repository
  (`n8n/data/domain-overrides.json`, see the maintainer porting notes) **plus** a one-time read-only
  export of `domains_manual` from n8n Data Table `AszlR72OLpvemUAf` (2026-12-30: 51 non-empty rows, all
  identical to the 51 file entries → 0 added).

## Legacy feed (for fixtures/diffs only)

`GET https://n8n.qinclaes.dev/webhook/benefits-partners` →
`{ version:1, fetchedAt, partnerCount, partners:[{ id, name, offerPath, primaryCategory, logoUrl, domains[] }] }`
(only active rows with ≥ 1 domain; manual overrides already merged). Switched off at cutover.

## Mapping to feed v2

| v2                                     | from                                                                  |
| -------------------------------------- | --------------------------------------------------------------------- |
| `id`                                   | `benefitsatwork:<offerId>`                                            |
| `merchant.name` / `title`              | card name / `"<name>: <benefit>"`                                     |
| `merchant.logoUrl`                     | card logo (https, `cdn.mitarbeiterangebote.de`)                       |
| `benefit`, `summary`                   | detail page (see Detail pages), card discount/teaser as fallback      |
| `categories`                           | Dutch category label(s); an offer seen in several categories gets all |
| `link`                                 | `{ kind: "tenant-path", path: "/offer/<offerId>/cat/<catId>" }`       |
| `matching`                             | merge order in `docs/architecture.md`                                 |
| `availability`/`ordering`/`redemption` | absent (listed-only platform)                                         |
