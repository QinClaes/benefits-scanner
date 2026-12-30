/**
 * Luminus ingest adapter (docs/platforms/luminus.md).
 *
 * Source: the public Dutch residential Extras overview (`https://www.luminus.be/nl/prive/extras/`). Its
 * server-rendered Next.js flight data embeds the full Sanity document of every deal, so one page request
 * (plus robots.txt) covers the whole programme; detail pages add nothing and are not fetched. Codes,
 * voucher files and the Extras partner webshop are behind the My Luminus login and are never accessed.
 */
import {
  AdapterError,
  type AdapterResult,
  type Budgets,
  type PlanContext,
  type PlatformAdapter,
  type RunContext,
  type ScrapedOffer,
  type SourceCoverage,
  TransportError,
} from '@benefits-scanner/backend/contract';
import { canonicalInstant, validateOffer } from '@benefits-scanner/schema';
import { type NormalizedDeal, normalizeItem } from './normalize.ts';
import { OverviewError, parseOverview } from './parse.ts';
import { robotsAllows } from './robots.ts';
import { brusselsDate, dueSources, SOURCE_KEY } from './schedule.ts';
import { ORIGIN, OVERVIEW_PATH, OVERVIEW_URL, ROBOTS_URL } from './urls.ts';

export const PLATFORM_ID = 'luminus';
export const ADAPTER_VERSION = '1.0.0';
export const ORIGINS = Object.freeze([ORIGIN]);
const LINK_POLICY = { kind: 'absolute' as const, allowedOrigins: [ORIGIN] };
const STATE_VERSION = 1;
const ROBOTS_AGENT = 'BenefitsScanner';
const HTML_BYTES = 8 * 1024 * 1024;
const MAX_AI_HINTS = 20;

const BUDGETS: Budgets = {
  maxRequests: 6,
  maxBytes: 16 * 1024 * 1024,
  maxDurationMs: 10 * 60_000,
  perOrigin: { concurrency: 1, minIntervalMs: 1000 },
};

/** Coverage key for the login-gated surfaces (codes, vouchers, Extras webshop); never fetched. */
export const LOGIN_KEY = 'myluminus';

export const NOTES = Object.freeze({
  login:
    'Kortingscodes, vouchers en de Luminus Extras-webshop zijn alleen bereikbaar na inloggen op My Luminus; die worden niet gecontroleerd en beschikbaarheid blijft onbevestigd.',
});

/** Persisted per offer: the Sanity document identity of the last observation. */
export interface LuminusState {
  v: typeof STATE_VERSION;
  slug: string;
  sanityId?: string;
  rev?: string;
  updatedAt?: string;
}

export function sources(ctx: PlanContext): string[] {
  return dueSources(ctx);
}

const rethrowFatal = (error: unknown): void => {
  if (error instanceof AdapterError) throw error;
  if (error instanceof TransportError && (error.kind === 'budget' || error.kind === 'aborted')) throw error;
};

/** Normalised deal → contract offer (schema-checked here so a bad deal is quarantined, not fatal). */
export function toOffer(deal: NormalizedDeal): ScrapedOffer {
  const state: LuminusState = { v: STATE_VERSION, slug: deal.slug };
  if (deal.sanity.id) state.sanityId = deal.sanity.id;
  if (deal.sanity.rev) state.rev = deal.sanity.rev;
  if (deal.sanity.updatedAt) state.updatedAt = deal.sanity.updatedAt;
  const offer: ScrapedOffer = {
    localId: deal.localId,
    data: deal.data,
    scrapedDomains: deal.scrapedDomains,
    adapterState: { ...state },
  };
  if (deal.aiHints.length) offer.aiHints = deal.aiHints.slice(0, MAX_AI_HINTS);
  if (deal.quarantined) {
    offer.quarantined = deal.quarantined;
    return offer;
  }
  try {
    validateOffer(
      {
        id: `${PLATFORM_ID}:${deal.localId}`,
        ...deal.data,
        matching: [],
        firstSeenAt: '2026-01-01T00:00:00Z',
        contentHash: '0'.repeat(64),
      },
      'offer',
      { platformId: PLATFORM_ID, link: LINK_POLICY },
    );
  } catch (error) {
    offer.quarantined = `Ongeldig volgens het feedschema: ${(error as Error).message}`.slice(0, 500);
  }
  return offer;
}

