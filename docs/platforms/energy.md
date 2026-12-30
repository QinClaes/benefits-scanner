# Energy platforms: Engie, Luminus

Status: **descriptor + empty feed only.** Scraping is out of scope for now (user decision).
They are listed in the extension like normal platforms; their feed has `offers: []` and
`health.status: "empty"`, and the UI says "no offers yet".

| id        | Name    | Expected programme (to research later) |
| --------- | ------- | -------------------------------------- |
| `engie`   | Engie   | customer advantages programme          |
| `luminus` | Luminus | customer advantages programme          |

Descriptor: `kind: "energy"`, `countries: ["BE"]`, `adapter: "absolute-link@1"`, `allowedOrigins: []`
(filled when a scraper is built — an empty list means no offer link can pass the policy, which is fine
while there are no offers), `sourceLanguage: "nl"`.

When building a scraper later: research public vs login-only access, robots/terms, data shape and link
policy; write findings here; add `platforms/<id>/ingest/`, fixtures and a schedule; then the platform's
feed becomes non-empty without any extension release (unless the link policy needs new origins —
`allowedOrigins` is bundled, so that does need a release).

Eneco was listed here originally and has been removed: it has no deals/discount programme comparable
to the others. The extension drops a stored `eneco` selection on read.
