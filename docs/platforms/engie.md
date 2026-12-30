# Platform: Engie

|                      |                                                                                                 |
| -------------------- | ----------------------------------------------------------------------------------------------- |
| id                   | `engie`                                                                                         |
| kind                 | energy (ENGIE Belgium customer benefits, "ENGIE Voordelen")                                     |
| adapter (client)     | `absolute-link@1`, allowed origin `https://www.engie.be`                                        |
| user setting         | none                                                                                            |
| access               | public, signed-out overview page only; no login, no cookies; ordering itself is customers-only  |
| source language      | nl only (`/nl/voordelen/`; the French twin `/fr/avantages/` is not read)                        |
| last known inventory | 230 deals in 16 categories (2026-12-31 local run); 86 with a scraped merchant domain (95 hosts) |
| implementation       | `platforms/engie/ingest/` (adapter), `platforms/engie/test/` (redacted fixture + tests)         |

## Source and schedule (Europe/Brussels)

| source_key | What                                                                   | Due                                           |
| ---------- | ---------------------------------------------------------------------- | --------------------------------------------- |
| `overview` | `GET https://www.engie.be/nl/voordelen/` (HTML with the embedded data) | once per Brussels calendar day; `force` → now |
| `edenred`  | the Edenred ordering platform behind "Naar mijn voordeel"              | never fetched (always reported `limited`)     |

The overview page is a Vue app (`b2c-benefit-platform-app`). The server renders the **whole catalogue**
into an inline script:

```js
if (jsAppConfig['b2c-benefit-platform-app']) {
jsAppConfig['b2c-benefit-platform-app'].content = { "benefits" : { "<categoryKey>" : [ deal, … ], … },
  "categories" : { "<categoryKey>" : { "name", "label", "url" } }, "mood", "benefitsOrder", "banners", "engieIdpUrl" };
}
```

The value is strict JSON (pretty-printed as `"key" : value`). `ingest/parse.ts` finds the marker, cuts out
the balanced object (honouring strings and escapes) and `JSON.parse`s it. There is no separate API, and
`/api/*` is disallowed in robots.txt anyway.

Deal detail URLs `/nl/voordelen/detail/<category url>/<alias>` are client-side SPA routes. The server
returns the same overview HTML for them, so they are used **only as the offer link** and never fetched.
A run is therefore **1 request** (~577 KB, ~2 s). Budget: 5 requests, 16 MiB, 3 min, concurrency 1, ≥ 1 s
spacing per origin. robots.txt allows `/nl/voordelen/`. It disallows `*/partners`, `/api/*`, `/nl/sl/*`,
`/nl/zoeken`, `/assets/`, `*.pdf` and `/nl/energiedesk`, none of which are requested.

`sources()` (`ingest/schedule.ts`): due when there was never a success, or when the last success was on an
earlier Brussels date. Deals start and end on Brussels midnights, so one read a day keeps validity
honest. A failed attempt stays due. Nothing due means `[]`, and the runner skips without requests.

## Deal fields used

| field                                                 | use                                                                                                                          |
| ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `url` (alias)                                         | stable id `engie:deal:<alias lowercased>`; deep-link path segment (case kept)                                                |
| `name`, `titleDetail`                                 | merchant name (brand that starts `titleDetail` when it agrees with `name`)                                                   |
| `title`                                               | "Op …" phrase, joined with the benefit into the offer title                                                                  |
| `promotionType` / `promotionValue` / `promotionLabel` | benefit: `percent` → "10% korting", `amount` → "€250 korting" (sign dropped), `freetext` → label text ("Tot -30%", "Gratis") |
| `description`                                         | summary (plain text)                                                                                                         |
| `descriptionShowMore`                                 | `<li>` items + lines under "(Gebruiks)voorwaarden" → restrictions; other prose → summary                                     |
| `descriptions[]`                                      | redemption steps                                                                                                             |
| category key → `categories[key].label`                | offer category (16 Dutch labels)                                                                                             |
| `startDate`, `endDate`, `endDateIncluded`             | `ordering` (Brussels dates; end day included)                                                                                |
| `disabled`                                            | filter                                                                                                                       |
| `linkType`, `linkTypeexternal`                        | domain evidence (see below)                                                                                                  |

