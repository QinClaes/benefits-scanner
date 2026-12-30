/**
 * Engie ingest adapter (docs/platforms/engie.md).
 *
 * Source: the public, signed-out overview page `https://www.engie.be/nl/voordelen/`, which embeds every
 * deal as JSON (one request per run). Deal detail routes are client-side only, so there are no detail
 * fetches. Ordering happens on Engie's Edenred platform after login (customers only); that surface is
 * never fetched and reported as a `limited` coverage gap.
 */
import {
  AdapterError,
  type AdapterResult,
  type Budgets,
  type PlanContext,
  type PlatformAdapter,
  type RunContext,
  type ScrapedOffer,
  type ScrapedOfferData,
  type SourceCoverage,
  TransportError,
} from '@benefits-scanner/backend/contract';
import { brusselsDate, canonicalInstant, LIMITS, validateOffer } from '@benefits-scanner/schema';
import { clip, normalizeDeal, visibility } from './normalize.ts';
import { type Deal, hasContent, type Malformed, type Overview, parseOverview } from './parse.ts';
import { dueSources, SOURCE_KEY } from './schedule.ts';
import { ORIGIN, OVERVIEW_URL } from './urls.ts';

export const PLATFORM_ID = 'engie';
export const ADAPTER_VERSION = '1.0.0';
export const ORIGINS = Object.freeze([ORIGIN]);
const LINK_POLICY = { kind: 'absolute' as const, allowedOrigins: [ORIGIN] };
const STATE_VERSION = 1;
const HTML_BYTES = 8 * 1024 * 1024;

const BUDGETS: Budgets = {
  maxRequests: 5,
  maxBytes: 16 * 1024 * 1024,
  maxDurationMs: 3 * 60_000,
  perOrigin: { concurrency: 1, minIntervalMs: 1000 },
};

/**
 * Imperva/Incapsula block or JS-challenge pages (never bypassed). Normal pages also load
 * `/_Incapsula_Resource`, so the markers only count when the deal data is missing.
 */
const IMPERVA_MARKERS = /_Incapsula_Resource|Incapsula incident ID|Request unsuccessful\. Incapsula/i;

export const NOTES = Object.freeze({
  edenred:
    'Bestellen gebeurt op het Edenred-platform van ENGIE na aanmelding als klant; dat platform wordt niet gelezen, dus prijzen, voorraad en beschikbaarheid daar blijven onbevestigd.',
  overviewBlocked:
    'De voordelenpagina van ENGIE was niet bereikbaar vanaf de server; de laatst bekende voordelen blijven getoond.',
  overviewUnavailable:
    'De voordelenpagina van ENGIE kon niet worden gelezen; de laatst bekende voordelen blijven getoond.',
  malformed: (count: number) =>
    count === 1
      ? 'Eén voordeel op de ENGIE-pagina kon niet worden gelezen en ontbreekt in deze lijst.'
      : `${count} voordelen op de ENGIE-pagina konden niet worden gelezen en ontbreken in deze lijst.`,
});

export const localIdOf = (slug: string): string => `deal:${slug.toLowerCase()}`;

const rethrowFatal = (error: unknown): void => {
  if (error instanceof AdapterError) throw error;
  if (error instanceof TransportError && (error.kind === 'budget' || error.kind === 'aborted')) throw error;
};

/** Validate against the feed schema exactly as the runner will; failures are quarantined, not thrown. */
function schemaError(localId: string, data: ScrapedOfferData): string | null {
  try {
    validateOffer(
      {
        id: `${PLATFORM_ID}:${localId}`,
        ...data,
        matching: [],
        firstSeenAt: '2026-01-01T00:00:00Z',
        contentHash: '0'.repeat(64),
      },
      'offer',
      { platformId: PLATFORM_ID, link: LINK_POLICY },
    );
    return null;
  } catch (error) {
    return `Ongeldig volgens het feedschema: ${(error as Error).message}`.slice(0, 500);
  }
}

/** Placeholder data for a quarantined entry (never published; keeps the runner's bookkeeping typed). */
function placeholder(slug: string): ScrapedOfferData {
  return {
    merchant: { name: slug, logoUrl: null },
    title: slug,
    benefit: null,
    summary: null,
    type: 'other',
    categories: [],
    link: { kind: 'absolute', url: OVERVIEW_URL },
  };
}

export function toOffer(deal: Deal): ScrapedOffer {
  const localId = localIdOf(deal.slug);
  let normalized: ReturnType<typeof normalizeDeal>;
  try {
    normalized = normalizeDeal(deal);
  } catch (error) {
    return {
      localId,
      data: placeholder(deal.slug),
      scrapedDomains: [],
      quarantined: `Voordeel kon niet worden genormaliseerd: ${(error as Error).message}`.slice(0, 500),
    };
  }
  const offer: ScrapedOffer = {
    localId,
    data: normalized.data,
    scrapedDomains: normalized.scrapedDomains,
    adapterState: { v: STATE_VERSION, slug: deal.slug, category: deal.category.key },
  };
  if (normalized.aiHints.length) offer.aiHints = normalized.aiHints;
  const invalid = schemaError(localId, normalized.data);
  if (invalid) offer.quarantined = invalid;
  return offer;
}

function quarantinedEntry(entry: Malformed & { slug: string }): ScrapedOffer {
  return {
    localId: localIdOf(entry.slug),
    data: placeholder(entry.slug),
    scrapedDomains: [],
    quarantined: clip(`Onvolledig voordeel in de bron: ${entry.reason}`, 500),
  };
}

export interface Built {
  offers: ScrapedOffer[];
  stats: Record<string, number>;
  malformed: number;
}