async function checkRobots(ctx: RunContext): Promise<void> {
  let response: Awaited<ReturnType<RunContext['http']['request']>>;
  try {
    response = await ctx.http.request({
      url: ROBOTS_URL,
      headers: { Accept: 'text/plain' },
      conditional: true,
      label: 'robots',
    });
  } catch (error) {
    rethrowFatal(error);
    throw new AdapterError('robots_unavailable', `robots.txt unreadable: ${(error as Error).message}`);
  }
  // RFC 9309: 4xx = no rules; anything else that is not a readable 200 = assume disallowed.
  if (response.status >= 400 && response.status < 500 && !response.challenge) return;
  if (response.challenge || response.status !== 200) {
    throw new AdapterError('robots_unavailable', `robots.txt answered HTTP ${response.status}`);
  }
  if (!robotsAllows(response.body, ROBOTS_AGENT, OVERVIEW_PATH)) {
    throw new AdapterError('robots_disallowed', `robots.txt disallows ${OVERVIEW_PATH}`);
  }
}

export async function run(ctx: RunContext): Promise<AdapterResult> {
  const coverage: SourceCoverage[] = [
    { sourceKey: SOURCE_KEY, status: 'skipped' },
    { sourceKey: LOGIN_KEY, status: 'limited', note: NOTES.login },
  ];
  if (!ctx.dueSources.includes(SOURCE_KEY)) {
    return { offers: [], coverage: coverage.slice(0, 1), stats: {}, partial: true };
  }
  await checkRobots(ctx);

  const response = await ctx.http.request({
    url: OVERVIEW_URL,
    headers: { Accept: 'text/html' },
    maxBytes: HTML_BYTES,
    label: 'overview',
  });
  if (response.challenge) {
    throw new AdapterError('challenge', 'Overview answered with a bot challenge; not bypassed');
  }
  if (response.status !== 200)
    throw new AdapterError('http_status', `Overview answered HTTP ${response.status}`);
  const checkedAt = canonicalInstant(ctx.now().getTime());

  let overview: ReturnType<typeof parseOverview>;
  try {
    overview = parseOverview(response.body);
  } catch (error) {
    if (error instanceof OverviewError) throw new AdapterError(error.reason, error.message);
    throw new AdapterError('unparseable_overview', `Overview cannot be parsed: ${(error as Error).message}`);
  }
  if (overview.items.length === 0) throw new AdapterError('empty_overview', 'Overview lists no deals');
  if (overview.listedCount !== null && overview.items.length < overview.listedCount) {
    throw new AdapterError(
      'incomplete_overview',
      `Overview data has ${overview.items.length} deals, the page lists ${overview.listedCount}`,
    );
  }

  const today = brusselsDate(ctx.now());
  const deals: NormalizedDeal[] = [];
  const stats: Record<string, number> = {};
  let expired = 0;
  let malformed = 0;
  for (const [index, item] of overview.items.entries()) {
    const outcome = normalizeItem(item, { checkedAt, today, imageBase: overview.imageBase });
    if (outcome.kind === 'expired') expired++;
    else if (outcome.kind === 'malformed') {
      malformed++;
      ctx.log.warn('luminus: malformed overview entry skipped', { index, reason: outcome.reason });
    } else deals.push(outcome.deal);
  }
  if (deals.length === 0) throw new AdapterError('no_deals', 'No usable deal in the overview');
  if (malformed > overview.items.length / 4) {
    throw new AdapterError(
      'malformed_overview',
      `${malformed} of ${overview.items.length} entries are malformed`,
    );
  }
  const ids = new Set<string>();
  for (const deal of deals) {
    if (ids.has(deal.localId))
      throw new AdapterError('duplicate_slug', `Deal slug ${deal.slug} appears twice`);
    ids.add(deal.localId);
  }

  const cards = new Set(overview.cardSlugs);
  const missingCards = deals.filter((deal) => !cards.has(deal.slug)).length;
  if (missingCards) ctx.log.warn('luminus: deals without a visible card', { count: missingCards });
  if (overview.listedCount !== null && overview.items.length > overview.listedCount) {
    ctx.log.warn('luminus: overview data has more deals than the visible counter', {
      items: overview.items.length,
      listed: overview.listedCount,
    });
  }

  const offers = deals.map(toOffer).sort((a, b) => a.localId.localeCompare(b.localId));
  for (const offer of offers) {
    if (offer.quarantined) continue;
    for (const category of offer.data.categories)
      stats[`category:${category}`] = (stats[`category:${category}`] ?? 0) + 1;
  }
  stats.items = overview.items.length;
  stats.listed = overview.listedCount ?? -1;
  stats.cards = overview.cardSlugs.length;
  stats.cards_missing = missingCards;
  stats.offers = offers.length;
  stats.expired = expired;
  stats.malformed = malformed;
  stats.quarantined = offers.filter((o) => o.quarantined).length;
  stats.scraped_domains = offers.filter((o) => o.scrapedDomains.length).length;
  stats.requests = ctx.http.usage.requests;
  coverage[0] = { sourceKey: SOURCE_KEY, status: 'ok' };
  ctx.log.info('luminus: run assembled', { offers: offers.length, expired, malformed });
  return { offers, coverage, stats, sourceCheckedAt: checkedAt };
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
