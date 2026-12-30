# Platform: Cera

|                      |                                                                                                                          |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| id                   | `cera`                                                                                                                   |
| kind                 | membership (Cera cooperative, Belgium)                                                                                   |
| adapter (client)     | `absolute-link@1`, allowed origins `https://voordelen.cera.coop`, `https://www.cera.coop`, `https://magazines.cera.coop` |
| user setting         | none                                                                                                                     |
| access               | public, signed-out data only; no login, no cookies                                                                       |
| source language      | nl only (store view `nl`)                                                                                                |
| last known inventory | 74 SKU products + 76 source-only references = 150 records; 107 with a reviewed website (119 hosts); all `unconfirmed`    |
| implementation       | `platforms/cera/ingest/` (adapter), `platforms/cera/identities.json` (registry), `platforms/cera/test/` (replay tests)   |

The previous implementation's last inventory was 93 + 71 = 164 records, 130 mapped (148 hosts); the
live drop on 2026-12-30 is real catalogue turnover (category 72 / search 74 SKUs), not a parser loss.

## Sources and schedule (Europe/Brussels; missed slots stay due until success)

| source_key     | What                                                                      | Due                                                                  |
| -------------- | ------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `webshop`      | Adobe Commerce catalogue GraphQL (category + public search)               | every 7 days                                                         |
| `sitemap`      | `https://voordelen.cera.coop/media/sitemap/sitemap_nl.xml`                | with webshop; **currently 403 from server** → limited, not a failure |
| `CeraSelect`   | magazine editions under `https://magazines.cera.coop/CeraSelect/NL/…`     | slots 31 March and 30 September                                      |
| `Enjoy`        | editions under `https://magazines.cera.coop/Enjoy/NL/…`                   | slot 31 May                                                          |
| magazine index | `https://www.cera.coop/nl/particulieren/genieten-van-voordelen/magazines` | fetched when any magazine family is due                              |

Only CeraSelect and ENJOY are allowed families (CeraScoop, Engage etc. are excluded by user policy).

`sources()` (`ingest/schedule.ts`) computes this with `Intl` in Europe/Brussels (DST-safe):

- `webshop` is due 7 wall-clock days after its last success (or never succeeded); `sitemap` is due
  whenever `webshop` is. The runner only records a success on `ok`, so the webshop reports `ok` when
  the catalogue is complete.
- A magazine family is due when its latest slot ≤ now (00:00 Brussels) is after its `lastSuccessAt`.
- `force` → all four; nothing due → `[]` (the runner skips the run without requests).

**Partial runs.** If a magazine is due without the webshop, the adapter fetches only the index and that
edition, returns `partial: true`, rebuilds every previous product and reference from
`ctx.previous` (`carriedOver: true`, last data and `adapterState` unchanged) and adds the new edition's
sources/references. Only the newest edition per family is read; it replaces the sources of the
previous edition of that family (references found only in a superseded edition expire).

## Catalogue (works from the server)

`POST https://catalog-service.adobe.io/graphql`, headers (public storefront application identifiers
observed in the signed-out storefront JS; not account secrets):

```
Content-Type: application/json
x-api-key: 746f5ea3516b4daabcea44479b9869d3
Magento-Environment-Id: 0baf9799-80e7-49f9-9311-2fb7ab3a0322
Magento-Website-Code: cera_nl
Magento-Store-Code: cera_nl_store
Magento-Store-View-Code: nl
```

These may rotate. `ingest/headers.ts` first reads the `CONFIG` object of the public storefront
(`GET https://voordelen.cera.coop/alle-voordelen`, no retry). A challenge, non-200, transport error or
missing/invalid CONFIG falls back to the pinned values (warning log, stat `storefront_headers_pinned`);
discovered values that differ are logged as rotated. If GraphQL then answers 401/403 the run fails with
`AdapterError('storefront_headers_rejected')` (no guessing). Failure modes seen live: a bad key gives
HTTP 403 `ErrInvalidAPIKey`; a bad environment id gives HTTP 200 with `errors`
("Merchant Registry Message is not found") → `graphql_errors`.

Status 2026-12-30: the storefront page is a Cloudflare challenge from the server, so discovery never
succeeds there; the pinned values above still work.

Queries (page size 24, ≤ 30 pages, `context: null`):

- category: `productSearch(phrase:"", filter:[{attribute:"categoryPath", eq:"alle-voordelen"},{attribute:"categoryPath", in:["alle-voordelen"]}], sort:[{attribute:"position", direction:ASC}], page_size:$ps, current_page:$cp, context:null)`
- search: `productSearch(phrase:"", filter:[{attribute:"visibility", in:["Search","Catalog, Search"]}], sort:[{attribute:"relevance", direction:DESC}], …)`
- fields: `total_count page_info { current_page total_pages } items { productView { __typename sku name url inStock shortDescription images { url label roles } attributes { name value } } }`

- menu: `categories(roles:["show_in_menu"]) { id name urlPath level parentId }`, then one category-path
  query per menu subcategory (~12 requests) to map SKUs to Dutch categories (names trimmed, e.g.
  `"Festivals & concerten "`). Products in no menu category get `categories: []` (live: the welcome gift,
  the surprise and bol). Per-category counts go to stats as `category:<name>`.

Fail the run (`AdapterError`) on GraphQL errors, total_count < 1, pagination inconsistencies, count
changes during pagination, incomplete pages, duplicate SKUs or a SKU whose fields differ between the
two collections (`conflicting_product`). Search ⊇ category is expected (search adds e.g. bol and the
welcome gift); the union is kept. The count-drop guard (> 25 %) lives in the runner, not the adapter.

