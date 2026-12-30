# Platform: Luminus

|                      |                                                                                                                       |
| -------------------- | --------------------------------------------------------------------------------------------------------------------- |
| id                   | `luminus`                                                                                                             |
| kind                 | energy supplier customer programme ("Luminus Extras", Belgium)                                                        |
| adapter (client)     | `absolute-link@1`, allowed origin `https://www.luminus.be`                                                            |
| user setting         | none                                                                                                                  |
| access               | public, signed-out page only; no login, no cookies; robots.txt honoured                                               |
| source language      | nl only (residential overview `/nl/prive/extras/`)                                                                    |
| last known inventory | 28 deals on 2026-12-30 (page counter "Ontdek hier de 28 …"); 12 with a scraped merchant domain; all `unconfirmed`     |
| implementation       | `platforms/luminus/ingest/` (adapter), `platforms/luminus/test/` (redacted fixtures + fake-transport ingestion tests) |

## Source and schedule

| source_key  | What                                                                          | Due                                                      |
| ----------- | ----------------------------------------------------------------------------- | -------------------------------------------------------- |
| `overview`  | `GET https://www.luminus.be/nl/prive/extras/` (preceded by `GET /robots.txt`) | daily: never succeeded, or ≥ 20 h since the last success |
| `myluminus` | codes, vouchers and the Extras webshop behind the My Luminus login            | never fetched; always reported `limited`                 |

Proposed scheduled task: `15 4 * * *` UTC (clear of benefitsatwork `0 3 * * 0`, cera `30 3 * * *`,
Engie ~04:00, publish-all `30 4 * * *`, prune `0 5 * * *`), timeout 15 min (a run takes ~2 s).
`force` → `['overview']`. The 20 h window absorbs a late or retried previous run.

**One request per run.** The page is a Next.js App Router page whose server-rendered flight data
(`self.__next_f.push([1,"…"])` chunks) embeds the full Sanity `extrasItem` document of every deal,
including the deal text, dates, categories, logo and the login-gated `hiddenTreasures` block. Detail
pages (`/nl/prive/extras/<slug>/`) add nothing and are not fetched. Live 2026-12-30: robots 1.4 KB +
overview 1.2 MB, 2 requests, ~1.4 s (budget: 6 requests, 16 MiB, 10 min, concurrency 1, ≥ 1 000 ms
spacing; the overview response is capped at 8 MiB).

The site is behind Imperva; a plain request with the identifiable User-Agent gets HTTP 200 without a
challenge. A challenge response is never bypassed (the run fails). Responses carry
`cache-control: private, no-cache, no-store` and no ETag/Last-Modified, so conditional requests are
pointless for the overview (robots.txt is requested conditionally).

robots.txt allows `/nl/prive/extras/`; it disallows `/api-next/`, `/myluminus/`, `/nl/klantenzone/`,
`/nl/registratie/` and `/_Incapsula_Resource`, none of which the adapter touches. `ingest/robots.ts`
evaluates the rules (longest match, `Allow` wins ties) for the `BenefitsScanner` token before every
run: disallowed → `AdapterError('robots_disallowed')`; 4xx → no rules; 5xx/challenge/transport error →
`robots_unavailable`.

## Parsing (`ingest/rsc.ts`, `ingest/parse.ts`)

1. Join the type-1 string chunks into the flight stream and split it into rows: `<hexId>:<json>\n` or
   `<hexId>:T<hexByteLength>,<text>` (byte-exact on UTF-8; text rows have no terminator).
2. JSON-parse model rows, find the object with `_type: "extrasOverviewPage"` and an `items` array
   (`_id` `extrasOverview-nl-res`), and resolve flight escapes (`$$x` → `$x`, `$<id>` of a text row,
   `$undefined`). Other references (`$L…`, `$S…`) stay as strings and are unused.
3. Cross-check against the visible HTML: the `data-testid="extras-found"` counter and the unique
   `href="/nl/prive/extras/<slug>/"` card links. Fewer items than the counter → `incomplete_overview`;
   deals without a card are only logged (`cards_missing`).

