/**
 * Guards that refuse a suspicious run before anything changes (docs/scraping.md § Runner pipeline step 5).
 * All functions are pure; the runner supplies the baseline from the last good snapshot / last full run.
 */
import type { Guards } from '../contract.ts';

export const DEFAULT_GUARDS: Required<Guards> = Object.freeze({
  maxCountDrop: 0.25,
  minCategoryForEmptyCheck: 5,
  maxDomainCoverageDropPp: 15,
});

/** Merchant renames under a stable id tolerated per run before the run is refused (id shift / misparse). */
export const MAX_MERCHANT_MISMATCH_ABS = 2;
export const MAX_MERCHANT_MISMATCH_RATIO = 0.02;
/** Coverage drop is only meaningful with enough offers on both sides. */
export const MIN_OFFERS_FOR_COVERAGE = 10;

export interface GuardObservation {
  localId: string;
  merchantName: string;
  categories: readonly string[];
  /** Has ≥ 1 matching rule from scraped + curated sources (AI excluded so both runs are comparable). */
  hasDomain: boolean;
}

export interface GuardBaseline {
  /** Offer count of the last good snapshot (0 = no baseline). */
  count: number;
  /** "category:<name>" → count of the last full successful run. */
  categories: Record<string, number>;
  /** Share (0..1) of offers with a domain in the last full successful run, null when unknown. */
  domainCoverage: number | null;
  /** Merchant names of currently active offers, keyed by localId. */
  merchants: ReadonlyMap<string, string>;
}

export interface GuardFailure {
  guard: 'count_drop' | 'empty_category' | 'domain_coverage_drop' | 'duplicate_ids' | 'merchant_mismatch';
  detail: string;
}

export interface GuardInput {
  observed: readonly GuardObservation[];
  /** Category counts of this run ("category:<name>"); derived from offers when the adapter gave none. */
  categories: Record<string, number>;
  partial: boolean;
  baseline: GuardBaseline;
  config?: Guards | undefined;
}

export function categoryCounts(
  stats: Record<string, number>,
  offers: readonly { categories: readonly string[] }[],
): Record<string, number> {
  const fromStats = Object.entries(stats).filter(([key]) => key.startsWith('category:'));
  if (fromStats.length > 0) return Object.fromEntries(fromStats);
  const counts: Record<string, number> = {};
  for (const offer of offers) {
    for (const category of new Set(offer.categories)) {
      const key = `category:${category}`;
      counts[key] = (counts[key] ?? 0) + 1;
    }
  }
  return counts;
}

export function domainCoverage(observed: readonly { hasDomain: boolean }[]): number | null {
  if (observed.length === 0) return null;
  return observed.filter((offer) => offer.hasDomain).length / observed.length;
}

const nameTokens = (name: string): string[] =>
  name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length >= 2);

/** True when two merchant names look like different merchants (no shared token, no containment). */
export function differentMerchant(a: string, b: string): boolean {
  const ta = nameTokens(a);
  const tb = nameTokens(b);
  if (ta.length === 0 || tb.length === 0) return false;
  const ca = ta.join('');
  const cb = tb.join('');
  if (ca === cb || ca.includes(cb) || cb.includes(ca)) return false;
  const set = new Set(ta);
  return !tb.some((token) => set.has(token));
}

export function runGuards(input: GuardInput): GuardFailure[] {
  const config = { ...DEFAULT_GUARDS, ...stripUndefined(input.config ?? {}) };
  const failures: GuardFailure[] = [];

  const counts = new Map<string, number>();
  for (const offer of input.observed) counts.set(offer.localId, (counts.get(offer.localId) ?? 0) + 1);
  const duplicates = [...counts].filter(([, n]) => n > 1).map(([id]) => id);
  if (duplicates.length > 0) {
    failures.push({ guard: 'duplicate_ids', detail: duplicates.slice(0, 10).join(', ') });
  }

  const mismatches: string[] = [];
  for (const offer of input.observed) {
    const previous = input.baseline.merchants.get(offer.localId);
    if (previous !== undefined && differentMerchant(previous, offer.merchantName))
      mismatches.push(offer.localId);
  }
  const compared = input.observed.filter((offer) => input.baseline.merchants.has(offer.localId)).length;
  const tolerated = Math.max(MAX_MERCHANT_MISMATCH_ABS, Math.ceil(compared * MAX_MERCHANT_MISMATCH_RATIO));
  if (mismatches.length > tolerated) {
    failures.push({
      guard: 'merchant_mismatch',
      detail: `${mismatches.length} ids changed merchant (${mismatches.slice(0, 5).join(', ')})`,
    });
  }

  if (input.partial) return failures;

  const baseline = input.baseline;
  const count = new Set(input.observed.map((offer) => offer.localId)).size;
  if (baseline.count > 0) {
    const drop = (baseline.count - count) / baseline.count;
    if (drop > config.maxCountDrop) {
      failures.push({
        guard: 'count_drop',
        detail: `${count} offers vs ${baseline.count} last good (-${Math.round(drop * 100)}%)`,
      });
    }
  }

  const empty = Object.entries(baseline.categories)
    .filter(([key, n]) => key.startsWith('category:') && n >= config.minCategoryForEmptyCheck)
    .filter(([key]) => (input.categories[key] ?? 0) === 0)
    .map(([key]) => key.slice('category:'.length));
  if (empty.length > 0) failures.push({ guard: 'empty_category', detail: empty.slice(0, 10).join(', ') });

  const coverage = domainCoverage(input.observed);
  if (
    baseline.domainCoverage !== null &&
    coverage !== null &&
    baseline.count >= MIN_OFFERS_FOR_COVERAGE &&
    count >= MIN_OFFERS_FOR_COVERAGE
  ) {
    const dropPp = (baseline.domainCoverage - coverage) * 100;
    if (dropPp > config.maxDomainCoverageDropPp) {
      failures.push({
        guard: 'domain_coverage_drop',
        detail: `${Math.round(coverage * 100)}% vs ${Math.round(baseline.domainCoverage * 100)}% with a domain`,
      });
    }
  }
  return failures;
}

function stripUndefined<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as Partial<T>;
}