Live 2026-12-30: category `total_count` 72, search 74 (0 category-only); a full run took 24 requests,
2.0 MB, ~23 s with 1 s spacing (budget: 90 requests, 32 MiB, concurrency 1).

## Blocked surfaces (do not try to bypass)

From the server host, `voordelen.cera.coop` HTML (catalogue pages, sitemap, detail pages) returns
Cloudflare 403 ("Just a moment…" / "Attention Required"), also for headless Chromium. No stealth,
no challenge solving, no credentials. Therefore availability can never be `verified` today.

## Coverage (one entry per source)

| source_key            | status                                                                                                                                                                                                                                         |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `webshop`             | `ok` when both collections are complete (otherwise the run throws)                                                                                                                                                                             |
| `sitemap`             | `limited` on a challenge/403 (known server block: note in coverage gaps, feed stays healthy; Dutch note: sitemap and detail pages unreachable, availability unconfirmed); `failed` if the XML is unreadable (previous sitemap references kept) |
| `CeraSelect`, `Enjoy` | `ok`; `degraded` when the newest edition is older than the latest slot (issue not out yet → stays due); `failed` when the index or edition cannot be read                                                                                      |
| any                   | `skipped` when not due                                                                                                                                                                                                                         |

Degraded/failed notes are Dutch and end up in feed `health.coverageGaps`. Malformed magazine links are
logged and counted (`magazine_malformed_links`), not reported as a gap.

## Magazines

HTML (In5 exports), parsed inertly with `parse5` (omit script/style/template/svg/…). Page numbers from
`li.page[data-name=<n>]`. Extract links to `voordelen.cera.coop` promotions and older first-party benefit
links on `www.cera.coop`; keep edition + page. Max 24 editions in the index; max 1 000 candidates per edition. Malformed
links are counted, never "repaired" (live: CeraSelect 2026/9 has `https:/voordelen.cera.coop/the-gardener-gin`).
Conditions often live in images (no OCR for now).

## Normalisation rules to keep (port from the previous implementation)

- Offer identity: `cera:sku:<sha256(sku) truncated>` for products; `cera:url:<hash(url)>` for
  source-only references; a later exact SKU↔URL match records an alias, not a new offer.
- Conditions parsing: human ordering windows, voucher expiry sentences ("geldig tot"), stores-only
  wording ("enkel in Belgische winkels"), eligibility paragraphs; contradictions are kept, not resolved
  (e.g. Disney on Ice human end vs `salable_until`; Airbnb unlimited vs raw expiry).
- Stock (`inStock`) is separate from ordering and verification; `cera_is_salable` never overrides sold out.
- Delivery as e-voucher never implies online redemption (Foot Locker = Belgian stores only).
- Practical texts (dates, delivery, location) are passed through as source text.
- Operational attributes (warehouse ids, cost centres…) are never published.
- Product-count drop > 25 % in either collection → refuse.
- A known SKU missing from a later run → kept as `unconfirmed` for one more run, then lifecycle removal
  (`docs/database.md`); magazine references alone don't keep a product alive.

Implemented in `ingest/index.ts` (`assemble`): a missing SKU is carried over once (`carriedOver`,
Dutch "Niet opnieuw aangetroffen…" reason, last `checkedAt`, `adapterState.misses = 1`); on the next
miss it is dropped and the runner lifecycle takes over. It never comes back as a URL-only record.
A URL-only reference folds into a product when exactly one product has the same canonical URL; the old
id is kept in `adapterState.aliases`.

`adapterState` (`CeraState`, `v: 1`): `kind` (`product`/`reference`), `url`, `sku`, `linkHosts` (hosts
from reviewed fields), `misses`, `aliases`. This is everything needed to rebuild a record in a partial
run; no contract changes were needed.

## Merchant identities

`platforms/cera/identities.json` — reviewed, evidence-backed host bindings (converted from the previous
`merchant-identities` registry). Products bind by pinned id + exact title + exact Cera URL; references by
pinned id + promotion URL + edition/page. Hosts are exact (no wildcard subdomains). Sensitive bindings
keep their restriction wording requirement. Max 20 rules per record. Records without a reviewed host
(43 of 150 on 2026-12-30) go through AI enrichment like every other platform.

Format v2: `identities[]` (name, hosts, relationship, evidence `{url, excerpt, reviewedOn}`, `products[]`
`{sku, localId, url, title, requiredRestriction?}`, `references[]` `{localId, url, source{type,url,page?}}`)
and `directLinks[]` (`{sku, field, hostname}`: a host is mapped only if it appears in that reviewed field
of that SKU). Shared platforms (e.g. `www.bol.com`) need `relationship: "direct_platform_benefit"`.
Mapped offers get `curated: { mode: "add", basis: "reviewed" }` and `skipAi`; others get `aiHints`.
Current registry: 104 identities, 68 product and 54 reference bindings, 140 hosts; live on 2026-12-30
54 of 68 products and 48 of 54 references were still present.

## Legacy feed (fixtures/diffs only)

`GET https://n8n.qinclaes.dev/webhook/cera-benefits-v1` (ETag/304), `schemaVersion: 1`, ~325 KB,
164 records. Switched off at cutover.

## Mapping to feed v2

`absolute` links to the promotion URL; `availability` always present (`verification: "unconfirmed"`,
reason in Dutch); `ordering`, `redemption`, `eligibility`, `practical`, `sources` filled as available.
