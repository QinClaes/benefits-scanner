import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AdapterError,
  type PlanContext,
  type ScrapedOffer,
  TransportError,
} from '@benefits-scanner/backend/contract';
import { skuLocalId, urlLocalId } from '../ingest/identities.ts';
import { adapter, NOTES, readState } from '../ingest/index.ts';
import { dueSources, latestSlot, webshopNextDue } from '../ingest/schedule.ts';
import { MAGAZINE_INDEX } from '../ingest/urls.ts';
import {
  asPrevious,
  assertValidOffers,
  cera,
  context,
  ENJOY_EDITION,
  fixture,
  memoryLogger,
  NOW,
  productFixture,
  SELECT_EDITION,
  type View,
  viewsOf,
} from './helpers.ts';

const byTitle = (offers: readonly ScrapedOffer[], title: string): ScrapedOffer => {
  const offer = offers.find((o) => o.data.title === title);
  assert.ok(offer, title);
  return offer;
};
const byUrl = (offers: readonly ScrapedOffer[], url: string) =>
  offers.find((o) => o.data.link.kind === 'absolute' && o.data.link.url === url);
const shop = (slug: string) => `https://voordelen.cera.coop/${slug}`;

function plan(schedule: Record<string, string | null>, now: string, force = false): string[] {
  const ctx: PlanContext = {
    now: () => new Date(now),
    force,
    schedule: new Map(
      Object.entries(schedule).map(([sourceKey, lastSuccessAt]) => [
        sourceKey,
        { sourceKey, lastSuccessAt, lastAttemptAt: lastSuccessAt, lastStatus: 'ok' },
      ]),
    ),
  };
  return adapter.sources(ctx);
}

// ---------------------------------------------------------------------------------------------
// Schedule

test('schedule: webshop weekly with the sitemap, magazines on their Brussels publication slots', () => {
  const done = {
    webshop: '2026-12-25T03:30:00Z',
    CeraSelect: '2026-10-01T00:00:00Z',
    Enjoy: '2026-06-01T00:00:00Z',
  };
  assert.deepEqual(plan({}, '2026-12-30T04:00:00Z'), ['webshop', 'sitemap', 'CeraSelect', 'Enjoy']);
  assert.deepEqual(plan(done, '2026-12-30T04:00:00Z'), []);
  assert.deepEqual(plan(done, '2027-01-01T03:30:00Z'), ['webshop', 'sitemap']);
  // 31 March 00:00 Brussels (CEST from 28 March) = 30 March 22:00 UTC.
  assert.deepEqual(plan(done, '2027-03-30T21:59:59Z').includes('CeraSelect'), false);
  assert.deepEqual(plan(done, '2027-03-30T22:00:00Z'), ['webshop', 'sitemap', 'CeraSelect']);
  assert.deepEqual(plan({ ...done, webshop: '2027-03-30T00:00:00Z' }, '2027-05-30T22:00:00Z'), [
    'webshop',
    'sitemap',
    'CeraSelect',
    'Enjoy',
  ]);
  // A success before the slot does not count; a missed slot stays due.
  assert.ok(
    plan({ ...done, CeraSelect: '2027-03-30T21:00:00Z' }, '2027-06-15T00:00:00Z').includes('CeraSelect'),
  );
  assert.deepEqual(plan(done, '2026-12-30T04:00:00Z', true), ['webshop', 'sitemap', 'CeraSelect', 'Enjoy']);
  assert.equal(
    new Date(latestSlot('Enjoy', Date.parse('2026-12-30T00:00:00Z'))).toISOString(),
    '2026-05-30T22:00:00.000Z',
  );
  assert.equal(
    new Date(latestSlot('CeraSelect', Date.parse('2026-03-01T00:00:00Z'))).toISOString(),
    '2025-09-29T22:00:00.000Z',
  );
  // 7 days later in wall-clock time, across the DST switch (29 March 2026).
  assert.equal(
    new Date(webshopNextDue(Date.parse('2026-03-25T03:30:00Z'))).toISOString(),
    '2026-04-01T02:30:00.000Z',
  );
  assert.deepEqual(dueSources({ now: () => NOW, schedule: new Map(), force: false }), [
    'webshop',
    'sitemap',
    'CeraSelect',
    'Enjoy',
  ]);
});