Portable Text (`ingest/portable.ts`) becomes plain text (one line per block, bullets prefixed `• `).
Links are collected from standalone `link` blocks (buttons: `externalLink`, or `fileLink` → "voucher
file") and from `link` mark definitions. Embedded `internalLink` documents in mark definitions are whole
Luminus pages (cloud.luminus.be, insaver.be, …) and are ignored.

## Normalisation (`ingest/normalize.ts`)

- **Identity**: `localId` = the Sanity slug as used in the deal URL, case preserved (`AEG`,
  `pizza_hut`). `_system.base.id` is not unique (two deals share one) and is not used. The Sanity `_id`,
  `_rev` and `_updatedAt` go to `adapterState` (`LuminusState`, `v: 1`).
- **Link**: `https://www.luminus.be/nl/prive/extras/<slug>/` (the public deal page; redemption needs the
  login there).
- **Merchant**: the "bij X"/"van X" phrase of `shortTitle` (`title` minus "Je Luminus Extras( korting):"
  as fallback); else the logo alt "Logo X" ("Logo Luminus" only counts for Luminus' own deals — it is a
  placeholder on MovieDeals); else the slug as written in the deal text (`MovieDeals`); else the slug.
  Logo alts are sometimes deal text (Pazzox, Brabantia) and are then not used.
- **Title** = `shortTitle`; **benefit** = the percentage/amount phrase ("Tot 30% korting", "€ 250
  korting"), else null; **type** = voucher (waardebon/cadeaubon/cadeaukaart/voucher), ticket, else discount.
- **Summary** = the public `content` text (clipped); **restrictions** = bullet items stating a condition.
- **Channels** from `shortDescription` ("Online", "In de winkel", "In de winkel & online");
  "Permanent voordeel"/"Tijdelijk voordeel" becomes a `practical` dates summary.
- **Categories** = `categories[].title` (Dutch, e.g. "DIY / Tuin / Home"); counted as `category:<name>`.
- **Logo**: `companyLogo.asset._ref` `image-<hash>-<W>x<H>-<ext>` →
  `https://cdn.sanity.io/images/0i0vhpm0/~production/<hash>-<W>x<H>.<ext>` (project/dataset read from the page).
- **Eligibility**: residential, professional and KMO customers with a My Luminus account (Dutch).
- **Availability**: always `ordering: unknown`, `stock: unknown`, `verification: unconfirmed` with a
  Dutch reason (read on the public page; ordering and redemption need the login). Source type `portal`
  (the overview URL, `checkedAt` = run time).
- **Redemption steps** (Dutch, generic): log in and open the deal; "the code is on the deal page" when
  the login-gated block mentions a code; "download the voucher" for a file button; "go to the website of
  X" when the button points to the merchant, else "go to the Luminus Extras webshop".

**Never published**: anything from `hiddenTreasures` except the facts above. Promo codes (e.g. access
codes, `PAZ…`, `LUMINUS…`), voucher PDFs and webshop product URLs stay out of the feed; tests assert
that the redacted fixture codes never reach an offer.

### Dates

Sanity `endDate` is **exclusive**: deals "geldig tot 31/12/2026" carry `2027-01-01`, the Autosalon
("geldig tot 7/01/2027") carries `2027-01-08`. Published `ordering.endDate` = `endDate` − 1 day;
`startDate` as is; time zone Europe/Brussels.

When the deal text states an earlier last day ("geldig tot/t.e.m. 31/12/2026", "31/12/26", "tot en met
31 december 2026") in a sentence about validity, that date wins — unless it already passed while
Luminus still lists the deal with a later Sanity date (stale text after a renewal). Live: GAMMA has
`endDate` 2028-01-01 but its text says "van 01/01/2026 tot 31/12/2026" → published 2026-12-31; from
1 January it would fall back to 2027-12-31.

A deal whose published end date is before today (Brussels) is skipped and counted (`expired`).

## Merchant domains (`ingest/domains.ts`)

Order of evidence: deal buttons in `hiddenTreasures` (`samsung`, `pazzox`, `belgocycle`, `raqueta`,
`fleurop`); else inline links in the deal text (`technopolis`, `hm`); plus hostnames written in the
text (`brita.be`, `dockx.be`, `lego.com`, `decathlon.be`, `www.bol.com/…`) **only** when their
registrable label names the merchant. Everything else becomes an AI hint (e.g. `interflora.be` on
Fleurop).

- Hosts under `luminus.be` (www, `extras.luminus.be` webshop, `cloud.luminus.be` simulators) never
  count. The Luminus solar-panel deal therefore has no scraped domain; the runner would drop
  `luminus.be` anyway (`platformHostsFor(adapter.origins)`).
- Intermediaries (`packages/matching`) count only as `direct_platform_benefit` when they are the
  merchant (bol.com for "Bol"); otherwise they are AI hints.
- The exact host is kept (`includeSubdomains: false`); its registrable domain is added when it names the
  merchant (`www2.hm.com` → `hm.com`, `shop.samsung.com` → `samsung.com`). Evidence URLs drop query and
  fragment.
- All candidates are `basis: "scraped"`. There are no detail fetches, so a failed fetch can never wipe
  stored domains: any failure throws and the last good feed stays.

Live 2026-12-30: 12 of 28 deals have scraped domains; the other 16 link only to the login-gated
webshop or a PDF and go through AI enrichment.

## Coverage and failures

| source_key  | status                                                                                          |
| ----------- | ----------------------------------------------------------------------------------------------- |
| `overview`  | `ok` when the page parsed completely (otherwise the run throws); `skipped` when not due         |
| `myluminus` | always `limited`: codes, vouchers and the Extras webshop need the My Luminus login (Dutch note) |

The `limited` note ends up in feed `health.coverageGaps`; the feed stays healthy.

The run fails loudly (`AdapterError`, the last good feed stays) on: robots disallow/unavailable, a
challenge, non-200, no flight data, no overview document, an empty item list, fewer items than the
page counter, duplicate slugs, no usable deal, or more than a quarter malformed entries. Malformed
entries below that threshold (no `extrasItem`, missing/invalid slug) are logged and skipped. A deal that
fails the feed schema (e.g. an over-long title, invalid dates) is quarantined with a Dutch reason; the
rest is published. The runner's guards (count drop > 25 %, empty category ≥ 5, domain coverage drop

> 15 pp) apply.

Stats: `category:<name>`, `items`, `listed`, `cards`, `cards_missing`, `offers`, `expired`,
`malformed`, `quarantined`, `scraped_domains`, `requests`.

## Not covered

- French (`/fr/particuliers/extras/`) and the professional overview (`/nl/pro/extras/`,
  `extrasOverview-nl-pro`): offer content is Dutch only, and on 2026-12-30 the professional page listed
  the same 28 slugs as the residential one, so it is not fetched.
- The Extras webshop (`extras.luminus.be`) and deal codes: login only, never accessed.
