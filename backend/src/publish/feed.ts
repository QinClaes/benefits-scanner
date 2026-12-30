/** Pure builders for platform feeds, translation overlays and the index (docs/feed-v2.md). */
import {
  byteLength,
  canonicalInstant,
  type FeedHealth,
  type FeedIndex,
  type IndexHealth,
  type IndexPlatform,
  LIMITS,
  type Offer,
  type PlatformDescriptor,
  type PlatformFeed,
  parseInstant,
  SchemaError,
  type TranslatedOffer,
  type TranslationLanguage,
  type TranslationOverlay,
  validateFeed,
  validateIndex,
  validateOverlay,
} from '@benefits-scanner/schema';
import type { SourceCoverage } from '../contract.ts';
import { sha256Hex, stableStringify } from '../runner/hash.ts';

export const FEED_CONTENT_TYPE = 'application/json; charset=utf-8';
export const INDEX_CACHE_CONTROL = 'public, max-age=300, stale-while-revalidate=86400';
export const FEED_CACHE_CONTROL = 'public, max-age=3600';
export const MIN_EXTENSION_VERSION = '0.1.0';
const DAY_MS = 86_400_000;
/** Index health turns "stale" when the last success is older than 2× the platform's run interval. */
export const RUN_INTERVAL_MS: Readonly<Record<string, number>> = Object.freeze({
  benefitsatwork: 7 * DAY_MS,
  cera: 7 * DAY_MS,
  engie: DAY_MS,
  luminus: DAY_MS,
});

export const feedKey = (platformId: string): string => `v2/platforms/${platformId}.json`;
export const overlayKey = (platformId: string, language: TranslationLanguage): string =>
  `v2/translations/${platformId}.${language}.json`;
export const INDEX_KEY = 'v2/index.json';

export interface Document<T> {
  doc: T;
  body: string;
  sha256: string;
  bytes: number;
}

function serialize<T>(doc: T): Document<T> {
  const body = JSON.stringify(doc);
  return { doc, body, sha256: sha256Hex(body), bytes: byteLength(body) };
}

const ceilSecond = (ms: number): number => Math.ceil(ms / 1000) * 1000;

export interface FeedHealthInput {
  coverage: readonly Pick<SourceCoverage, 'status' | 'note'>[];
  offerCount: number;
}

export function feedHealth(input: FeedHealthInput): { status: FeedHealth; coverageGaps: string[] } {
  const gaps: string[] = [];
  let degraded = false;
  for (const entry of input.coverage) {
    if (entry.status !== 'degraded' && entry.status !== 'failed' && entry.status !== 'limited') continue;
    if (entry.status !== 'limited') degraded = true;
    const note = entry.note?.trim();
    if (note && !gaps.includes(note)) gaps.push(note.slice(0, LIMITS.text.coverageGap));
  }
  const status: FeedHealth = input.offerCount === 0 ? 'empty' : degraded ? 'degraded' : 'healthy';
  return { status, coverageGaps: gaps.slice(0, 50) };
}

/** Latest observation instant inside the offers (sources + availability checks). */
export function latestObservationMs(offers: readonly Offer[]): number | null {
  let max: number | null = null;
  for (const offer of offers) {
    for (const at of [offer.availability?.checkedAt, ...(offer.sources ?? []).map((s) => s.checkedAt)]) {
      const ms = at ? parseInstant(at) : null;
      if (ms !== null && (max === null || ms > max)) max = ms;
    }
  }
  return max;
}

export interface BuildFeedInput {
  descriptor: PlatformDescriptor;
  offers: readonly Offer[];
  coverage: readonly Pick<SourceCoverage, 'status' | 'note'>[];
  sourceCheckedAt: string | null;
  /** generatedAt of the platform's latest published snapshot (rollback floor). */
  previousGeneratedAt: string | null;
  now: Date;
}

/** Builds, validates and serialises a platform feed. Throws SchemaError when invalid. */
export function buildFeed(input: BuildFeedInput): Document<PlatformFeed> {
  const { descriptor } = input;
  if (input.offers.length > LIMITS.offersPerFeed) {
    throw new SchemaError('feed.offers', `more than ${LIMITS.offersPerFeed} offers`);
  }
  const candidates = [input.now.getTime()];
  const observed = latestObservationMs(input.offers);
  if (observed !== null) candidates.push(observed);
  const checked = input.sourceCheckedAt ? parseInstant(input.sourceCheckedAt) : null;
  if (checked !== null) candidates.push(checked);
  const previous = input.previousGeneratedAt ? parseInstant(input.previousGeneratedAt) : null;
  if (previous !== null) candidates.push(previous + 1000);
  const generatedAt = canonicalInstant(ceilSecond(Math.max(...candidates)));
  const health = feedHealth({ coverage: input.coverage, offerCount: input.offers.length });
  const sourceCheckedAt = checked !== null ? canonicalInstant(checked) : null;
  const content = { platformId: descriptor.id, generatedAt, health, sourceCheckedAt, offers: input.offers };
  const shortHash = sha256Hex(stableStringify(content)).slice(0, 12);
  const draft: PlatformFeed = {
    schemaVersion: 2,
    platformId: descriptor.id,
    snapshotId: `${descriptor.id}-${generatedAt}-${shortHash}`,
    generatedAt,
    language: 'nl',
    health: { status: health.status, sourceCheckedAt, coverageGaps: health.coverageGaps },
    offers: [...input.offers],
  };
  const doc = validateFeed(draft, descriptor.link);
  const result = serialize(doc);
  if (result.bytes > LIMITS.feedBytes) throw new SchemaError('feed', `exceeds ${LIMITS.feedBytes} bytes`);
  return result;
}