/** Overview → offers as the site shows them (disabled and ended deals dropped), plus stats. Pure. */
export function buildOffers(overview: Overview, now: number): Built {
  const filtered = { disabled: 0, expired: 0, invalid_end: 0 };
  let notYetStarted = 0;
  const categories: Record<string, number> = {};
  const offers: ScrapedOffer[] = [];
  const today = brusselsDate(now);
  for (const deal of overview.deals) {
    const state = visibility(deal, now);
    if (state !== 'visible') {
      filtered[state]++;
      continue;
    }
    const offer = toOffer(deal);
    if (!offer.quarantined) {
      const key = `category:${clip(deal.category.label, LIMITS.text.category)}`;
      categories[key] = (categories[key] ?? 0) + 1;
      const start = offer.data.ordering?.startDate;
      if (start && start > today) notYetStarted++;
    }
    offers.push(offer);
  }
  const quarantinable = overview.malformed.filter((m): m is Malformed & { slug: string } => m.slug !== null);
  for (const entry of quarantinable) offers.push(quarantinedEntry(entry));
  offers.sort((a, b) => a.localId.localeCompare(b.localId));
  const published = offers.filter((o) => !o.quarantined);
  const quarantined = offers.length - published.length;
  const stats: Record<string, number> = {
    entries: overview.entries,
    duplicates: overview.duplicates.length,
    filtered_disabled: filtered.disabled,
    filtered_expired: filtered.expired,
    filtered_invalid_end: filtered.invalid_end,
    not_yet_started: notYetStarted,
    ...categories,
    // What the site shows: valid, enabled, not ended (malformed entries included).
    expected: overview.deals.length - filtered.disabled - filtered.expired - filtered.invalid_end,
    offers: published.length,
    quarantined,
    malformed_quarantined: quarantinable.length,
    malformed_skipped: overview.malformed.length - quarantinable.length,
    with_scraped_domain: published.filter((o) => o.scrapedDomains.length > 0).length,
    with_ai_hints: published.filter((o) => o.aiHints?.length).length,
  };
  // Unreadable source entries (skipped or quarantined) plus deals that failed the feed schema.
  return { offers, stats, malformed: overview.malformed.length + quarantined - quarantinable.length };
}

// ---------------------------------------------------------------------------------------------
// Adapter

export function sources(ctx: PlanContext): string[] {
  return dueSources(ctx);
}

type Fetched = { body: string; checkedAt: string } | { failed: SourceCoverage };

async function fetchOverview(ctx: RunContext): Promise<Fetched> {
  try {
    const response = await ctx.http.request({
      url: OVERVIEW_URL,
      headers: { Accept: 'text/html', 'Accept-Language': 'nl-BE,nl;q=0.9' },
      maxBytes: HTML_BYTES,
      label: SOURCE_KEY,
    });
    const blockPage = !hasContent(response.body) && IMPERVA_MARKERS.test(response.body);
    if (response.challenge || response.status === 403 || blockPage) {
      ctx.log.warn('engie: overview blocked', { status: response.status });
      return { failed: { sourceKey: SOURCE_KEY, status: 'failed', note: NOTES.overviewBlocked } };
    }
    if (response.status !== 200) throw new Error(`HTTP ${response.status}`);
    return { body: response.body, checkedAt: canonicalInstant(ctx.now().getTime()) };
  } catch (error) {
    rethrowFatal(error);
    ctx.log.warn('engie: overview unreadable', { error: (error as Error).message });
    return { failed: { sourceKey: SOURCE_KEY, status: 'failed', note: NOTES.overviewUnavailable } };
  }
}

export async function run(ctx: RunContext): Promise<AdapterResult> {
  if (!ctx.dueSources.includes(SOURCE_KEY)) {
    return {
      offers: [],
      coverage: [{ sourceKey: SOURCE_KEY, status: 'skipped' }],
      stats: {},
      partial: true,
    };
  }
  const edenred: SourceCoverage = { sourceKey: 'edenred', status: 'limited', note: NOTES.edenred };
  const fetched = await fetchOverview(ctx);
  if ('failed' in fetched) {
    // Unreachable page: nothing was inventoried. Without a previous inventory there is nothing to keep.
    if (ctx.previous.offers.size === 0) {
      throw new AdapterError('overview_unavailable', fetched.failed.note ?? 'Overview unavailable');
    }
    // Partial: the runner keeps every stored offer (and its domains) unchanged and reports the gap.
    return {
      offers: [],
      coverage: [fetched.failed, edenred],
      stats: { requests: ctx.http.usage.requests },
      partial: true,
    };
  }
  // A page without the embedded data is a redesign, not a block: fail loudly, keep the last good feed.
  const overview = parseOverview(fetched.body);
  const built = buildOffers(overview, ctx.now().getTime());
  if (built.stats.offers === 0)
    throw new AdapterError('no_deals', 'No publishable deals on the overview page');
  const coverage: SourceCoverage = built.malformed
    ? { sourceKey: SOURCE_KEY, status: 'degraded', note: NOTES.malformed(built.malformed) }
    : { sourceKey: SOURCE_KEY, status: 'ok' };
  if (built.malformed) ctx.log.warn('engie: malformed deals', { count: built.malformed });
  const stats = { ...built.stats, requests: ctx.http.usage.requests };
  ctx.log.info('engie: run assembled', { offers: built.stats.offers, entries: overview.entries });
  return { offers: built.offers, coverage: [coverage, edenred], stats, sourceCheckedAt: fetched.checkedAt };
}

export const adapter: PlatformAdapter = {
  id: PLATFORM_ID,
  version: ADAPTER_VERSION,
  origins: [...ORIGINS],
  budgets: BUDGETS,
  guards: { maxCountDrop: 0.25, minCategoryForEmptyCheck: 5, maxDomainCoverageDropPp: 15 },
  secrets: [],
  sources,
  run,
};

export default adapter;
