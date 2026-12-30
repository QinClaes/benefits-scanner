# AI on the backend

Purpose: **don't miss deals.** Platforms often don't expose the merchant's website (or only a
tracking/affiliate link, or only one national TLD). AI proposes missing merchant domains; automatic
checks plus a verifier model decide what gets published. Users never see AI labels or toggles.

All AI runs on the backend only. The extension never calls a model.

## Gateway

- OpenAI-compatible chat-completions gateway (the owner's existing one).
  Env: `LLM_BASE_URL`, `LLM_API_KEY`. Model IDs via env so they can change without code changes:
  `AI_SUGGEST_MODELS` (comma-separated), `AI_VERIFY_MODEL`, `AI_TRANSLATE_MODEL`.
- Structured output: JSON schema / `response_format: json_object`; responses are validated with a
  strict validator; invalid output = no suggestion (logged), never a crash of the run.
- Temperature 0. Timeouts 60 s. Max 4 concurrent calls. Budget per run (`AI_MAX_CALLS_PER_RUN`, default 400).

## Models (user-approved approach: proposed mix + benchmark)

Available to the owner: Haiku 5.5, Sonnet 5.5, Gemini 3.7 Flash, GPT 6 family.

| Task                            | Initial choice                                                                          | Why                                                                                              |
| ------------------------------- | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Domain suggestion               | **Sonnet 5.5** + **Gemini 3.7 Flash** (two independent suggesters, union of candidates) | Brand/TLD knowledge benefits from a strong model; a second, different model family raises recall |
| Domain verification (judge)     | **Haiku 5.5** using fetched page evidence                                               | Fast, cheap, only judges given evidence (title, meta, visible brand text)                        |
| Offer translation nl → fr/en/de | **Sonnet 5.5**                                                                          | Quality on conditions/legal wording matters most                                                 |

Final choice is made by `cli ai-benchmark` against a **golden set** (≥ 60 offers): B@W curated overrides
(with evidence) + Cera reviewed identities + known negatives (intermediaries, regional businesses without
a site). Metrics: recall of correct domains, precision (wrong domains = false toasts), latency, failures.
Include GPT 6 models in the benchmark. Record results in `docs/ai-benchmark.md`.

## Domain enrichment pipeline

Input per offer: platform, merchant name, title, benefit, categories, scraped domains, outbound links
(hostnames only), country context (`BE`). `input_hash = sha256(promptVersion | those fields)`.

1. **Cache lookup** in `ai_suggestions` by `(input_hash, prompt_version)` → reuse.
2. **Suggest**: each suggester returns
   `{ "domains": [{ "hostname": "...", "includeSubdomains": false, "confidence": 0-1, "reason": "..." }] }`
   (max 8). Rules in the prompt: consumer-facing shop domains Belgian users would visit; add national
   variants (.be/.nl/.fr/.com/.de) only if they exist for the brand; gift cards → parent brand domain;
   drop affiliate/tracking/booking/ticketing/payment/social domains; regional businesses → only their own
   site or nothing; unknown brand → `[]`. Data inside the prompt is wrapped and labelled untrusted.
3. **Normalise**: lowercase, strip `www.`/trailing dot, punycode, `validHostname`, drop intermediaries
   (shared list in `packages/matching`) and platform-own hosts.
4. **Automatic checks** per candidate (cached in `domain_checks` for 30 days):
   - DNS resolves (A/AAAA or CNAME).
   - `https://<host>/` reachable (GET, ≤ 3 redirects followed **only** for this check, ≤ 1 MiB, 15 s).
   - Final host is the candidate or a subdomain of it; redirect to a different registrable domain →
     record it as a candidate instead (e.g. rebrand) and re-check it.
   - Not parked/for-sale (heuristics: known parking providers in NS/CNAME/final URL, phrases like
     "domain for sale", near-empty page).
   - Brand evidence: normalised merchant name token(s) in title/meta/og:site_name/visible text.
   - Bot-protected pages (challenge) count as "unknown", not as evidence.
5. **Verify**: Haiku 5.5 gets merchant + offer context + the check results + a trimmed page excerpt and
   answers `{ "verdict": "accept" | "reject" | "unsure", "reason": "..." }`.
6. **Decision**: publish as `basis: "ai_verified"` iff DNS ✓, HTTPS ✓, not parked ✓, not intermediary ✓
   and (brand evidence ✓ **or** verifier `accept`) and verifier ≠ `reject`. Everything else is stored
   but not published.
7. Persist suggestion + verification in `ai_suggestions`; published domains in `offer_domains`.

Curated overrides in Git always win (see merge order in `docs/architecture.md`). A curated `[]` suppresses
an offer's matching entirely. A small review report (`cli ai-report`) lists newly accepted and rejected
domains per run for optional spot checks; the alert email includes counts.

Prompt changes bump `promptVersion` → only affected offers are recomputed on the next run.

## Translation

- Only offer content (title, benefit, summary, restrictions, steps, eligibility, practical texts).
- Source language `nl`, targets `fr`, `en`, `de`.
- Keyed by `content_hash` + language + prompt version in `translations`; only new/changed texts translate.
- Prompt: faithful translation, keep amounts/dates/brand names/percentages unchanged, no additions,
  plain text only. Output validated (same keys, length bounds, no URLs added).
- Published as overlays (`docs/feed-v2.md` § 4). Extension shows them only if the user enabled
  "translate offers", always with an "automatically translated" note + "show original".
- UI strings are **not** machine translated (all four catalogues are hand-written).