test('nothing due → no requests, empty partial result', async () => {
  const http = cera();
  const result = await adapter.run(context(http, { due: [] }));
  assert.equal(http.calls.length, 0);
  assert.equal(result.partial, true);
  assert.deepEqual(result.offers, []);
  assert.ok(result.coverage.every((c) => c.status === 'skipped'));
});

// ---------------------------------------------------------------------------------------------
// Full run against the trimmed live fixtures

test('full run: catalogue union, Dutch categories, magazines, reviewed identities and valid offers', async () => {
  const http = cera();
  const log = memoryLogger();
  const result = await adapter.run(context(http, { log }));
  assert.equal(result.partial, undefined);
  assert.equal(result.sourceCheckedAt, '2026-12-30T04:00:00Z');
  assertValidOffers(result.offers);
  for (const offer of result.offers) {
    assert.match(`cera:${offer.localId}`, /^[a-z0-9][a-zA-Z0-9._:-]{2,159}$/);
    assert.equal(offer.data.availability?.verification, 'unconfirmed');
    assert.ok(offer.data.availability?.reason);
    assert.equal(offer.data.link.kind, 'absolute');
  }
  assert.ok(http.calls.every((c) => adapter.origins.includes(new URL(c.url).origin)));
  assert.ok(http.calls.every((c) => !c.headers?.Cookie && !c.headers?.cookie));
  assert.ok(http.calls.length <= adapter.budgets.maxRequests);

  // Search adds two SKUs to the category collection; the union is kept.
  assert.equal(result.stats.catalogue_category, 5);
  assert.equal(result.stats.catalogue_search, 7);
  assert.equal(result.stats.catalogue_search_only, 2);
  assert.equal(result.stats.products, 7);
  assert.ok(result.offers.some((o) => o.localId === skuLocalId('2026_09_bol')));
  assert.ok(result.offers.some((o) => o.localId === skuLocalId('Continuo_Dopper')));

  const disney = byTitle(result.offers, 'Disney on Ice');
  assert.deepEqual(disney.data.categories, ['Reizen & uitstappen', 'Sport & ontspanning']);
  assert.equal(result.stats['category:Shopping'], 3);
  assert.equal(result.stats['category:Eten & drinken'], 2, 'unknown member SKUs are ignored');
  assert.equal(disney.data.ordering?.endDate, '2027-02-20', 'human end date wins over salable_until');
  assert.equal(disney.data.type, 'ticket');

  const footLocker = byTitle(result.offers, 'Foot Locker');
  assert.deepEqual(footLocker.data.redemption?.channels, ['in_store']);
  assert.deepEqual(footLocker.data.redemption?.countries, ['BE']);
  assert.deepEqual(footLocker.curated, {
    mode: 'add',
    basis: 'reviewed',
    domains: ['footlocker.be', 'www.footlocker.be'].map((hostname) => ({
      hostname,
      includeSubdomains: false,
      relationship: 'merchant',
      evidenceUrl: shop('foot-locker-1'),
    })),
  });
  assert.equal(footLocker.skipAi, true);

  const airbnb = byTitle(result.offers, 'Airbnb');
  assert.equal(airbnb.data.availability?.stock, 'sold_out');
  assert.equal(airbnb.data.redemption?.expiresOn, null, 'unlimited wording beats the raw 2036 expiry');
  assert.ok(
    airbnb.data.sources?.some((s) => s.type === 'magazine' && s.url === ENJOY_EDITION && s.page === 14),
  );

  const bol = byTitle(result.offers, 'Bol');
  assert.deepEqual(
    bol.curated?.domains.map((d) => [d.hostname, d.relationship]),
    [['www.bol.com', 'direct_platform_benefit']],
  );
  const colruyt = byTitle(result.offers, 'Colruyt en Bio-Planet: dubbel voordeel');
  assert.deepEqual(colruyt.curated?.domains.map((d) => d.hostname).sort(), [
    'www.bioplanet.be',
    'www.colruyt.be',
  ]);

  // Operational attributes never leave the adapter.
  assert.equal(JSON.stringify(result.offers).includes('REDACTED-OPERATIONAL'), false);
  assert.equal(JSON.stringify(result.offers).includes('<p>'), false);

  // Magazine references: URL-only records with edition + page, no invented data.
  const rum = byUrl(result.offers, shop('j-bally-rum'));
  assert.ok(rum);
  assert.equal(rum.localId, urlLocalId(shop('j-bally-rum')));
  assert.equal(rum.data.title, 'j bally rum');
  assert.equal(rum.data.availability?.stock, 'unknown');
  assert.equal(rum.data.availability?.checkedAt, null);
  assert.deepEqual(rum.data.sources, [
    {
      type: 'magazine',
      url: SELECT_EDITION,
      checkedAt: '2026-12-30T04:00:00Z',
      edition: 'CeraSelect/NL/2026/9',
      page: 38,
    },
  ]);
  assert.ok(byUrl(result.offers, shop('foodbag-2026')));
  assert.equal(byUrl(result.offers, shop('the-gardener-gin')), undefined, 'malformed links are not repaired');
  assert.equal(result.stats.magazine_malformed_links, 1);
  const zeb = byUrl(result.offers, shop('zeb-pointcarre-fashionstore'));
  assert.ok((zeb?.curated?.domains.length ?? 0) >= 3, 'shared reference maps all reviewed merchants');

  // Sitemap is challenged from servers: degraded with a Dutch note; webshop/magazines succeed.
  assert.deepEqual(result.coverage, [
    { sourceKey: 'webshop', status: 'ok' },
    { sourceKey: 'sitemap', status: 'degraded', note: NOTES.sitemapBlocked },
    { sourceKey: 'CeraSelect', status: 'ok' },
    { sourceKey: 'Enjoy', status: 'ok' },
  ]);
  assert.equal(result.stats.storefront_headers_pinned, 1);
  assert.ok(log.lines.some((l) => l.level === 'warn' && /pinned headers/.test(l.msg)));

  // Adapter state is enough to rebuild records later.
  for (const offer of result.offers) {
    const state = readState(asPrevious([offer])[0] as never);
    assert.ok(state, offer.localId);
  }
  assert.deepEqual(footLocker.adapterState, {
    v: 1,
    kind: 'product',
    url: shop('foot-locker-1'),
    sku: '2026_10_FootLocker',
  });
});