Not published: `linkTypeekivita` (Edenred merchant id), `linkTypedownload` (PDF vouchers on
`assets.engie.be`), `picture` (Engie's own campaign images, not merchant logos, so `logoUrl: null`),
`popularity` and the banner/flash flags.

**Visibility follows the site's own filter** (from the app bundle): a deal is hidden when `disabled`, or
when `endDate` is missing or invalid, or when it has passed (whole end day when `endDateIncluded`). Such
deals are dropped and counted (`filtered_disabled`, `filtered_invalid_end`, `filtered_expired`). A
**future `startDate` is kept** because the site lists it too. The extension shows it as "not yet open"
from `ordering.startDate` (stat `not_yet_started`). There is no `availability` block, because stock and
prices live behind the login.

Every offer gets the same Dutch eligibility line: customers only, ordering after signing in with an
ENGIE account, not for "Basic Online" contracts (the site's own upsell text).

## Merchant domains (`basis: "scraped"`)

`ingest/domains.ts`, from the deal HTML (description, conditions, steps):

1. `linkTypeexternal` **only when `linkType === "external"`** (13 deals, e.g. Natuurpunt, D'Ieteren,
   Ecowater). For `ekivita`/`download` deals the field is stale. Dockx Rental points at
   tickets-for-parks.be, SENEC at ecowater.be, Lenovo at decodedbags.com and WANIT at engie.be. A stale
   value is used only when its host carries the deal's brand (AEG → aeg.be, Brita → brita.be).
2. `<a href>` targets in the deal HTML (`&amp;` decoded). The evidence URL has query and fragment
   removed, because affiliate links carry click ids and `_ga`.
3. Host-like text: `www.x.be` or a scheme always counts. A bare `Rituals.com` / `jims.be` counts only
   when a label carries the brand. Others (Colruyt → `mijnxtra.be`) become `aiHints`. "aankopen.De" is
   a missing space, not a host, so bare mentions need a lowercase TLD.

Never merchant domains:

- Engie, Edenred, Ekivita and Cloudinary hosts.
- Hosts starting with `support.`, `help.`, `status.`, `cdn.`, `static.`, `api.`, `img.`, `images.`,
  `assets.` or `agreementservice.` (Carrefour has only a support page, so it gets no domain).
- The Partnerize redirector `prf.hn`.
- Shared intermediaries (`relationshipFor`; e.g. `reservation.elloha.com` for maeva → hint). They count
  only as `direct_platform_benefit` when the brand is the intermediary.
- The licence reseller `shop.home-use.eu` (Kaspersky, McAfee, Norton, Office) → AI hint only.

Live 2026-12-31: 86 of 230 offers have scraped domains, and 5 more carry AI hints. The other ~139 rely
on AI enrichment, because their only link is the login-gated Edenred button.

## Coverage

| source_key | status                                                                                                                                                                                                                                                     |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `overview` | `ok`; `degraded` when entries are malformed (Dutch note with the count); `failed` on 403/challenge/Imperva block page or non-200/transport error **when a previous inventory exists** (partial run: every stored offer and its domains are kept unchanged) |
| `edenred`  | always `limited`: "Bestellen gebeurt op het Edenred-platform … onbevestigd." (coverage gap; the feed stays healthy)                                                                                                                                        |
| any        | `skipped` when not due                                                                                                                                                                                                                                     |

The run fails loudly (`AdapterError`, the last good feed stays) when:

- the page is unreachable and nothing was ever stored (`overview_unavailable`);
- the embedded data is missing or unparseable (`content_missing`, `content_unparseable`, i.e. a redesign);
- there are no entries at all (`no_deals`), or no publishable deals.

The page also loads `/_Incapsula_Resource` on normal responses. The Imperva markers therefore only mean
"blocked" when the embedded data is missing. The CDN sets cookies, which the transport ignores.

**Malformed entries.** If an entry has no usable alias, it is skipped (`malformed_skipped`). If it has an
alias but a broken shape (e.g. `descriptions` not a list, no name), it is quarantined under its id
(`malformed_quarantined`), so a stored offer keeps its last good data. A normalised deal that fails the
feed schema is quarantined the same way. All of these mark `overview` as `degraded`. Duplicate aliases
(case-insensitive) keep the first, like the site does (`duplicates`).

Stats: `entries`, `expected` (visible deals, malformed included), `offers`, `quarantined`,
`filtered_*`, `not_yet_started`, `with_scraped_domain`, `with_ai_hints`, `duplicates`, `requests`,
`category:<label>`. Guards: count drop > 25 % refuses, the empty-category check applies from 5 offers,
and domain coverage drop > 15 pp refuses.

## Live shape (2026-12-30)

- 230 deals, every alias unique (also when lowercased), one category each, none disabled or future.
- `promotionType`: percent 170, freetext 41, amount 19 (amount values can be negative strings such as
  `"-100"`; decimals use a comma: `"2,5"`).
- `linkType`: ekivita 216, external 13, download 1 (Gamma voucher PDF).
- End dates: 205 on 2027-12-31, 18 on 2026-12-31, and a handful in 2027 (Brussels days).

## Blocked / out of scope

- **Edenred** (`engiebenefits.engagement.edenred.be`, `StartLogin?idp=…`): customers-only login.
  It is never requested, so promo codes, stock and final prices are unconfirmed.
- **`*/partners`** is robots-disallowed and not read.
- **French text** (`/fr/avantages/`) is not read; translations come from the normal translation step.
