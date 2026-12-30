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
| source language  | nl (`Accept-Language: nl,en;q=0.9`)                                                                                              |

The published feed is public and contains no account data. The owner accepts this.

## Session

1. `POST {HOST}/login`, `application/x-www-form-urlencoded`:
   `loginData[email]`, `loginData[password]`, `cbg3-submit=Inloggen`.
   Headers: browser-like UA, `Accept: text/html…`, `Accept-Language: nl,en;q=0.9`, `Origin: {HOST}`,
   `Referer: {HOST}/login`. Redirects **not** followed.
2. Success = `302` with `Location: /` or `/?…` **and** a `Set-Cookie: CBG3FE=<value>`.
   Anything else = login failure. Extract the error text from `.cbg3-form--error` for the run reason
   (no body dumps). **Never retry a failed login more than once per run** (account lockout risk).
3. All further requests send `Cookie: CBG3FE=<value>` and do not follow redirects. A `302` to `/login`
   at any point = session lost → **fail the run** (never treat as "no offers").
4. The cookie is held in memory only; never logged, archived or stored.

## Discovery: category overviews

`GET {HOST}/overview/<catId>`. Known category ids (fallback list; prefer discovering them from the
navigation menu links `/overview/<id>` on the home page and alert when the sets differ):

| id   | name (legacy, English) |
| ---- | ---------------------- |
| 23   | Travel                 |
| 36   | Leisure                |
| 35   | Fashion                |
| 1740 | Sports                 |
| 2814 | Vouchers               |
| 42   | Tickets                |
| 37   | Home                   |
| 4428 | Food                   |
| 38   | Electronics            |
| 2795 | Mobility               |
| 41   | Regional               |

Use the Dutch category labels from the navigation as feed `categories`.

## Card parsing (port of the legacy regex parser to `parse5`)

Restrict to the subtree after `id="main-content"`. Three passes, dedupe by offer id (first wins):

1. `.cbg3-list-item[data-id=<offerId>]`: within the card, link `href="/offer/<offerId>/cat/<catId>"`;
   name from `img[alt^="To the offer "]` (strip that prefix) or first `<h3>` text; logo from
   `img[data-original^="https://cdn.mitarbeiterangebote.de"]`.
2. Banner cards: attribute `data-wt-teaser-tracking` JSON containing key `"521"` with value
   `"<Name> -AN<offerId>"`; link as above.
3. Any remaining `a[href^="/offer/<id>/cat/<catId>"]`: name from nearby `img[alt]`/`h3`.

Output per offer: `localId=<offerId>`, `path=/offer/<offerId>/cat/<catId>`, merchant name, category,
logo URL. Offers with no name → name `Unknown` → quarantined (not published, reported).

Guards specific to B@W: every category must produce ≥ 1 card (else fail); total unique offers must not
drop > 25 % vs last good.

## Detail pages (domains)

`GET {HOST}/offer/<offerId>/cat/<catId>` with the session cookie.

- Extract outbound merchant URLs from `data-href="https://…"` attributes (the "to the shop" CTAs) and,
  as a fallback, absolute `href="https://…"` links within `main-content` excluding script/style.
- Normalise to hostname, strip `www.`, drop excluded hosts:
  `benefitsatwork.be, play.google.com, itunes.apple.com, apps.apple.com, cdn.mitarbeiterangebote.de,
  text.mitarbeiterangebote.de, vouchers-at-work.com, wt-safetag.com, wbtrk.net, newrelic.com,
  nr-data.net, jsctool.com, here.com, facebook.com, twitter.com, instagram.com, linkedin.com,
  youtube.com, tiktok.com` (+ subdomains) and hosts starting with `support. help. status. cdn. static.
  api. img. images.`. Also drop shared intermediaries from `packages/matching`.
- Result → `basis: "scraped"` domains. Affiliate/tracking hosts (e.g. `go.nordvpn.net`,
  `simplebooking.it`, `wbiprod.storedvalue.com`) should be recognised and resolved by the AI step.
- Also capture the detail benefit text (discount headline) and a short description if present →
  `benefit`/`summary` (new compared to the legacy scraper; inspect real HTML during Phase 2 and record
  selectors here).
- **Incremental**: only fetch details for new offers, offers whose card fingerprint (name+path+logo)
  changed, or offers whose last detail fetch is > 28 days old. Others reuse stored domains.
- A failed/non-200/redirected detail fetch keeps the previous domains (bug in the legacy scraper: it
  wrote `[]`).
- Concurrency 2, ≥ 500 ms spacing per request, timeout 30 s.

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

- A present entry **replaces** all other domains; `domains: []` suppresses matching for that offer.
- `name` must still match the scraped name (case-insensitive) — mismatch = warning in the run report
  (offer id reused for another merchant).
- Sources at migration: the 51 researched overrides from the legacy repository
  (`n8n/data/domain-overrides.json`, see the maintainer porting notes) **plus** a one-time read-only
  export of `domains_manual` from n8n Data Table `AszlR72OLpvemUAf`.

## Legacy feed (for fixtures/diffs only)

`GET https://n8n.qinclaes.dev/webhook/benefits-partners` →
`{ version:1, fetchedAt, partnerCount, partners:[{ id, name, offerPath, primaryCategory, logoUrl, domains[] }] }`
(only active rows with ≥ 1 domain; manual overrides already merged). Switched off at cutover.

## Mapping to feed v2

| v2                                     | from                                                                  |
| -------------------------------------- | --------------------------------------------------------------------- |
| `id`                                   | `benefitsatwork:<offerId>`                                            |
| `merchant.name` / `title`              | card name (title = name until detail text is parsed)                  |
| `merchant.logoUrl`                     | card logo (https, `cdn.mitarbeiterangebote.de`)                       |
| `benefit`, `summary`                   | detail page (Phase 2)                                                 |
| `categories`                           | Dutch category label(s); an offer seen in several categories gets all |
| `link`                                 | `{ kind: "tenant-path", path: "/offer/<offerId>/cat/<catId>" }`       |
| `matching`                             | merge order in `docs/architecture.md`                                 |
| `availability`/`ordering`/`redemption` | absent (listed-only platform)                                         |