test('discovered storefront CONFIG is used for the GraphQL headers', async () => {
  const key = 'a'.repeat(32);
  const http = cera({
    storefront: {
      body: `<script>function catalogServicePlp(){ const CONFIG = { endpoint: 'https://catalog-service.adobe.io/graphql', apiKey: '${key}', environmentId: '0baf9799-80e7-49f9-9311-2fb7ab3a0322', websiteCode: 'cera_nl', storeCode: 'cera_nl_store', storeViewCode: 'nl' }; }</script>`,
    },
  });
  const log = memoryLogger();
  const result = await adapter.run(context(http, { due: ['webshop'], log }));
  assert.equal(result.stats.storefront_headers_pinned, 0);
  assert.equal(result.stats.storefront_headers_rotated, 1);
  assert.ok(http.calls.filter((c) => c.method === 'POST').every((c) => c.headers?.['x-api-key'] === key));
  assert.ok(log.lines.some((l) => /rotated/.test(l.msg)));
  assert.equal(
    http.calls.some((c) => c.url === MAGAZINE_INDEX),
    false,
    'only due sources are fetched',
  );
});

test('fail closed: rejected headers, GraphQL errors, conflicting collections, budget exhaustion', async () => {
  // Rejected key: the catalogue answers 403 JSON.
  const http403 = cera();
  const original = http403.request.bind(http403);
  http403.request = async (req) => {
    const response = await original(req);
    return req.method === 'POST'
      ? { ...response, status: 403, body: '{"title":"ErrInvalidAPIKey"}' }
      : response;
  };
  await assert.rejects(adapter.run(context(http403)), {
    name: 'AdapterError',
    reason: 'storefront_headers_rejected',
  });

  const errors = cera({
    mutate: (page) => {
      page.errors = [{ message: 'Merchant Registry Message is not found' }];
    },
  });
  await assert.rejects(adapter.run(context(errors)), { name: 'AdapterError', reason: 'graphql_errors' });

  const views = viewsOf('graphql-search.json');
  const conflicting = cera({
    search: views.map((v) => (v.sku === '2026_10_FootLocker' ? { ...v, inStock: !v.inStock } : v)),
  });
  await assert.rejects(adapter.run(context(conflicting)), {
    name: 'AdapterError',
    reason: 'conflicting_product',
  });

  const pages = cera({
    mutate: (page, body) => {
      if (body.operation === 'PublicSearch') page.data.productSearch.items.pop();
    },
  });
  await assert.rejects(adapter.run(context(pages)), (error: unknown) => error instanceof AdapterError);

  const budget = cera({
    editions: { [SELECT_EDITION]: { body: '' } },
  });
  const request = budget.request.bind(budget);
  budget.request = async (req) => {
    if (req.url === SELECT_EDITION) throw new TransportError('budget', req.url, 'request budget exhausted');
    return request(req);
  };
  await assert.rejects(adapter.run(context(budget)), { name: 'TransportError' });
});

