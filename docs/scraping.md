# Scraping: adapter contract and runner guarantees

Each platform lives in `platforms/<id>/ingest/` and implements one adapter. The runner
(`backend/src/runner`) owns everything that isn't platform-specific.

## Adapter contract

```ts
export interface PlatformAdapter {
  id: string; // matches platform.json id
  version: string; // bump when parsing/normalisation changes → triggers reprocess
  origins: string[]; // exact HTTPS origins the transport may contact
  budgets: {
    maxRequests: number;
    maxBytes: number;
    maxDurationMs: number;
    perOrigin: { concurrency: number; minIntervalMs: number };
  };
  sources(ctx: PlanContext): SourcePlan[]; // which sources are due (uses source_schedule)
  run(ctx: RunContext): Promise<AdapterResult>; // discovery + fetch + parse + normalise
}

interface RunContext {
  http: Transport; // the ONLY network access; enforces origins/budgets/caching/archiving
  secrets: Record<string, string>; // only the keys this adapter declared
  previous: PreviousState; // last good offers (for incremental fetching), http_cache lookups
  log: Logger; // structured; never log secrets/cookies/bodies
  now: () => Temporal.Instant;
  signal: AbortSignal;
}

interface AdapterResult {
  offers: NormalizedOffer[]; // without AI domains; scraped domains carry basis "scraped"
  coverage: {
    sourceKey: string;
    status: 'ok' | 'limited' | 'degraded' | 'failed' | 'skipped';
    note?: string;
  }[];
  stats: Record<string, number>; // e.g. per-category counts
  expected?: { minOffers?: number; categories?: Record<string, number> };
}
```

Parsers are **pure functions** (`parseX(body, context) → data`) with fixture tests. Adapters must
not touch the DB, filesystem or `fetch` directly.

## Transport guarantees (`backend/src/http`)

- Origin allowlist per adapter. Redirects are **not followed** automatically; a redirect is returned
  to the adapter, which decides (e.g. B@W `302 → /login` = session lost = fail run).
- Identifiable User-Agent: `BenefitsScanner/<version> (+https://github.com/QinClaes/benefits-scanner)`,
  except where a platform needs a browser-like UA for an authenticated session (B@W login flow):
  document it in the platform doc.
- Per-origin concurrency + minimum spacing (defaults: concurrency 1, 1 000 ms), global request/byte/
  duration budgets, per-response size cap (default 4 MiB, streaming), timeouts (default 25 s).
- Retries: up to 3 with exponential backoff + jitter on network errors, 408/429/5xx; honours
  `Retry-After` (capped at 120 s). No retries on 4xx other than 408/429. 403 with a challenge page
  (`cf-mitigated`, "Just a moment", "Attention Required") → source `degraded`, no retry, **no bypass**.
- Conditional requests: `If-None-Match`/`If-Modified-Since` from `http_cache` when the adapter opts in.
- Raw archiving: every successful body is gzip-written to `/data/raw/<platform>/<runUuid>/<sha256>.gz`
  with a small JSON index (url, status, headers allowlist, fetchedAt). Cookies and auth headers are never
  stored. Pruned to the last 5 runs.
- Replay mode: `--replay=<runUuid>` serves responses from the archive so parsers can be re-run
  without new requests (used after parser fixes and in debugging).

## Runner pipeline

1. Acquire platform lease (`leases`; 30 min TTL, takeover after expiry). Not acquired → `skipped`.
2. Create `runs` row. Determine due sources (`source_schedule`). Nothing due → `skipped` (no HTTP).
3. `adapter.run()` with transport + budgets.
4. Validate every offer with `packages/schema` (`Offer` minus derived fields). Invalid offers fail the run
   (never silently dropped) unless the adapter marks them `quarantined` with a reason.
5. **Guards** (any failure → run `refused`, nothing changes):
   - offer count drop > 25 % vs last good (platform-configurable),
   - any expected category returns 0 offers when it had ≥ 5 last time,
   - field coverage drop (e.g. share of offers with ≥ 1 domain drops > 15 percentage points),
   - duplicate offer ids, or an id mapping to two different merchants.
6. Diff vs last good: added / removed / changed (by `data_json` hash). Lifecycle update (see `docs/database.md`).
7. AI enrichment for offers whose `input_hash` has no cached result (`docs/ai.md`).
8. Translation for changed `content_hash` values (`docs/ai.md` § Translation).
9. Publish platform feed + overlays + index (`backend/src/publish`). Publishing validates again, writes
   the snapshot row, uploads to R2 (feed first, then overlays, then `index.json` last), then moves the
   `last_good_snapshot_id` pointer.
10. Update `source_schedule` for successful sources only. Release the lease. On failure → alert.

