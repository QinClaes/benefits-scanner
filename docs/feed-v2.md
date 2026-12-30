# Feed contracts (v2)

All documents are UTF-8 JSON served from `https://feeds.qinclaes.dev/v2/`.
Validators live in `packages/schema` and are used by the publisher (before upload) **and** the
extension (after download). Unknown fields are dropped by the validator (whitelist), not trusted.

```
/v2/index.json                         platform registry (small, fetched daily)
/v2/platforms/<platformId>.json        offers of one platform (Dutch source text)
/v2/translations/<platformId>.<lang>.json   optional translation overlay (fr|en|de)
```

HTTP: `Content-Type: application/json; charset=utf-8`, strong `ETag`, `Cache-Control: public,
max-age=300, stale-while-revalidate=86400` (index) / `max-age=3600` (feeds), `X-Content-Type-Options:
nosniff`, `Access-Control-Allow-Origin: *` (GET only). No cookies, no query strings.

Limits (enforced on both sides): index ≤ 256 KiB; platform feed ≤ 4 MiB; overlay ≤ 4 MiB;
≤ 5 000 offers per feed; ≤ 30 matching rules per offer; strings length-capped per field.

## 1. Index (`schemaVersion: 2`)

```jsonc
{
  "schemaVersion": 2,
  "generatedAt": "2026-12-30T04:40:00Z",
  "platforms": [
    {
      "id": "benefitsatwork",                 // ^[a-z][a-z0-9-]{1,40}$
      "adapter": "tenant-path@1",             // client adapter compiled into the extension
      "feed": "/v2/platforms/benefitsatwork.json",   // relative path on the pinned origin only
      "feedSchemaVersion": 2,
      "sha256": "…", "bytes": 151234, "offerCount": 977,
      "updatedAt": "2026-12-27T04:12:00Z",    // last successful publish of this platform
      "sourceCheckedAt": "2026-12-27T04:05:00Z",
      "health": "healthy",                    // healthy | degraded | stale | empty
      "translations": { "fr": { "path": "/v2/translations/benefitsatwork.fr.json", "sha256": "…", "bytes": 1 },
                        "en": { … }, "de": { … } },
      "minExtensionVersion": "0.1.0"
    }
  ]
}
```

Platform display metadata (names, kind, settings, colours, logo) is **bundled** in the extension from
`platforms/<id>/platform.json`. The index only adds dynamic data. A platform in the index whose
`adapter` is unknown to this build, or whose `minExtensionVersion` is higher, is ignored.
A bundled platform absent from the index is shown with "no data yet".

## 2. Platform descriptor (`platforms/<id>/platform.json`, bundled)

```jsonc
{
  "id": "benefitsatwork",
  "adapter": "tenant-path@1", // or "absolute-link@1"
  "kind": "employer", // employer | membership | energy | other
  "countries": ["BE"],
  "name": { "nl": "Benefits@Work", "fr": "Benefits@Work", "en": "Benefits@Work", "de": "Benefits@Work" },
  "description": { "nl": "…", "fr": "…", "en": "…", "de": "…" },
  "accentColor": "#dbb17f",
  "logo": "logo.svg", // optional, bundled
  "settings": [
    {
      "key": "tenant",
      "type": "subdomain",
      "required": true,
      "pattern": "^[a-z0-9][a-z0-9-]*$",
      "maxLength": 63,
      "label": {
        "nl": "Bedrijfssubdomein",
        "fr": "Sous-domaine de l'entreprise",
        "en": "Company subdomain",
        "de": "Firmen-Subdomain"
      },
      "help": { "nl": "Het deel vóór .benefitsatwork.be, bv. 'mijnbedrijf'", "…": "…" }
    }
  ],
  "link": { "kind": "tenant-path", "hostTemplate": "{tenant}.benefitsatwork.be" },
  // absolute-link@1: { "kind": "absolute", "allowedOrigins": ["https://voordelen.cera.coop", "https://www.cera.coop"] }
  "sourceLanguage": "nl"
}
```

Initial descriptors: `benefitsatwork` (tenant-path), `cera` (absolute), `eneco`, `engie`,
`luminus` (absolute; allowedOrigins to be filled when their scrapers are built; feeds empty).

## 3. Platform feed (`schemaVersion: 2`)

```jsonc
{
  "schemaVersion": 2,
  "platformId": "cera",
  "snapshotId": "cera-2026-12-27T04:31:10Z-3f2a…",   // unique per published generation
  "generatedAt": "2026-12-27T04:35:02Z",             // must be ≥ all observation times
  "language": "nl",
  "health": {
    "status": "healthy",                              // healthy | degraded | empty
    "sourceCheckedAt": "2026-12-27T04:31:10Z",
    "coverageGaps": ["Detailpagina's zijn niet bereikbaar vanaf de server; beschikbaarheid onbevestigd."]
  },
  "offers": [ Offer, … ]
}
```