test('degraded sources: unreadable index, missing edition and a not-yet-published issue stay due', async () => {
  const brokenIndex = await adapter.run(
    context(cera({ index: { status: 503, body: '' } }), { due: ['CeraSelect', 'Enjoy'] }),
  );
  assert.equal(brokenIndex.partial, true);
  assert.deepEqual(
    brokenIndex.coverage.filter((c) => c.status === 'failed').map((c) => c.sourceKey),
    ['CeraSelect', 'Enjoy'],
  );
  assert.ok(brokenIndex.coverage.every((c) => c.status !== 'failed' || c.note));

  const editionDown = await adapter.run(
    context(cera({ editions: { [ENJOY_EDITION]: { body: '<html></html>' } } }), {
      due: ['CeraSelect', 'Enjoy'],
    }),
  );
  const coverage = Object.fromEntries(editionDown.coverage.map((c) => [c.sourceKey, c]));
  assert.equal(coverage.CeraSelect?.status, 'failed');
  assert.equal(coverage.CeraSelect?.note, NOTES.editionUnavailable('CeraSelect'));
  assert.equal(coverage.Enjoy?.status, 'ok');

  // On 31 March 2027 the index still lists the September 2026 issue: read, but the slot is not met.
  const pending = await adapter.run(
    context(cera(), { due: ['CeraSelect'], now: new Date('2027-03-31T08:00:00Z') }),
  );
  assert.deepEqual(
    pending.coverage.find((c) => c.sourceKey === 'CeraSelect'),
    {
      sourceKey: 'CeraSelect',
      status: 'degraded',
      note: NOTES.editionPending('CeraSelect'),
    },
  );

  const sitemap = await adapter.run(
    context(
      cera({
        sitemap: {
          body: `<urlset><url><loc>${shop('sitemap-only')}</loc></url><url><loc>${shop('neuhaus')}</loc></url></urlset>`,
        },
      }),
      { due: ['webshop', 'sitemap'] },
    ),
  );
  assert.equal(sitemap.coverage.find((c) => c.sourceKey === 'sitemap')?.status, 'ok');
  assert.ok(byUrl(sitemap.offers, shop('sitemap-only'))?.data.sources?.some((s) => s.type === 'sitemap'));
  assert.ok(byTitle(sitemap.offers, 'Neuhaus').data.sources?.some((s) => s.type === 'sitemap'));
  const invalid = await adapter.run(
    context(cera({ sitemap: { body: '<html>oops</html>' } }), { due: ['sitemap'] }),
  );
  assert.equal(invalid.coverage.find((c) => c.sourceKey === 'sitemap')?.status, 'failed');
});

