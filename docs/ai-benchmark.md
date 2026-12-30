# AI benchmark

Run: 2026-12-30. Golden set: 166 offers (49 Benefits@Work overrides, 104 Cera identities, 13 known negatives).

- **suggest**: raw suggester output after normalisation. **full**: suggest → live checks → verifier → decision.
- Recall = expected hosts found. Precision = proposed hosts that are an expected host (or its subdomain/parent);
  "+variants" also counts other TLDs of the same brand label (often legitimate national variants).
- Wrong = proposed hosts unrelated to the expected ones (incl. anything for negatives) → potential false toasts.

| Model             | Variant | Recall | Precision | Precision +variants | Wrong | Forbidden hits | Failures | Calls | Median ms | p90 ms |
| ----------------- | ------- | ------ | --------- | ------------------- | ----- | -------------- | -------- | ----- | --------- | ------ |
| claude-sonnet-5-5 | suggest | 60.5 % | 51.4 %    | 81.7 %              | 38    | 0              | 1        | 166   | 54428     | 99017  |
| gemini-3.7-flash  | suggest | 79.1 % | 57.7 %    | 82.0 %              | 43    | 0              | 0        | 166   | 79086     | 151420 |

Full pipeline, first 60 golden offers (`ai-benchmark --variant=full --limit=60`):

| Model             | Variant | Recall | Precision | Precision +variants | Wrong | Forbidden hits | Failures | Calls | Median ms | p90 ms |
| ----------------- | ------- | ------ | --------- | ------------------- | ----- | -------------- | -------- | ----- | --------- | ------ |
| claude-sonnet-5-5 | full    | 50.7 % | 79.6 %    | 92.6 %              | 4     | 0              | 0        | 135   | 1351      | 2350   |
| gemini-3.7-flash  | full    | 64.0 % | 80.6 %    | 91.9 %              | 5     | 0              | 0        | 142   | 361       | 1711   |

Suggest latencies include queueing behind the shared concurrency pool (all cases start at once); the
full-pipeline per-call latencies are the realistic ones.

## Decision

Keep both suggesters (`claude-sonnet-5-5` + `gemini-3.7-flash`) with `claude-haiku-5-5` as verifier.
The two suggesters find different hosts, so their union maximises recall ("never miss a deal"), and the
live checks + verifier remove most of the noise (raw precision ~55 % → ~80 % after verification, ~92 %
counting national TLD variants of the same brand). Remaining "wrong" hosts are mostly related brand sites
that the golden set does not list. Scraped and reviewed domains always take precedence over AI hosts.
