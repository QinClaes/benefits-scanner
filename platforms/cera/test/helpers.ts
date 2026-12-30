import { readFileSync } from 'node:fs';
import type {
  HttpRequest,
  HttpResponse,
  Logger,
  PreviousOffer,
  RunContext,
  ScrapedOffer,
  Transport,
} from '@benefits-scanner/backend/contract';
import { validateOffer } from '@benefits-scanner/schema';
import { PAGE_SIZE } from '../ingest/catalogue.ts';
import { CATALOGUE_ENDPOINT, MAGAZINE_INDEX, SITEMAP_URL, STOREFRONT_URL } from '../ingest/urls.ts';

export const CHECKED = '2026-12-03T17:00:00Z';
export const NOW = new Date('2026-12-30T04:00:00.000Z');
export const SELECT_EDITION =
  'https://magazines.cera.coop/CeraSelect/NL/2026/9/CeraSelect_2026_2_NL_CJBY54V8R.html';
export const ENJOY_EDITION = 'https://magazines.cera.coop/Enjoy/NL/2026/5/Cera_ENJOY_2026_NL_56053567.html';

export function fixture(name: string): string {
  return readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
}

export interface Reply {
  status?: number;
  headers?: Record<string, string>;
  body?: string;
  challenge?: boolean;
}

export type Route = (req: HttpRequest) => Reply | Error | undefined;

export function fakeTransport(route: Route): Transport & { calls: HttpRequest[] } {
  const calls: HttpRequest[] = [];
  const usage = { requests: 0, bytes: 0 };
  return {
    calls,
    usage,
    async request(req: HttpRequest): Promise<HttpResponse> {
      calls.push(req);
      usage.requests++;
      const reply = route(req);
      if (reply instanceof Error) throw reply;
      if (!reply)
        throw new Error(`unexpected request ${req.method ?? 'GET'} ${req.url} (${req.label ?? ''})`);
      const body = reply.body ?? '';
      usage.bytes += body.length;
      return {
        url: req.url,
        status: reply.status ?? 200,
        headers: reply.headers ?? {},
        body,
        bytes: body.length,
        sha256: '0'.repeat(64),
        notModified: false,
        challenge: reply.challenge ?? false,
        replayed: false,
      };
    },
  };
}