// ---------------------------------------------------------------------------------------------
// Previous state: carry-over, partial runs, folding

test('a missing SKU is carried over once with its last data, unconfirmed, then left to the lifecycle', async () => {
  const first = await adapter.run(context(cera()));
  const neuhaus = byTitle(first.offers, 'Neuhaus');
  const category = viewsOf('graphql-category.json');
  const search = viewsOf('graphql-search.json');
  const without = (views: View[]) => views.filter((v) => v.sku !== '2026_09_Neuhaus');
  const second = await adapter.run(
    context(cera({ category: without(category), search: without(search) }), {
      previous: asPrevious(first.offers),
      due: ['webshop', 'sitemap'],
    }),
  );
  const kept = second.offers.find((o) => o.localId === neuhaus.localId);
  assert.ok(kept);
  assert.equal(kept.carriedOver, true);
  assert.equal(kept.data.availability?.verification, 'unconfirmed');
  assert.equal(kept.data.availability?.stock, 'sold_out');
  assert.equal(kept.data.availability?.checkedAt, neuhaus.data.availability?.checkedAt);
  assert.match(kept.data.availability?.reason ?? '', /Niet opnieuw aangetroffen/);
  assert.deepEqual(kept.curated, neuhaus.curated, 'identity survives the grace run');
  assert.equal(kept.adapterState?.misses, 1);
  assert.ok(
    kept.data.sources?.some((s) => s.type === 'magazine'),
    'current edition source kept',
  );
  assert.equal(second.stats.missing_products, 1);
  assertValidOffers(second.offers);

  const third = await adapter.run(
    context(cera({ category: without(category), search: without(search) }), {
      previous: asPrevious(second.offers),
      due: ['webshop', 'sitemap'],
    }),
  );
  assert.equal(
    third.offers.some((o) => o.localId === neuhaus.localId),
    false,
  );
  assert.equal(
    byUrl(third.offers, shop('neuhaus')),
    undefined,
    'a vanished SKU does not come back as a URL-only record via an old magazine source',
  );
});

test('partial run: only a magazine is due → products rebuilt from previous, new references added', async () => {
  const first = await adapter.run(context(cera(), { due: ['webshop', 'sitemap', 'CeraSelect'] }));
  assert.equal(byUrl(first.offers, shop('foodbag-2026')), undefined);
  const http = cera();
  const second = await adapter.run(
    context(http, {
      previous: asPrevious(first.offers),
      due: ['Enjoy'],
      now: new Date('2027-06-02T08:00:00Z'),
    }),
  );
  assert.equal(second.partial, true);
  assert.equal(second.sourceCheckedAt, undefined);
  assert.deepEqual(
    http.calls.map((c) => c.label),
    ['magazine-index', 'magazine:Enjoy'],
  );
  // The 2026 ENJOY issue is read, but on 2 June 2027 the 2027 issue is still missing.
  assert.equal(second.coverage.find((c) => c.sourceKey === 'Enjoy')?.status, 'degraded');
  assert.equal(second.coverage.find((c) => c.sourceKey === 'webshop')?.status, 'skipped');

  for (const product of first.offers.filter((o) => o.localId.startsWith('sku:'))) {
    const rebuilt = second.offers.find((o) => o.localId === product.localId);
    assert.ok(rebuilt, product.data.title);
    assert.equal(rebuilt.carriedOver, true);
    assert.deepEqual(rebuilt.curated, product.curated);
    assert.deepEqual(rebuilt.data.categories, product.data.categories);
    assert.deepEqual(rebuilt.adapterState, product.adapterState);
  }
  const airbnb = byTitle(second.offers, 'Airbnb');
  assert.ok(
    airbnb.data.sources?.some((s) => s.type === 'catalogue'),
    'catalogue source kept in partial runs',
  );
  assert.ok(airbnb.data.sources?.some((s) => s.url === ENJOY_EDITION && s.page === 14));
  const foodbag = byUrl(second.offers, shop('foodbag-2026'));
  assert.ok(foodbag);
  assert.equal(foodbag.carriedOver, undefined);
  const rum = byUrl(second.offers, shop('j-bally-rum'));
  assert.equal(rum?.carriedOver, true, 'CeraSelect references are carried over untouched');
  assertValidOffers(second.offers);
});

