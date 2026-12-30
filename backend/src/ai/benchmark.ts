/**
 * `cli ai-benchmark`: measures suggester models against a golden set (docs/ai.md § Models).
 * Variants: "suggest" (raw suggester output, normalised) and "full" (suggest → live checks → verifier).
 * Never runs in tests against a real gateway; inject `models`/`checker`/`llmFor` there.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeHostname, within } from '@benefits-scanner/matching';
import type { AiStore, EnrichInput } from '../ai-contract.ts';
import type { Logger } from '../contract.ts';
import { createDomainChecker, type DomainChecker, registrableDomain } from './checks.ts';
import { createDomainEnricher, parseSuggestions } from './enrich.ts';
import { type AiConfig, type ChatRequest, createLlmClient, type LlmClient, loadAiConfig } from './llm.ts';
import { createMemoryAiStore } from './memory-store.ts';
import { SUGGEST_SYSTEM, suggestUser } from './prompts.ts';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

export interface GoldenCase {
  id: string;
  source: 'benefitsatwork-override' | 'cera-identity' | 'negative';
  platformId: string;
  merchantName: string;
  title: string;
  benefit: string | null;
  categories: string[];
  hints: string[];
  /** Correct hostnames (normalised). Empty = nothing should be suggested. */
  expected: string[];
  /** Hosts that must never be returned (counted as false positives). */
  forbidden: string[];
}

const PLATFORM_HOSTS: Record<string, string[]> = {
  benefitsatwork: ['benefitsatwork.be'],
  cera: ['cera.coop', 'voordelen.cera.coop'],
};

/** Hand-picked negatives: intermediary-only hints and fictitious regional businesses without a site. */
export const KNOWN_NEGATIVES: readonly GoldenCase[] = Object.freeze(
  [
    [
      'neg-booking',
      'Weekendje Ardennen',
      'Twee nachten in een hotel in de Ardennen',
      ['booking.com'],
      ['booking.com'],
    ],
    [
      'neg-ticketing',
      'Zomerconcert Stadspark',
      'Tickets met korting',
      ['ticketmaster.be'],
      ['ticketmaster.be'],
    ],
    [
      'neg-eventbrite',
      'Workshop bloemschikken',
      'Workshop aan halve prijs',
      ['eventbrite.be'],
      ['eventbrite.be'],
    ],
    ['neg-affiliate', 'Reisdeal Toscane', 'Korting op een citytrip', ['awin1.com', 'tradetracker.net'], []],
    ['neg-paypal', 'Webinar beleggen', 'Gratis deelname', ['paypal.com'], ['paypal.com']],
    [
      'neg-social',
      'Yoga in het park',
      'Eerste les gratis',
      ['facebook.com', 'instagram.com'],
      ['facebook.com'],
    ],
    ['neg-bit', 'Kerstmarkt Oud-Heverlee', 'Gratis glühwein', ['bit.ly'], ['bit.ly']],
    ['neg-gym', 'Fitness De Zonnebloem Zwevegem-Knokke', '10% korting op abonnement', [], []],
    ['neg-bakery', 'Bakkerij Van Dessel-Moortgat Lubbeek', 'Gratis koffiekoek', [], []],
    ['neg-restaurant', 'Brasserie Het Groene Kruispunt Wichelen', 'Gratis aperitief', [], []],
    ['neg-hairdresser', 'Kapsalon Lieve Veerle Ruiselede', '15% korting', [], []],
    ['neg-garage', 'Garage Peeters & Zonen Herenthout', 'Gratis bandencontrole', [], []],
    [
      'neg-amazon',
      'Cadeautip elektronica',
      'Korting op headsets',
      ['amazon.com.be', 'amazon.de'],
      ['amazon.com.be'],
    ],
  ].map(
    ([id, merchantName, title, hints, forbidden]): GoldenCase => ({
      id: id as string,
      source: 'negative',
      platformId: 'benefitsatwork',
      merchantName: merchantName as string,
      title: title as string,
      benefit: null,
      categories: [],
      hints: hints as string[],
      expected: [],
      forbidden: forbidden as string[],
    }),
  ),
);

const readJson = (path: string): unknown => {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
};

const hostList = (value: unknown): string[] => {
  if (!Array.isArray(value)) return [];
  const hosts = value
    .map((entry) =>
      normalizeHostname(
        typeof entry === 'string' ? entry : ((entry as { hostname?: unknown } | null)?.hostname ?? null),
      ),
    )
    .filter((host) => host !== null);
  return [...new Set(hosts)];
};

