/**
 * Cera ingest adapter (docs/platforms/cera.md).
 *
 * Sources: the public Adobe Commerce catalogue GraphQL (category + public search, weekly), the public
 * sitemap (with the webshop; currently 403 from servers) and the CeraSelect/ENJOY magazines (on their
 * publication slots). Everything is public, signed-out data; availability is never `verified` because
 * the storefront HTML (detail pages, checkout) is behind a bot challenge for servers.
 */
import {
  AdapterError,
  type AdapterResult,
  type Budgets,
  type DomainCandidate,
  type PlanContext,
  type PlatformAdapter,
  type PreviousOffer,
  type RunContext,
  type ScrapedOffer,
  type ScrapedOfferData,
  type SourceCoverage,
  TransportError,
} from '@benefits-scanner/backend/contract';
import { isIntermediary } from '@benefits-scanner/matching';
import { canonicalInstant, LIMITS, type OfferSource, validateOffer } from '@benefits-scanner/schema';
import {
  type CatalogueClient,
  type Category,
  collectCatalogue,
  collectCategories,
  collectCategoryMembers,
} from './catalogue.ts';
import { type Candidate, discoverEditions, discoverMagazine, parseSitemap } from './discovery.ts';
import { catalogueHeaders, discoverHeaders } from './headers.ts';
import { reviewedDomains, skuForLocalId, skuLocalId, urlLocalId } from './identities.ts';
import {
  candidateSource,
  combineSources,
  type NormalizedProduct,
  normalizeProduct,
  referenceData,
} from './normalize.ts';
import { dueSources, latestSlotMonth, SOURCE_KEYS, type SourceKey } from './schedule.ts';
import {
  CORPORATE_ORIGIN,
  editionOf,
  editionPeriod,
  MAGAZINE_INDEX,
  MAGAZINE_ORIGIN,
  MAGAZINES,
  type MagazineFamily,
  magazineFamily,
  promotionUrl,
  SHOP_ORIGIN,
  SITEMAP_URL,
} from './urls.ts';

export const PLATFORM_ID = 'cera';
export const ADAPTER_VERSION = '1.0.0';
export const ORIGINS = Object.freeze([
  'https://catalog-service.adobe.io',
  SHOP_ORIGIN,
  CORPORATE_ORIGIN,
  MAGAZINE_ORIGIN,
]);
const LINK_POLICY = {
  kind: 'absolute' as const,
  allowedOrigins: [SHOP_ORIGIN, CORPORATE_ORIGIN, MAGAZINE_ORIGIN],
};
const STATE_VERSION = 1;
const MAX_SITEMAPS = 10;
const MAX_AI_HINTS = 20;
const HTML_BYTES = 8 * 1024 * 1024;

const BUDGETS: Budgets = {
  maxRequests: 90,
  maxBytes: 32 * 1024 * 1024,
  maxDurationMs: 15 * 60_000,
  perOrigin: { concurrency: 1, minIntervalMs: 1000 },
};

const FAMILY_LABEL: Record<MagazineFamily, string> = { CeraSelect: 'CeraSelect', Enjoy: 'ENJOY' };

export const NOTES = Object.freeze({
  sitemapBlocked:
    "De publieke sitemap en detailpagina's zijn niet bereikbaar vanaf de server; alleen catalogus en magazines zijn gecontroleerd en beschikbaarheid blijft onbevestigd.",
  sitemapInvalid: 'De publieke sitemap kon niet worden gelezen; eerdere sitemapverwijzingen blijven bewaard.',
  indexUnavailable: (family: MagazineFamily) =>
    `De magazine-index kon niet worden gelezen; ${FAMILY_LABEL[family]} wordt later opnieuw gecontroleerd.`,
  noEdition: (family: MagazineFamily) =>
    `Geen ${FAMILY_LABEL[family]}-editie gevonden in de magazine-index; controle blijft verschuldigd.`,
  editionUnavailable: (family: MagazineFamily) =>
    `De nieuwste ${FAMILY_LABEL[family]}-editie kon niet worden gelezen; controle blijft verschuldigd.`,
  editionPending: (family: MagazineFamily) =>
    `De nieuwe ${FAMILY_LABEL[family]}-editie is nog niet verschenen; controle blijft verschuldigd.`,
});