/** Validates one overlay entry in isolation; returns null when invalid. */
function validEntry(offerId: string, entry: TranslatedOffer): TranslatedOffer | null {
  try {
    const probe = validateOverlay({
      schemaVersion: 1,
      platformId: 'probe',
      language: 'en',
      sourceSnapshotId: 'probe',
      generatedAt: '2000-01-01T00:00:00Z',
      machineTranslated: true,
      model: 'probe',
      offers: { [offerId]: entry },
    });
    return probe.offers[offerId] ?? null;
  } catch {
    return null;
  }
}

export interface BuildOverlayInput {
  feed: PlatformFeed;
  language: TranslationLanguage;
  /** contentHash → translation (+ model). */
  translations: ReadonlyMap<string, { model: string; text: TranslatedOffer }>;
}

/** Overlay with entries for current offers whose contentHash is translated; null when there are none. */
export function buildOverlay(input: BuildOverlayInput): Document<TranslationOverlay> | null {
  const offers: Record<string, TranslatedOffer> = {};
  const models = new Map<string, number>();
  for (const offer of input.feed.offers) {
    const hit = input.translations.get(offer.contentHash);
    if (!hit) continue;
    const entry = validEntry(offer.id, { ...hit.text, contentHash: offer.contentHash });
    if (!entry) continue;
    offers[offer.id] = entry;
    models.set(hit.model, (models.get(hit.model) ?? 0) + 1);
  }
  if (Object.keys(offers).length === 0) return null;
  const model = [...models].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0]?.[0] ?? 'unknown';
  const doc = validateOverlay({
    schemaVersion: 1,
    platformId: input.feed.platformId,
    language: input.language,
    sourceSnapshotId: input.feed.snapshotId,
    generatedAt: input.feed.generatedAt,
    machineTranslated: true,
    model: model.slice(0, LIMITS.text.model),
    offers,
  });
  const result = serialize(doc);
  if (result.bytes > LIMITS.overlayBytes)
    throw new SchemaError('overlay', `exceeds ${LIMITS.overlayBytes} bytes`);
  return result;
}

export interface IndexEntryInput {
  descriptor: PlatformDescriptor;
  sha256: string;
  bytes: number;
  offerCount: number;
  feedHealth: FeedHealth;
  updatedAt: string;
  sourceCheckedAt: string | null;
  /** Last successful run or publish of real data (null for platforms without adapter). */
  lastSuccessAt: string | null;
  hasAdapter: boolean;
  translations: { language: TranslationLanguage; sha256: string; bytes: number }[];
}

export function indexHealth(input: IndexEntryInput, now: Date): IndexHealth {
  if (input.hasAdapter) {
    const interval = RUN_INTERVAL_MS[input.descriptor.id] ?? 7 * DAY_MS;
    const last = input.lastSuccessAt ? parseInstant(input.lastSuccessAt) : null;
    if (last === null || now.getTime() - last > 2 * interval) {
      return input.offerCount === 0 && last === null ? 'empty' : 'stale';
    }
  }
  return input.feedHealth;
}

export function buildIndex(
  entries: readonly IndexEntryInput[],
  now: Date,
  previousGeneratedAt: string | null,
): Document<FeedIndex> {
  const previous = previousGeneratedAt ? parseInstant(previousGeneratedAt) : null;
  const generatedMs = Math.max(ceilSecond(now.getTime()), previous !== null ? previous : 0);
  const platforms: IndexPlatform[] = entries.map((entry) => {
    const translations: IndexPlatform['translations'] = {};
    for (const ref of entry.translations) {
      translations[ref.language] = {
        path: `/${overlayKey(entry.descriptor.id, ref.language)}`,
        sha256: ref.sha256,
        bytes: ref.bytes,
      };
    }
    return {
      id: entry.descriptor.id,
      adapter: entry.descriptor.adapter,
      feed: `/${feedKey(entry.descriptor.id)}`,
      feedSchemaVersion: 2,
      sha256: entry.sha256,
      bytes: entry.bytes,
      offerCount: entry.offerCount,
      updatedAt: entry.updatedAt,
      sourceCheckedAt: entry.sourceCheckedAt,
      health: indexHealth(entry, now),
      translations,
      minExtensionVersion: MIN_EXTENSION_VERSION,
    };
  });
  const doc = validateIndex({ schemaVersion: 2, generatedAt: canonicalInstant(generatedMs), platforms });
  const result = serialize(doc);
  if (result.bytes > LIMITS.indexBytes) throw new SchemaError('index', `exceeds ${LIMITS.indexBytes} bytes`);
  return result;
}