Manual commands (`backend/src/cli.ts`):
`run --platform=<id> [--force] [--replay=<uuid>] [--no-upload] [--no-ai]`, `publish --all`,
`migrate`, `prune`, `ai-benchmark`, `export-feeds --out=dist/feeds`.

Implementation notes (`backend/src/runner/run.ts`, `backend/src/cli.ts`):

- Additional commands: `serve-idle` (long-running container default; no port, hourly heartbeat log,
  exits 0 on SIGTERM/SIGINT) and `status [--limit=n]` (last runs + active lease per platform).
  `run` also accepts `--trigger=schedule` (scheduled tasks); otherwise `manual`, or `replay` with `--replay`.
  `publish --all [--no-upload]`: re-validates and republishes every last-good snapshot's exact bytes,
  creates/publishes empty feeds for platforms without a snapshot, then the index.
  `export-feeds --out=<dir>` writes last-good documents + a fresh index locally (no DB change, no upload).
  `run` for a platform without an adapter republishes the index with its empty feed.
- Exit codes: 0 success/skipped, 1 failed/refused/error, 2 usage error. `run` prints `{"summary": RunSummary}`.
- Env: `process.env` plus `.env` from cwd (existing env wins; values never logged). `DATA_DIR`
  (default `./.data`; DB `$DATA_DIR/state.db`, raw `$DATA_DIR/raw`, local feeds `$DATA_DIR/feeds/v2/…` or
  `FEEDS_DIR`), `UPLOAD=r2|none` (default `none`; `--no-upload` wins), `LOG_LEVEL`.
- Lease renewal every 10 min while the run holds it. Publishing is additionally serialised by a
  `publish` lease so concurrent platform runs never write `index.json` at the same time.
- Step 4: every non-quarantined offer is assembled into the final `Offer` (id, merged matching,
  firstSeenAt, contentHash) and validated with the descriptor's link policy; invalid offers fail the run
  with `reason = "invalid_offers: <n>: <ids…>"`.
- Step 5: the count-drop, empty-category and domain-coverage guards are skipped when `result.partial`;
  duplicate-id and merchant-mismatch guards always run. Merchant mismatch tolerates
  max(2, 2 %) renamed ids (no shared name token) before refusing. Coverage compares scraped + curated
  rules only (AI excluded) and needs ≥ 10 offers on both sides. The category/coverage baseline is the
  last non-partial successful run's `stats_json`.
- Steps 7–8: AI is skipped for `skipAi`, curated `replace`, and offers whose `input_hash` already produced
  a result (`offers.ai_input_hash`). An offer absent from the enricher result keeps its previous
  AI-verified domains. AI/translation failures never fail the run. Translation runs for every published
  contentHash that is missing in any language.
- Step 9/10 ordering: offers, `source_schedule` successes and the `success` run status are committed in
  the transaction that moves `last_good_snapshot_id`, after all uploads succeeded. An upload error fails
  the run and changes nothing else.
- `RunSummary` = `{platformId, runUuid, runId, trigger, status, reason, startedAt, finishedAt, durationMs,
  dueSources, partial, counts:{total, added, removed, changed, quarantined, invalid}, requests, bytes,
  snapshotId, guardFailures:[{guard, detail}], invalidOffers:[{id, error}], ai: EnrichStats|null,
  translation: {cached, translated, failures, budgetExhausted}|null}`.
  Run statuses: `success | skipped | failed | refused`; skipped reasons `nothing_due`, `lease_held: <owner>`.

## Stability rules learned from earlier prototypes (must be honoured)

- **A failed or redirected detail fetch must never overwrite stored domains** with `[]`. Keep the previous
  observation and mark the source degraded.
- **An empty category is a failure signal**, not "no offers" (session loss, layout change, block page).
- **Offers must be able to disappear**: lifecycle with `missed_runs` instead of "active forever".
- **Publishing is atomic**: build complete documents, validate, upload, then switch pointers. Never
  serve half-written state.
- **Don't re-run AI on unchanged inputs**; cache by input hash.
- **Don't hardcode volatile platform parameters** (category IDs, storefront headers) when they can be
  discovered; keep a fallback and fail closed when discovery and fallback disagree badly.
- **Don't replay whole histories per request** (old Cera prototype replayed all responses quadratically);
  transport is plain sequential/concurrent HTTP with archives.
- Snapshots must stay well below platform limits; there's no 4 MiB DB-row limit any more, but feeds keep
  their 4 MiB cap.

## Per-platform docs

- `docs/platforms/benefitsatwork.md`
- `docs/platforms/cera.md`
- `docs/platforms/engie.md`
- `docs/platforms/luminus.md`
- `docs/platforms/energy.md` (energy platforms overview)
