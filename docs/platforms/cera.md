# Platform: Cera

|                      |                                                                                                                          |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| id                   | `cera`                                                                                                                   |
| kind                 | membership (Cera cooperative, Belgium)                                                                                   |
| adapter (client)     | `absolute-link@1`, allowed origins `https://voordelen.cera.coop`, `https://www.cera.coop`, `https://magazines.cera.coop` |
| user setting         | none                                                                                                                     |
| access               | public, signed-out data only; no login, no cookies                                                                       |
| source language      | nl only (store view `nl`)                                                                                                |
| last known inventory | 93 SKU products + 71 source-only references = 164 records; 130 with a reviewed website (148 hosts); all `unconfirmed`    |

## Sources and schedule (Europe/Brussels; missed slots stay due until success)

| source_key     | What                                                                      | Due                                                                   |
| -------------- | ------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `webshop`      | Adobe Commerce catalogue GraphQL (category + public search)               | every 7 days                                                          |
| `sitemap`      | `https://voordelen.cera.coop/media/sitemap/sitemap_nl.xml`                | with webshop; **currently 403 from server** → degraded, not a failure |
| `CeraSelect`   | magazine editions under `https://magazines.cera.coop/CeraSelect/NL/…`     | slots 31 March and 30 September                                       |
| `Enjoy`        | editions under `https://magazines.cera.coop/Enjoy/NL/…`                   | slot 31 May                                                           |
| magazine index | `https://www.cera.coop/nl/particulieren/genieten-van-voordelen/magazines` | fetched when any magazine family is due                               |

Only CeraSelect and ENJOY are allowed families (CeraScoop, Engage etc. are excluded by user policy).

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

These may rotate. Phase 2: discover them from the public storefront JS when possible; fall back to the
pinned values; if both fail → run fails with a clear reason (no guessing).

Queries (page size 24, ≤ 30 pages, `context: null`):

- category: `productSearch(phrase:"", filter:[{attribute:"categoryPath", eq:"alle-voordelen"},{attribute:"categoryPath", in:["alle-voordelen"]}], sort:[{attribute:"position", direction:ASC}], page_size:$ps, current_page:$cp, context:null)`
- search: `productSearch(phrase:"", filter:[{attribute:"visibility", in:["Search","Catalog, Search"]}], sort:[{attribute:"relevance", direction:DESC}], …)`
- fields: `total_count page_info { current_page total_pages } items { productView { __typename sku name url inStock shortDescription images { url label roles } attributes { name value } } }`

Fail the run on GraphQL errors, total_count < 1, pagination inconsistencies, count changes during
pagination, incomplete pages or duplicate SKUs. Search ⊇ category is expected (search adds e.g. bol and
the welcome gift).

## Blocked surfaces (do not try to bypass)

From the server host, `voordelen.cera.coop` HTML (catalogue pages, sitemap, detail pages) returns
Cloudflare 403 ("Just a moment…" / "Attention Required"), also for headless Chromium. No stealth,
no challenge solving, no credentials. Therefore availability can never be `verified` today.

## Magazines

HTML (In5 exports), parsed inertly with `parse5` (omit script/style/template/svg/…). Page numbers from
`li.page[data-name=<n>]`. Extract links to `voordelen.cera.coop` promotions and legacy first-party benefit
links; keep edition + page. Max 24 editions in the index; max 1 000 candidates per edition. Malformed
links are counted, never "repaired". Conditions often live in images (no OCR for now).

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

## Merchant identities

`platforms/cera/identities.json` — reviewed, evidence-backed host bindings (converted from the previous
`merchant-identities` registry). Products bind by pinned id + exact title + exact Cera URL; references by
pinned id + promotion URL + edition/page. Hosts are exact (no wildcard subdomains). Sensitive bindings
keep their restriction wording requirement. Max 20 rules per record. Records without a reviewed host
(34 at last count) go through AI enrichment like every other platform.

## Legacy feed (fixtures/diffs only)

`GET https://n8n.qinclaes.dev/webhook/cera-benefits-v1` (ETag/304), `schemaVersion: 1`, ~325 KB,
164 records. Switched off at cutover.

## Mapping to feed v2

`absolute` links to the promotion URL; `availability` always present (`verification: "unconfirmed"`,
reason in Dutch); `ordering`, `redemption`, `eligibility`, `practical`, `sources` filled as available.
