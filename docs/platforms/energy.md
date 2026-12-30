# Energy platforms: Engie, Luminus

Both energy suppliers publish their customer deals on a public page; ordering or redeeming happens
behind a customer login, which is never scraped (coverage `limited` with a note).

| id        | Name    | Source                                  | Doc                         | Schedule (UTC) |
| --------- | ------- | --------------------------------------- | --------------------------- | -------------- |
| `engie`   | Engie   | https://www.engie.be/nl/voordelen/      | `docs/platforms/engie.md`   | `0 4 * * *`    |
| `luminus` | Luminus | https://www.luminus.be/nl/prive/extras/ | `docs/platforms/luminus.md` | `15 4 * * *`   |

Descriptor: `kind: "energy"`, `countries: ["BE"]`, `adapter: "absolute-link@1"`, `allowedOrigins` = the
supplier's own `www` origin (offer links point to its deal pages), `sourceLanguage: "nl"`.

Many deals only link to the login-gated order platform, so their merchant domains come from AI
enrichment rather than scraping.

Eneco was listed here originally and has been removed: it has no deals/discount programme comparable
to the others. The extension drops a stored `eneco` selection on read.