export function memoryLogger(): Logger & { lines: { level: string; msg: string; data?: unknown }[] } {
  const lines: { level: string; msg: string; data?: unknown }[] = [];
  const at = (level: string) => (msg: string, data?: Record<string, unknown>) => {
    lines.push({ level, msg, data });
  };
  return { lines, debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error') };
}

export function context(
  http: Transport,
  options: { previous?: PreviousOffer[]; due?: string[]; now?: Date; log?: Logger } = {},
): RunContext {
  const previous = options.previous ?? [];
  const now = options.now ?? NOW;
  return {
    http,
    secrets: {},
    previous: {
      offers: new Map(previous.map((p) => [p.localId, p])),
      lastGoodCount: previous.length,
      lastGoodCategories: {},
    },
    log: options.log ?? memoryLogger(),
    now: () => now,
    signal: new AbortController().signal,
    dueSources: options.due ?? ['webshop', 'sitemap', 'CeraSelect', 'Enjoy'],
    runUuid: 'test-run',
  };
}

/** Scraped offers of one run become the previous state of the next. */
export function asPrevious(offers: readonly ScrapedOffer[], seenAt = CHECKED): PreviousOffer[] {
  return offers.map((o) => ({
    localId: o.localId,
    data: structuredClone(o.data),
    scrapedDomains: o.scrapedDomains,
    adapterState: structuredClone(o.adapterState ?? {}),
    firstSeenAt: seenAt,
    lastSeenAt: seenAt,
  }));
}

export function assertValidOffers(offers: readonly ScrapedOffer[]): void {
  for (const offer of offers) {
    if (offer.quarantined) throw new Error(`quarantined ${offer.localId}: ${offer.quarantined}`);
    validateOffer(
      {
        ...offer.data,
        id: `cera:${offer.localId}`,
        matching: [],
        firstSeenAt: '2026-12-30T04:00:00Z',
        contentHash: 'a'.repeat(64),
      },
      'offer',
      { platformId: 'cera' },
    );
  }
}

// ---------------------------------------------------------------------------------------------
// Synthetic catalogue (same shape as the live productView, trimmed)

export type View = Record<string, unknown> & { sku: string; attributes: { name: string; value: string }[] };

export function productFixture(index = 0, overrides: Partial<View> = {}): View {
  return {
    __typename: 'SimpleProductView',
    sku: `synthetic_${index}`,
    name: `Synthetic offer ${index}`,
    url: `https://voordelen.cera.coop/synthetic-${index}`,
    inStock: true,
    shortDescription: '<p>Synthetic ingestion fixture; not live Cera evidence.</p>',
    images: [],
    attributes: [
      { name: 'terms_and_conditions', value: '<p>Enkel in winkels; niet online.</p>' },
      { name: 'display_price', value: '<span>25%</span>' },
      { name: 'cera_is_salable', value: 'yes' },
      { name: 'salable_until', value: '2026-12-31 22:59:00' },
      { name: 'internal_name', value: 'Operational field must not enter normalized inventory.' },
    ],
    ...overrides,
  };
}

export interface SearchPage {
  data: { productSearch: Record<string, unknown> & { items: { productView: unknown }[] } };
  errors?: unknown[];
}

/** One productSearch page of `views` (default 25 synthetic products). */
export function pageFixture(cp = 1, views: View[] = Array.from({ length: 25 }, (_, i) => productFixture(i))) {
  const count = views.length;
  return {
    data: {
      productSearch: {
        total_count: count,
        page_info: { current_page: cp, total_pages: Math.ceil(count / PAGE_SIZE) },
        items: views.slice((cp - 1) * PAGE_SIZE, cp * PAGE_SIZE).map((productView) => ({ productView })),
      },
    },
  } as SearchPage;
}

export const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8' };

export interface GraphqlBody {
  operation: string;
  query: string;
  variables: { cp?: number; ps?: number; path?: string };
}

export function graphqlBody(req: HttpRequest): GraphqlBody {
  const body = JSON.parse(String(req.body)) as { query: string; variables: GraphqlBody['variables'] };
  return {
    operation: /query (\w+)/.exec(body.query)?.[1] ?? '',
    query: body.query,
    variables: body.variables,
  };
}

export const viewsOf = (name: string): View[] =>
  (JSON.parse(fixture(name)) as SearchPage).data.productSearch.items.map((i) => i.productView as View);

export interface ShopOptions {
  category?: View[];
  search?: View[];
  /** category path → member SKUs (default: from the live menu, SKUs assigned per fixture). */
  members?: Record<string, string[]>;
  storefront?: Reply;
  sitemap?: Reply;
  index?: Reply;
  editions?: Record<string, Reply>;
  mutate?: (page: SearchPage, body: GraphqlBody) => void;
}

export const LIVE_MEMBERS: Record<string, string[]> = {
  'alle-voordelen/shopping': ['2026_10_FootLocker', '2026_09_bol', '2026_09_ColruytBioPlanet'],
  'alle-voordelen/reizen-uitstappen': ['2026_12_DisneyOnIce', '2026_05_Airbnb'],
  'alle-voordelen/sport-ontspanning': ['2026_12_DisneyOnIce'],
  'alle-voordelen/eten-drinken': ['2026_09_Neuhaus', '2026_09_ColruytBioPlanet', 'unknown_sku'],
};

/** Fake public Cera: storefront (challenge), GraphQL from fixtures, sitemap (403), magazines. */
export function cera(options: ShopOptions = {}): Transport & { calls: HttpRequest[] } {
  const category = options.category ?? viewsOf('graphql-category.json');
  const search = options.search ?? viewsOf('graphql-search.json');
  const members = options.members ?? LIVE_MEMBERS;
  const editions: Record<string, Reply> = options.editions ?? {
    [SELECT_EDITION]: { body: fixture('edition-ceraselect.html') },
    [ENJOY_EDITION]: { body: ENJOY_HTML },
  };
  return fakeTransport((req) => {
    if (req.url === STOREFRONT_URL) return options.storefront ?? { status: 403, challenge: true, body: 'cf' };
    if (req.url === SITEMAP_URL) return options.sitemap ?? { status: 403, challenge: true, body: 'cf' };
    if (req.url === MAGAZINE_INDEX) return options.index ?? { body: fixture('magazine-index.html') };
    if (editions[req.url]) return editions[req.url];
    if (req.url !== CATALOGUE_ENDPOINT || req.method !== 'POST') return undefined;
    const body = graphqlBody(req);
    if (body.operation === 'PublicMenu') return { headers: JSON_HEADERS, body: fixture('graphql-menu.json') };
    let page: SearchPage;
    if (body.operation === 'PublicCategory') page = pageFixture(body.variables.cp, category);
    else if (body.operation === 'PublicSearch') page = pageFixture(body.variables.cp, search);
    else if (body.operation === 'PublicCategoryMembers') {
      const skus = members[body.variables.path ?? ''] ?? [];
      page = pageFixture(
        body.variables.cp,
        skus.map((sku) => ({ sku, attributes: [] })),
      );
      if (!skus.length) page.data.productSearch.page_info = { current_page: 1, total_pages: 0 };
    } else return undefined;
    options.mutate?.(page, body);
    return { headers: JSON_HEADERS, body: JSON.stringify(page) };
  });
}

export const ENJOY_HTML = `<!DOCTYPE html><html><head><title>ENJOY</title></head><body><ul class="pages">
<li class="page" data-name="12"><a href="https://voordelen.cera.coop/foodbag-2026?utm_source=enjoy">foodbag</a></li>
<li class="page" data-name="14"><a href="https://voordelen.cera.coop/airbnb?utm_source=enjoy">airbnb</a></li>
</ul></body></html>`;