const MISSING_REASON =
  'Niet opnieuw aangetroffen in deze volledige zoekronde. Laatste brongegevens bewaard; geen bewijs dat het voordeel verlopen of uitverkocht is.';

// ---------------------------------------------------------------------------------------------
// Adapter state

/** Persisted per offer (`adapterState`) so magazine-only runs can rebuild records without the catalogue. */
export interface CeraState {
  v: typeof STATE_VERSION;
  kind: 'product' | 'reference';
  url: string;
  sku?: string;
  linkHosts?: Record<string, string[]>;
  /** Full runs in a row the SKU was missing from both catalogue collections (adapter grace, max 1). */
  misses?: number;
  /** URL-only ids folded into this product on an exact unique URL match. */
  aliases?: string[];
}

interface Previous {
  offer: PreviousOffer;
  state: CeraState;
}

const stringRecord = (value: unknown): Record<string, string[]> => {
  const result: Record<string, string[]> = {};
  if (!value || typeof value !== 'object') return result;
  for (const [key, hosts] of Object.entries(value)) {
    if (Array.isArray(hosts))
      result[key] = hosts.filter((h): h is string => typeof h === 'string').slice(0, 50);
  }
  return result;
};

/** Validated adapter state of a previous offer (rebuilt from its id/link when missing); null = unusable. */
export function readState(offer: PreviousOffer): CeraState | null {
  const raw = offer.adapterState ?? {};
  const link = offer.data.link.kind === 'absolute' ? offer.data.link.url : null;
  const url = promotionUrl(typeof raw.url === 'string' ? raw.url : link);
  if (!url) return null;
  if (offer.localId.startsWith('sku:')) {
    const sku = typeof raw.sku === 'string' ? raw.sku : skuForLocalId(offer.localId);
    if (!sku || skuLocalId(sku) !== offer.localId) return null;
    const state: CeraState = {
      v: STATE_VERSION,
      kind: 'product',
      url,
      sku,
      linkHosts: stringRecord(raw.linkHosts),
    };
    if (Number.isInteger(raw.misses) && (raw.misses as number) > 0) state.misses = raw.misses as number;
    if (Array.isArray(raw.aliases))
      state.aliases = raw.aliases.filter((a): a is string => typeof a === 'string');
    return state;
  }
  if (offer.localId.startsWith('url:') && urlLocalId(url) === offer.localId) {
    return { v: STATE_VERSION, kind: 'reference', url };
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Assembly

interface RecordDraft {
  localId: string;
  kind: 'product' | 'reference';
  sku: string | null;
  url: string;
  /** Product data (fresh or previous); references are rebuilt from their sources. */
  data: ScrapedOfferData | null;
  sources: OfferSource[];
  linkHosts: Record<string, string[]>;
  carriedOver: boolean;
  misses: number;
  aliases: Set<string>;
  quarantined?: string;
}

export interface AssembleInput {
  /** Fresh catalogue products with categories; null when the webshop was not fetched (partial run). */
  products: { product: NormalizedProduct; categories: string[] }[] | null;
  candidates: Candidate[];
  previous: ReadonlyMap<string, PreviousOffer>;
  /** Families whose newest edition was read this run (their older edition sources are superseded). */
  freshEditions: ReadonlyMap<MagazineFamily, string>;
  /** The sitemap was read completely this run (its older sitemap sources are superseded). */
  sitemapFresh: boolean;
}

export interface Assembled {
  records: RecordDraft[];
  folded: number;
  sharedUrls: number;
  droppedReferences: number;
  missingProducts: number;
}

const sourceEdition = (source: OfferSource): string | null =>
  source.type === 'magazine'
    ? (source.edition ?? (magazineFamily(source.url) ? editionOf(source.url) : null))
    : null;

/** Newest known edition per family: fresh this run, else the newest among previous sources. */
function currentEditions(
  previous: Iterable<Previous>,
  fresh: ReadonlyMap<MagazineFamily, string>,
): Map<MagazineFamily, string> {
  const current = new Map<MagazineFamily, string>();
  const period = (edition: string) => editionPeriod(`${MAGAZINE_ORIGIN}/${edition}/x.html`);
  for (const { offer } of previous) {
    for (const source of offer.data.sources ?? []) {
      const edition = sourceEdition(source);
      const family = magazineFamily(source.url);
      if (!edition || !family || fresh.has(family)) continue;
      const known = current.get(family);
      if (!known || period(known) < period(edition)) current.set(family, edition);
    }
  }
  for (const [family, edition] of fresh) current.set(family, edition);
  return current;
}

/**
 * Merge fresh catalogue products, fresh source candidates and the previous state into records.
 * Full runs return every live record. Partial (magazine-only) runs rebuild the previous products and
 * references from their stored data (`carriedOver`) and add the new edition's sources/references.
 */
export function assemble(input: AssembleInput): Assembled {
  const full = input.products !== null;
  const previous: Previous[] = [];
  for (const offer of input.previous.values()) {
    const state = readState(offer);
    if (state) previous.push({ offer, state });
  }
  const editions = currentEditions(previous, input.freshEditions);
  const keepSource = (source: OfferSource): boolean => {
    if (source.type === 'sitemap') return !input.sitemapFresh;
    if (source.type !== 'magazine') return false;
    const family = magazineFamily(source.url);
    return family !== null && sourceEdition(source) === editions.get(family);
  };

  const records = new Map<string, RecordDraft>();
  const productsByUrl = new Map<string, Set<string>>();
  const indexProduct = (record: RecordDraft) => {
    const ids = productsByUrl.get(record.url) ?? new Set<string>();
    ids.add(record.localId);
    productsByUrl.set(record.url, ids);
  };
  let folded = 0;
  let sharedUrls = 0;
  let droppedReferences = 0;
  let missingProducts = 0;

  for (const { product, categories } of input.products ?? []) {
    const record: RecordDraft = {
      localId: skuLocalId(product.sku),
      kind: 'product',
      sku: product.sku,
      url: product.url,
      data: { ...product.data, categories: categories.slice(0, LIMITS.categoriesPerOffer) },
      sources: [...(product.data.sources ?? [])],
      linkHosts: product.linkHosts,
      carriedOver: false,
      misses: 0,
      aliases: new Set(),
    };
    if (product.quarantined) record.quarantined = product.quarantined;
    records.set(record.localId, record);
    indexProduct(record);
  }

  const fromPrevious = ({ offer, state }: Previous, carriedOver: boolean): RecordDraft => ({
    localId: offer.localId,
    kind: state.kind,
    sku: state.sku ?? null,
    url: state.url,
    data: state.kind === 'product' ? structuredClone(offer.data) : null,
    sources: (offer.data.sources ?? []).filter((s) => (s.type === 'catalogue' ? !full : keepSource(s))),
    linkHosts: state.linkHosts ?? {},
    carriedOver,
    misses: state.misses ?? 0,
    aliases: new Set(state.aliases ?? []),
  });

  const previousProducts = previous.filter((p) => p.state.kind === 'product');
  const previousProductUrls = new Map<string, Previous[]>();
  for (const entry of previousProducts) {
    const list = previousProductUrls.get(entry.state.url) ?? [];
    list.push(entry);
    previousProductUrls.set(entry.state.url, list);
  }

  for (const entry of previousProducts) {
    const fresh = records.get(entry.offer.localId);
    if (fresh) {
      fresh.sources.push(...(entry.offer.data.sources ?? []).filter(keepSource));
      for (const alias of entry.state.aliases ?? []) fresh.aliases.add(alias);
      continue;
    }
    // Products already in their grace run are left to the runner lifecycle.
    if ((entry.state.misses ?? 0) >= 1) continue;
    const record = fromPrevious(entry, true);
    if (full) {
      // One grace run that tells users the SKU is gone; afterwards the runner lifecycle takes over.
      missingProducts++;
      const data = record.data as ScrapedOfferData;
      record.sources = (entry.offer.data.sources ?? []).filter(
        (s) => s.type === 'catalogue' || keepSource(s),
      );
      data.availability = {
        ordering: 'unknown',
        stock: data.availability?.stock ?? 'unknown',
        verification: 'unconfirmed',
        checkedAt: data.availability?.checkedAt ?? null,
        reason: MISSING_REASON,
      };
      record.misses = 1;
    }
    records.set(record.localId, record);
    indexProduct(record);
  }

  /** Product a URL-only record folds into: exactly one known product with that promotion URL. */
  const productFor = (url: string): RecordDraft | 'blocked' | null => {
    const ids = productsByUrl.get(url);
    if (ids?.size === 1) return records.get([...ids][0] as string) ?? null;
    if (ids && ids.size > 1) return null;
    // A known SKU in its grace run must not reappear as a URL-only record via a magazine link.
    return previousProductUrls.get(url)?.length === 1 ? 'blocked' : null;
  };

  const references = new Map(
    previous.filter((p) => p.state.kind === 'reference').map((p) => [p.state.url, p]),
  );
  const referenceFor = (url: string, carriedOver: boolean): RecordDraft => {
    const localId = urlLocalId(url);
    const existing = records.get(localId);
    if (existing) {
      if (!carriedOver) existing.carriedOver = false;
      return existing;
    }
    const prior = references.get(url);
    const record: RecordDraft = prior
      ? fromPrevious(prior, carriedOver)
      : {
          localId,
          kind: 'reference',
          sku: null,
          url,
          data: null,
          sources: [],
          linkHosts: {},
          carriedOver,
          misses: 0,
          aliases: new Set(),
        };
    records.set(localId, record);
    return record;
  };

  for (const entry of references.values()) {
    const sources = (entry.offer.data.sources ?? []).filter(keepSource);
    if (!sources.length) {
      // Only superseded editions point here; a partial run leaves it for the next full run.
      if (full) droppedReferences++;
      continue;
    }
    const target = productFor(entry.state.url);
    if (target === 'blocked') continue;
    if (target) {
      target.sources.push(...sources);
      target.aliases.add(entry.offer.localId);
      folded++;
      continue;
    }
    if (productsByUrl.get(entry.state.url)?.size) sharedUrls++;
    referenceFor(entry.state.url, true);
  }

  for (const candidate of input.candidates) {
    const url = promotionUrl(candidate.url);
    if (!url) continue;
    const source = candidateSource(candidate);
    const target = productFor(url);
    if (target === 'blocked') continue;
    if (target) {
      target.sources.push(source);
      const alias = urlLocalId(url);
      if (input.previous.has(alias)) target.aliases.add(alias);
      continue;
    }
    if (productsByUrl.get(url)?.size) sharedUrls++;
    referenceFor(url, false).sources.push(source);
  }

  for (const record of records.values()) {
    try {
      record.sources = combineSources(record.sources);
    } catch {
      throw new AdapterError(
        'source_limit',
        `Offer ${record.localId} has more than 30 sources; review required`,
      );
    }
  }
  return { records: [...records.values()], folded, sharedUrls, droppedReferences, missingProducts };
}

const PLATFORM_HOST = /(?:^|\.)cera\.coop$/;

/** Assembled record → contract offer (reviewed identities as curated `add`, link hosts as AI hints). */
export function toOffer(record: RecordDraft): ScrapedOffer {
  const data: ScrapedOfferData =
    record.kind === 'reference'
      ? referenceData(record.url, record.sources)
      : { ...(record.data as ScrapedOfferData), sources: record.sources };
  const domains: DomainCandidate[] = reviewedDomains({
    localId: record.localId,
    sku: record.sku,
    url: record.url,
    data,
    linkHosts: record.linkHosts,
  });
  const state: CeraState = { v: STATE_VERSION, kind: record.kind, url: record.url };
  if (record.sku !== null) state.sku = record.sku;
  if (Object.keys(record.linkHosts).length) state.linkHosts = record.linkHosts;
  if (record.misses) state.misses = record.misses;
  if (record.aliases.size) state.aliases = [...record.aliases].sort();
  const offer: ScrapedOffer = {
    localId: record.localId,
    data,
    scrapedDomains: [],
    adapterState: { ...state },
  };
  if (domains.length) {
    offer.curated = { mode: 'add', basis: 'reviewed', domains };
    offer.skipAi = true;
  }
  const hints = [...new Set(Object.values(record.linkHosts).flat())]
    .filter((host) => !PLATFORM_HOST.test(host) && !isIntermediary(host))
    .sort()
    .slice(0, MAX_AI_HINTS);
  if (hints.length) offer.aiHints = hints;
  if (record.carriedOver) offer.carriedOver = true;
  if (record.quarantined) offer.quarantined = record.quarantined;
  else {
    try {
      validateOffer(
        {
          id: `${PLATFORM_ID}:${record.localId}`,
          ...data,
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
  }
  return offer;
}

// ---------------------------------------------------------------------------------------------
// Fetching

const rethrowFatal = (error: unknown): void => {
  if (error instanceof AdapterError) throw error;
  if (error instanceof TransportError && (error.kind === 'budget' || error.kind === 'aborted')) throw error;
};

interface Webshop {
  products: { product: NormalizedProduct; categories: string[] }[];
  coverage: SourceCoverage;
  stats: Record<string, number>;
  checkedAt: string;
}

async function fetchWebshop(ctx: RunContext): Promise<Webshop> {
  const discovery = await discoverHeaders(ctx.http);
  if (discovery.origin === 'pinned') {
    ctx.log.warn('cera: storefront CONFIG not discoverable, using pinned headers', { note: discovery.note });
  } else if (discovery.rotated) {
    ctx.log.warn('cera: storefront headers rotated; update PINNED_STOREFRONT');
  }
  const client: CatalogueClient = {
    http: ctx.http,
    headers: catalogueHeaders(discovery.config),
    now: ctx.now,
  };
  const category = await collectCatalogue(client, 'category');
  const search = await collectCatalogue(client, 'search');
  const bySku = new Map<string, NormalizedProduct>();
  for (const observation of [...category.products, ...search.products]) {
    let product: NormalizedProduct;
    try {
      product = normalizeProduct(observation);
    } catch (error) {
      throw new AdapterError('invalid_product', `Product cannot be normalised: ${(error as Error).message}`);
    }
    const prior = bySku.get(product.sku);
    if (!prior) {
      bySku.set(product.sku, product);
      continue;
    }
    if (prior.fingerprint !== product.fingerprint) {
      throw new AdapterError(
        'conflicting_product',
        'Category and search disagree on a product; keeping last good',
      );
    }
    prior.data.sources = combineSources(prior.data.sources ?? [], product.data.sources ?? []);
    const a = prior.data.availability;
    const b = product.data.availability;
    if (a && b?.checkedAt && (!a.checkedAt || a.checkedAt < b.checkedAt)) a.checkedAt = b.checkedAt;
  }

  const menu: Category[] = await collectCategories(client);
  const categoriesBySku = new Map<string, string[]>();
  const stats: Record<string, number> = {};
  for (const entry of menu) {
    const skus = await collectCategoryMembers(client, entry);
    let count = 0;
    for (const sku of skus) {
      if (!bySku.has(sku)) continue;
      count++;
      const list = categoriesBySku.get(sku) ?? [];
      if (!list.includes(entry.name)) list.push(entry.name);
      categoriesBySku.set(sku, list);
    }
    stats[`category:${entry.name}`] = (stats[`category:${entry.name}`] ?? 0) + count;
  }

  const inCategory = new Set(category.products.map((o) => o.product.sku));
  const inSearch = new Set(search.products.map((o) => o.product.sku));
  stats.catalogue_category = category.count;
  stats.catalogue_search = search.count;
  stats.catalogue_category_only = [...inCategory].filter((sku) => !inSearch.has(sku)).length;
  stats.catalogue_search_only = [...inSearch].filter((sku) => !inCategory.has(sku)).length;
  stats.catalogue_pages = category.pages + search.pages;
  stats.storefront_headers_pinned = discovery.origin === 'pinned' ? 1 : 0;
  stats.storefront_headers_rotated = discovery.rotated ? 1 : 0;
  const checkedAt = [...category.products, ...search.products].map((o) => o.checkedAt).sort()[0] as string;
  // Complete catalogue = success (the runner only advances the weekly schedule on `ok`). Detail pages
  // and checkout stay unverified; that gap is reported with the (equally blocked) sitemap.
  const coverage: SourceCoverage = { sourceKey: 'webshop', status: 'ok' };
  return {
    products: [...bySku.values()]
      .sort((a, b) => a.sku.localeCompare(b.sku))
      .map((product) => ({ product, categories: (categoriesBySku.get(product.sku) ?? []).sort() })),
    coverage,
    stats,
    checkedAt,
  };
}

interface SitemapOutcome {
  candidates: Candidate[];
  coverage: SourceCoverage;
  fresh: boolean;
  excluded: number;
}

async function fetchSitemaps(ctx: RunContext): Promise<SitemapOutcome> {
  const pending = [SITEMAP_URL];
  const visited = new Set<string>();
  const candidates: Candidate[] = [];
  let excluded = 0;
  try {
    while (pending.length) {
      const url = pending.shift() as string;
      if (visited.has(url)) continue;
      if (visited.size >= MAX_SITEMAPS) throw new Error('Sitemap traversal limit exceeded');
      visited.add(url);
      const response = await ctx.http.request({
        url,
        headers: { Accept: 'application/xml,text/xml' },
        conditional: true,
        maxBytes: HTML_BYTES,
        label: 'sitemap',
      });
      if (response.challenge || response.status === 403) {
        return {
          candidates: [],
          coverage: { sourceKey: 'sitemap', status: 'degraded', note: NOTES.sitemapBlocked },
          fresh: false,
          excluded,
        };
      }
      if (response.status !== 200) throw new Error(`HTTP ${response.status}`);
      const parsed = parseSitemap(response.body, url, canonicalInstant(ctx.now().getTime()));
      candidates.push(...parsed.candidates);
      pending.push(...parsed.children);
      excluded += parsed.excluded;
    }
  } catch (error) {
    rethrowFatal(error);
    ctx.log.warn('cera: sitemap unreadable', { error: (error as Error).message });
    return {
      candidates: [],
      coverage: { sourceKey: 'sitemap', status: 'failed', note: NOTES.sitemapInvalid },
      fresh: false,
      excluded,
    };
  }
  return { candidates, coverage: { sourceKey: 'sitemap', status: 'ok' }, fresh: true, excluded };
}

interface MagazineOutcome {
  candidates: Candidate[];
  coverage: SourceCoverage[];
  editions: Map<MagazineFamily, string>;
  malformedLinks: number;
}

async function fetchMagazines(
  ctx: RunContext,
  families: readonly MagazineFamily[],
): Promise<MagazineOutcome> {
  const outcome: MagazineOutcome = { candidates: [], coverage: [], editions: new Map(), malformedLinks: 0 };
  const failAll = (note: (family: MagazineFamily) => string) => {
    for (const family of families)
      outcome.coverage.push({ sourceKey: family, status: 'failed', note: note(family) });
    return outcome;
  };
  let editions: string[];
  try {
    const index = await ctx.http.request({
      url: MAGAZINE_INDEX,
      headers: { Accept: 'text/html' },
      maxBytes: HTML_BYTES,
      label: 'magazine-index',
    });
    if (index.challenge || index.status !== 200) throw new Error(`HTTP ${index.status}`);
    editions = discoverEditions(index.body, MAGAZINE_INDEX);
  } catch (error) {
    rethrowFatal(error);
    ctx.log.warn('cera: magazine index unreadable', { error: (error as Error).message });
    return failAll(NOTES.indexUnavailable);
  }
  const now = ctx.now().getTime();
  for (const family of families) {
    // Only the newest edition per family: older ones are superseded and would expire at the next full run.
    const newest = editions
      .filter((url) => magazineFamily(url) === family)
      .sort((a, b) => editionPeriod(a).localeCompare(editionPeriod(b)) || a.localeCompare(b))
      .at(-1);
    if (!newest) {
      outcome.coverage.push({ sourceKey: family, status: 'failed', note: NOTES.noEdition(family) });
      continue;
    }
    try {
      const response = await ctx.http.request({
        url: newest,
        headers: { Accept: 'text/html' },
        maxBytes: HTML_BYTES,
        label: `magazine:${family}`,
      });
      if (response.challenge || response.status !== 200) throw new Error(`HTTP ${response.status}`);
      const parsed = discoverMagazine(response.body, newest, canonicalInstant(ctx.now().getTime()));
      outcome.candidates.push(...parsed.candidates);
      outcome.editions.set(family, editionOf(newest));
      outcome.malformedLinks += parsed.malformedLinks;
      if (editionPeriod(newest) < latestSlotMonth(family, now)) {
        // Re-reading the previous issue cannot fulfil the slot: not `ok`, so it stays due until the new
        // issue appears; `degraded` (not `failed`) because the current issue was read completely.
        outcome.coverage.push({ sourceKey: family, status: 'degraded', note: NOTES.editionPending(family) });
      } else {
        // Malformed links (e.g. `https:/…`) are never repaired; they are counted in stats, not a gap.
        if (parsed.malformedLinks) {
          ctx.log.warn('cera: malformed magazine links', { family, count: parsed.malformedLinks });
        }
        outcome.coverage.push({ sourceKey: family, status: 'ok' });
      }
    } catch (error) {
      rethrowFatal(error);
      ctx.log.warn('cera: magazine edition unreadable', { family, error: (error as Error).message });
      outcome.coverage.push({ sourceKey: family, status: 'failed', note: NOTES.editionUnavailable(family) });
    }
  }
  return outcome;
}

// ---------------------------------------------------------------------------------------------
// Adapter

export function sources(ctx: PlanContext): string[] {
  return dueSources(ctx);
}

export async function run(ctx: RunContext): Promise<AdapterResult> {
  const due = new Set(
    ctx.dueSources.filter((key): key is SourceKey => (SOURCE_KEYS as readonly string[]).includes(key)),
  );
  const coverage = new Map<SourceKey, SourceCoverage>(
    SOURCE_KEYS.map((key) => [key, { sourceKey: key, status: 'skipped' as const }]),
  );
  const families = MAGAZINES.filter((family) => due.has(family));
  const fetchShop = due.has('webshop');
  if (!fetchShop && !families.length && !due.has('sitemap')) {
    return { offers: [], coverage: [...coverage.values()], stats: {}, partial: true };
  }
  const stats: Record<string, number> = {};
  let webshop: Webshop | null = null;
  if (fetchShop) {
    webshop = await fetchWebshop(ctx);
    coverage.set('webshop', webshop.coverage);
    Object.assign(stats, webshop.stats);
  }
  let sitemap: SitemapOutcome | null = null;
  if (due.has('sitemap')) {
    sitemap = await fetchSitemaps(ctx);
    coverage.set('sitemap', sitemap.coverage);
    stats.sitemap_candidates = sitemap.candidates.length;
    stats.sitemap_excluded = sitemap.excluded;
  }
  let magazines: MagazineOutcome | null = null;
  if (families.length) {
    magazines = await fetchMagazines(ctx, families);
    for (const entry of magazines.coverage) coverage.set(entry.sourceKey as SourceKey, entry);
    stats.magazine_candidates = magazines.candidates.length;
    stats.magazine_malformed_links = magazines.malformedLinks;
  }

  const assembled = assemble({
    products: webshop?.products ?? null,
    candidates: [...(sitemap?.candidates ?? []), ...(magazines?.candidates ?? [])],
    previous: ctx.previous.offers,
    freshEditions: magazines?.editions ?? new Map(),
    sitemapFresh: sitemap?.fresh ?? false,
  });
  const offers = assembled.records.map(toOffer).sort((a, b) => a.localId.localeCompare(b.localId));
  stats.products = offers.filter((o) => o.localId.startsWith('sku:')).length;
  stats.references = offers.filter((o) => o.localId.startsWith('url:')).length;
  stats.reviewed_identity = offers.filter((o) => o.curated?.domains.length).length;
  stats.carried_over = offers.filter((o) => o.carriedOver).length;
  stats.quarantined = offers.filter((o) => o.quarantined).length;
  stats.missing_products = assembled.missingProducts;
  stats.folded_references = assembled.folded;
  stats.shared_url_references = assembled.sharedUrls;
  stats.expired_references = assembled.droppedReferences;
  stats.requests = ctx.http.usage.requests;
  ctx.log.info('cera: run assembled', { offers: offers.length, partial: !webshop });
  const result: AdapterResult = { offers, coverage: [...coverage.values()], stats };
  if (webshop) result.sourceCheckedAt = webshop.checkedAt;
  else result.partial = true;
  return result;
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