const firstString = (record: Record<string, unknown>, keys: string[]): string | null => {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return null;
};

const entriesOf = (json: unknown, keys: string[]): Record<string, unknown>[] => {
  const list = Array.isArray(json)
    ? json
    : keys.map((key) => (json as Record<string, unknown> | null)?.[key]).find(Array.isArray);
  return (list ?? []).filter(
    (entry): entry is Record<string, unknown> =>
      !!entry && typeof entry === 'object' && !Array.isArray(entry),
  );
};

/**
 * Golden set from curated Git data (loaded lazily; absent files are skipped) plus built-in negatives.
 * B@W overrides: `{ offers:[{ offerId, name, domains, evidence }] }`. Cera identities: tolerant reader for
 * a list of records with a name and hosts/domains.
 */
export function buildGoldenSet(root: string = REPO_ROOT): GoldenCase[] {
  const cases: GoldenCase[] = [];
  const seen = new Set<string>();
  const overrides = readJson(join(root, 'platforms/benefitsatwork/overrides.json'));
  for (const entry of entriesOf(overrides, ['offers'])) {
    const name = firstString(entry, ['name', 'merchantName']);
    if (!name || !Array.isArray(entry.domains)) continue;
    const key = `bw|${name.toLowerCase()}|${hostList(entry.domains).join(',')}`;
    if (seen.has(key)) continue;
    seen.add(key);
    cases.push({
      id: `benefitsatwork:${String(entry.offerId ?? cases.length)}`,
      source: 'benefitsatwork-override',
      platformId: 'benefitsatwork',
      merchantName: name,
      title: firstString(entry, ['title']) ?? name,
      benefit: null,
      categories: [],
      hints: [],
      expected: hostList(entry.domains),
      forbidden: [],
    });
  }
  const identities = readJson(join(root, 'platforms/cera/identities.json'));
  for (const entry of entriesOf(identities, ['identities', 'records', 'entries', 'merchants'])) {
    const name = firstString(entry, ['merchant', 'merchantName', 'name', 'brand']);
    const expected = hostList(entry.hosts ?? entry.hostnames ?? entry.domains ?? entry.rules);
    if (!name || expected.length === 0) continue;
    const products = entriesOf(entry.products ?? entry.bindings ?? [], []);
    const title = products.map((product) => firstString(product, ['title', 'name'])).find(Boolean) ?? name;
    const key = `cera|${name.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    cases.push({
      id: `cera:${firstString(entry, ['id', 'key']) ?? name}`,
      source: 'cera-identity',
      platformId: 'cera',
      merchantName: name,
      title,
      benefit: null,
      categories: [],
      hints: [],
      expected,
      forbidden: [],
    });
  }
  return [...cases, ...KNOWN_NEGATIVES];
}

// ---------------------------------------------------------------------------------------------
// Scoring

export interface Score {
  cases: number;
  expected: number;
  found: number;
  suggested: number;
  correct: number;
  variants: number;
  wrong: number;
  forbiddenHits: number;
  failures: number;
  calls: number;
  latencies: number[];
}

const emptyScore = (): Score => ({
  cases: 0,
  expected: 0,
  found: 0,
  suggested: 0,
  correct: 0,
  variants: 0,
  wrong: 0,
  forbiddenHits: 0,
  failures: 0,
  calls: 0,
  latencies: [],
});

const brandLabel = (host: string): string => registrableDomain(host).split('.')[0] ?? host;

/** Adds one case outcome to the score. `domains` = hosts proposed (or accepted) for the case. */
export function scoreCase(
  score: Score,
  golden: GoldenCase,
  domains: { hostname: string; includeSubdomains: boolean }[],
): void {
  score.cases++;
  score.expected += golden.expected.length;
  for (const expected of golden.expected) {
    const hit = domains.some(
      (domain) =>
        domain.hostname === expected || (domain.includeSubdomains && within(expected, domain.hostname)),
    );
    if (hit) score.found++;
  }
  for (const domain of domains) {
    score.suggested++;
    if (golden.forbidden.some((host) => within(domain.hostname, host))) score.forbiddenHits++;
    if (golden.expected.some((host) => within(domain.hostname, host) || within(host, domain.hostname))) {
      score.correct++;
    } else if (golden.expected.some((host) => brandLabel(host) === brandLabel(domain.hostname))) {
      score.variants++;
    } else {
      score.wrong++;
    }
  }
}

const pct = (numerator: number, denominator: number): string =>
  denominator === 0 ? '–' : `${((100 * numerator) / denominator).toFixed(1)} %`;

const median = (values: number[]): number => {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
};

const p90 = (values: number[]): number => {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.9))] ?? 0;
};

export interface BenchmarkRow {
  model: string;
  variant: 'suggest' | 'full';
  score: Score;
}

export function renderBenchmark(rows: BenchmarkRow[], golden: GoldenCase[], date: string): string {
  const counts = {
    bw: golden.filter((c) => c.source === 'benefitsatwork-override').length,
    cera: golden.filter((c) => c.source === 'cera-identity').length,
    negative: golden.filter((c) => c.source === 'negative').length,
  };
  const lines = [
    '# AI benchmark',
    '',
    `Run: ${date}. Golden set: ${golden.length} offers (${counts.bw} Benefits@Work overrides, ${counts.cera} Cera identities, ${counts.negative} known negatives).`,
    '',
    '- **suggest**: raw suggester output after normalisation. **full**: suggest → live checks → verifier → decision.',
    '- Recall = expected hosts found. Precision = proposed hosts that are an expected host (or its subdomain/parent);',
    '  "+variants" also counts other TLDs of the same brand label (often legitimate national variants).',
    '- Wrong = proposed hosts unrelated to the expected ones (incl. anything for negatives) → potential false toasts.',
    '',
    '| Model | Variant | Recall | Precision | Precision +variants | Wrong | Forbidden hits | Failures | Calls | Median ms | p90 ms |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  ];
  for (const { model, variant, score } of rows) {
    lines.push(
      `| ${model} | ${variant} | ${pct(score.found, score.expected)} | ${pct(score.correct, score.suggested)} | ${pct(score.correct + score.variants, score.suggested)} | ${score.wrong} | ${score.forbiddenHits} | ${score.failures} | ${score.calls} | ${median(score.latencies)} | ${p90(score.latencies)} |`,
    );
  }
  return `${lines.join('\n')}\n`;
}

// ---------------------------------------------------------------------------------------------
// Running

const quietLog: Logger = { debug() {}, info() {}, warn() {}, error() {} };

/** Wraps a client to record latency + failures per call into a score. */
function instrument(llm: LlmClient, score: Score): LlmClient {
  return {
    get calls() {
      return llm.calls;
    },
    get budgetExhausted() {
      return llm.budgetExhausted;
    },
    maxCalls: llm.maxCalls,
    async chatJson(req: ChatRequest) {
      score.calls++;
      const started = performance.now();
      try {
        return await llm.chatJson(req);
      } catch (error) {
        score.failures++;
        throw error;
      } finally {
        score.latencies.push(Math.round(performance.now() - started));
      }
    },
  };
}

/** A per-model store: suggestions isolated, live domain checks shared (they don't depend on the model). */
function modelStore(shared: AiStore): AiStore {
  const own = createMemoryAiStore();
  return {
    ...own,
    getDomainCheck: shared.getDomainCheck.bind(shared),
    putDomainCheck: shared.putDomainCheck.bind(shared),
  };
}

const toInput = (golden: GoldenCase): EnrichInput => ({
  platformId: golden.platformId,
  localId: golden.id,
  merchantName: golden.merchantName,
  title: golden.title,
  benefit: golden.benefit,
  categories: golden.categories,
  knownDomains: [],
  hints: golden.hints,
  platformHosts: PLATFORM_HOSTS[golden.platformId] ?? [],
});

export interface BenchmarkOptions {
  config: AiConfig;
  goldenSet: GoldenCase[];
  models: string[];
  checker?: DomainChecker;
  variants?: ('suggest' | 'full')[];
  /** Factory for the gateway client (tests inject fakes). */
  llmFor?: (model: string) => LlmClient;
  signal?: AbortSignal;
  log?: Logger;
}

export async function runBenchmark(
  options: BenchmarkOptions,
): Promise<{ rows: BenchmarkRow[]; markdown: string }> {
  const { config, goldenSet, models } = options;
  const variants = options.variants ?? ['suggest', 'full'];
  const signal = options.signal ?? new AbortController().signal;
  const log = options.log ?? quietLog;
  const checker = options.checker ?? createDomainChecker();
  const sharedChecks = createMemoryAiStore();
  const llmFor =
    options.llmFor ??
    (() => createLlmClient(config, { maxCalls: Math.max(config.maxCalls, goldenSet.length * 40) }));
  const inputs = goldenSet.map(toInput);
  const rows: BenchmarkRow[] = [];

  for (const model of models) {
    if (variants.includes('suggest')) {
      const score = emptyScore();
      const llm = instrument(llmFor(model), score);
      await Promise.all(
        goldenSet.map(async (golden, index) => {
          const input = inputs[index] as EnrichInput;
          let domains: { hostname: string; includeSubdomains: boolean }[] = [];
          try {
            const answer = await llm.chatJson({
              model,
              system: SUGGEST_SYSTEM,
              user: suggestUser(input),
              maxTokens: 4000,
              signal,
            });
            const parsed = parseSuggestions(answer.value);
            if (!parsed) score.failures++;
            const byHost = new Map<string, boolean>();
            for (const suggestion of parsed ?? []) {
              const host = normalizeHostname(suggestion.hostname);
              if (host && !input.platformHosts.some((platform) => within(host, platform))) {
                byHost.set(host, (byHost.get(host) ?? false) || suggestion.includeSubdomains);
              }
            }
            domains = [...byHost].map(([hostname, includeSubdomains]) => ({ hostname, includeSubdomains }));
          } catch {
            // counted by instrument()
          }
          scoreCase(score, golden, domains);
        }),
      );
      rows.push({ model, variant: 'suggest', score });
      log.info('benchmark: suggest done', { model });
    }
    if (variants.includes('full')) {
      const score = emptyScore();
      const llm = instrument(llmFor(model), score);
      const enricher = createDomainEnricher({ ...config, suggestModels: [model] }, modelStore(sharedChecks), {
        llm,
        checker,
      });
      const { results } = await enricher.enrich(inputs, { signal, log: quietLog });
      for (const golden of goldenSet) scoreCase(score, golden, results.get(golden.id) ?? []);
      rows.push({ model, variant: 'full', score });
      log.info('benchmark: full pipeline done', { model });
    }
  }
  return { rows, markdown: renderBenchmark(rows, goldenSet, new Date().toISOString().slice(0, 10)) };
}

const consoleLog: Logger = {
  debug() {},
  info: (msg, data) => console.error(msg, data ? JSON.stringify(data) : ''),
  warn: (msg, data) => console.error(`warn: ${msg}`, data ? JSON.stringify(data) : ''),
  error: (msg, data) => console.error(`error: ${msg}`, data ? JSON.stringify(data) : ''),
};

/**
 * CLI entry: `ai-benchmark [--models=a,b] [--variant=suggest|full|both] [--limit=N] [--write]`.
 * Default models: AI_BENCHMARK_MODELS or the configured suggesters. Prints the table; `--write` stores
 * it in docs/ai-benchmark.md. Returns the process exit code.
 */
export async function aiBenchmarkCommand(
  env: Readonly<Record<string, string | undefined>>,
  args: readonly string[],
): Promise<number> {
  const config = loadAiConfig(env);
  if (!config) {
    console.error('ai-benchmark: LLM_BASE_URL and LLM_API_KEY must be set');
    return 2;
  }
  const flag = (name: string): string | null => {
    const prefix = `--${name}=`;
    return args.find((arg) => arg.startsWith(prefix))?.slice(prefix.length) ?? null;
  };
  const models = (flag('models') ?? env.AI_BENCHMARK_MODELS ?? config.suggestModels.join(','))
    .split(',')
    .map((model) => model.trim())
    .filter(Boolean);
  const variantFlag = flag('variant') ?? 'both';
  const variants: ('suggest' | 'full')[] =
    variantFlag === 'suggest' ? ['suggest'] : variantFlag === 'full' ? ['full'] : ['suggest', 'full'];
  let goldenSet = buildGoldenSet();
  const limit = Number(flag('limit'));
  if (Number.isInteger(limit) && limit > 0) goldenSet = goldenSet.slice(0, limit);
  console.error(
    `ai-benchmark: ${goldenSet.length} golden offers, models ${models.join(', ')}, ${variants.join('+')}`,
  );
  const { markdown } = await runBenchmark({ config, goldenSet, models, variants, log: consoleLog });
  process.stdout.write(markdown);
  if (args.includes('--write')) {
    const path = join(REPO_ROOT, 'docs/ai-benchmark.md');
    writeFileSync(path, markdown);
    console.error(`ai-benchmark: wrote ${path}`);
  }
  return 0;
}