test('URL-only references fold into a later SKU with the same URL; superseded editions expire', async () => {
  const synthetic = productFixture(1, { url: shop('j-bally-rum'), name: 'J. Bally Rum' });
  const first = await adapter.run(context(cera(), { due: ['CeraSelect'] }));
  const rumRef = byUrl(first.offers, shop('j-bally-rum'));
  assert.ok(rumRef?.localId.startsWith('url:'));

  const search = [...viewsOf('graphql-search.json'), synthetic];
  const second = await adapter.run(
    context(cera({ search }), { previous: asPrevious(first.offers), due: ['webshop', 'sitemap'] }),
  );
  const rum = second.offers.filter(
    (o) => o.data.link.kind === 'absolute' && o.data.link.url === shop('j-bally-rum'),
  );
  assert.equal(rum.length, 1);
  assert.equal(rum[0]?.localId, skuLocalId('synthetic_1'));
  assert.ok(rum[0]?.data.sources?.some((s) => s.type === 'magazine' && s.page === 38));
  assert.deepEqual(rum[0]?.adapterState?.aliases, [rumRef?.localId]);
  assert.ok(second.stats.folded_references && second.stats.folded_references >= 1);

  // A newer CeraSelect issue supersedes the old one: references only in the old issue expire.
  const next = 'https://magazines.cera.coop/CeraSelect/NL/2027/3/CeraSelect_2027_1_NL_ABCDEF12.html';
  const index = fixture('magazine-index.html').replace(SELECT_EDITION, next);
  const third = await adapter.run(
    context(
      cera({
        index: { body: index },
        editions: {
          [next]: {
            body: '<li class="page" data-name="2"><a href="https://voordelen.cera.coop/new-offer">x</a></li>',
          },
        },
      }),
      { previous: asPrevious(second.offers), due: ['CeraSelect'], now: new Date('2027-04-01T08:00:00Z') },
    ),
  );
  assert.equal(third.coverage.find((c) => c.sourceKey === 'CeraSelect')?.status, 'ok');
  assert.ok(byUrl(third.offers, shop('new-offer')));
  assert.equal(
    third.offers.some((o) => o.localId === rumRef?.localId),
    false,
  );
  const product = byUrl(third.offers, shop('j-bally-rum'));
  assert.equal(product?.localId, skuLocalId('synthetic_1'));
  assert.deepEqual(
    product?.data.sources?.map((s) => s.type),
    ['catalogue'],
  );
  const select = 'https://magazines.cera.coop/CeraSelect/NL/2026/9/CeraSelect_2026_2_NL_CJBY54V8R.html';
  assert.equal(byUrl(third.offers, shop('sterkstokers-boeremelk')), undefined, `only in ${select}`);
  const neuhaus = byTitle(third.offers, 'Neuhaus');
  assert.equal(
    neuhaus.data.sources?.some((s) => s.url === SELECT_EDITION),
    false,
    'superseded edition sources are dropped',
  );
});