### Offer

```jsonc
{
  "id": "cera:sku:0116a1bd4d105b3f53d5e9184d4257ec", // "<platformId>:<local id>", ^[a-z0-9][a-zA-Z0-9._:-]{2,159}$
  "merchant": { "name": "Foot Locker", "logoUrl": null }, // logoUrl https only, optional
  "title": "Foot Locker: 15% korting",
  "benefit": "15% korting", // short, shown in toast
  "summary": "…", // ≤ 3000 chars, plain text
  "type": "discount", // voucher|discount|ticket|product|booking|competition|service|other
  "categories": ["Mode"],
  "link": { "kind": "absolute", "url": "https://voordelen.cera.coop/foot-locker-1" },
  // or { "kind": "tenant-path", "path": "/offer/10001/cat/35" }  (must start with "/")
  "matching": [
    {
      "hostname": "footlocker.be",
      "includeSubdomains": false,
      "relationship": "merchant", // merchant | direct_platform_benefit
      "basis": "reviewed"
    } // scraped | manual | reviewed | ai_verified  (internal; never shown in UI)
  ],
  "redemption": {
    // optional block
    "channels": ["in_store"], // online | in_store | other | unknown
    "countries": ["BE"],
    "steps": [],
    "restrictions": ["Alleen in Belgische winkels"],
    "expiresOn": null // voucher redemption expiry (PlainDate) — distinct from ordering end
  },
  "ordering": { "startDate": null, "endDate": "2026-12-31", "timeZone": "Europe/Brussels" }, // optional
  "availability": {
    // optional; absent = "listed" (no availability claim)
    "ordering": "unknown", // open | closed | unknown
    "stock": "unknown", // in_stock | sold_out | unknown
    "verification": "unconfirmed", // verified | unconfirmed
    "checkedAt": null,
    "reason": "Catalogus bevestigt geen bestelbaarheid."
  },
  "eligibility": [], // optional, plain text
  "practical": [{ "kind": "dates", "text": "…", "variant": "summary" }], // optional: dates | delivery | location; variant (optional): summary | description
  "sources": [{ "type": "catalogue", "url": "https://…", "checkedAt": "…" }], // provenance (optional for listed-only platforms)
  "firstSeenAt": "2026-12-03T19:01:41Z",
  "contentHash": "sha256…" // hash of translatable text; overlays key on it
}
```

Rules:

- `verification: "verified"` requires `checkedAt` < 48 h old at display time to produce positive
  "orderable" wording; otherwise UI shows neutral wording. Platforms without the block are "listed".
- `link.kind` must match the platform descriptor's `link.kind`; absolute URLs must be within the
  descriptor's `allowedOrigins`.
- Matching hostnames must pass `validHostname` and must not be intermediaries unless
  `relationship: "direct_platform_benefit"`.
- `practical[].variant` distinguishes a short source mention (`summary`) from the full source text
  (`description`) of the same kind; absent = unspecified. Additive (v2.0).
- Tenant paths must start with a single `/` and contain no `..`/`.` segments (also percent-encoded),
  backslashes, whitespace or control characters.
- `basis` is diagnostic only. The extension treats all bases identically (user decision).

## 4. Translation overlay (`schemaVersion: 1`)

```jsonc
{
  "schemaVersion": 1,
  "platformId": "cera",
  "language": "en",
  "sourceSnapshotId": "cera-…",
  "generatedAt": "…",
  "machineTranslated": true,
  "model": "…",
  "offers": {
    "cera:sku:0116…": {
      "contentHash": "sha256…",
      "title": "…",
      "benefit": "…",
      "summary": "…",
      "restrictions": ["…"],
      "steps": ["…"],
      "eligibility": ["…"],
      "practical": ["…"]
    }
  }
}
```

The extension applies an overlay entry only when its `contentHash` equals the offer's current
`contentHash` (otherwise it shows the Dutch original). Translated text is always displayed with an
"automatically translated" note and a "show original" control. Overlays are downloaded only when
the user enabled "translate offers" and the UI language ≠ source language.

## 5. Versioning

- Additive, optional fields: no version bump; old extensions ignore them.
- Breaking changes: new `schemaVersion` **and** new path prefix (`/v3/`). Keep publishing `/v2/`
  until the user decides old builds may break.
- `generatedAt` per platform must never go backwards; the extension refuses older generations
  (rollback guard) and reused `snapshotId` with different content.
