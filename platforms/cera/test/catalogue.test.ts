import assert from 'node:assert/strict';
import test from 'node:test';
import { AdapterError } from '@benefits-scanner/backend/contract';
import {
  type CatalogueClient,
  collectCatalogue,
  collectCategories,
  collectCategoryMembers,
} from '../ingest/catalogue.ts';
import { content } from '../ingest/content.ts';
import { discoverEditions, discoverMagazine, parseSitemap } from '../ingest/discovery.ts';
import {
  catalogueHeaders,
  discoverHeaders,
  PINNED_STOREFRONT,
  parseStorefrontConfig,
} from '../ingest/headers.ts';
import { MAGAZINE_INDEX, promotionUrl, SITEMAP_URL } from '../ingest/urls.ts';
import {
  CHECKED,
  ENJOY_EDITION,
  fakeTransport,
  fixture,
  graphqlBody,
  JSON_HEADERS,
  pageFixture,
  productFixture,
  SELECT_EDITION,
  type SearchPage,
} from './helpers.ts';

const edition = 'https://magazines.cera.coop/CeraSelect/NL/2026/9/synthetic.html';

function client(mutate: (page: SearchPage, cp: number) => void = () => {}) {
  const http = fakeTransport((req) => {
    const { variables } = graphqlBody(req);
    const page = pageFixture(variables.cp);
    mutate(page, variables.cp ?? 0);
    return { headers: JSON_HEADERS, body: JSON.stringify(page) };
  });
  const c: CatalogueClient = {
    http,
    headers: catalogueHeaders(PINNED_STOREFRONT),
    now: () => new Date(CHECKED),
  };
  return { http, client: c };
}

test('source HTML becomes inert decoded text, omitting script/style/SVG/template content', () => {
  const result = content(
    '<style>bad-css</style><script>bad-js</script><svg><text>bad-svg</text></svg><template>bad-template</template><p>A &amp; B</p>tail <strong>25%</strong><br>Only in shops<a href="javascript:bad()">x</a><a href="https://example.com/">site</a>',
  );
  assert.equal(result.text.includes('bad-'), false);
  assert.match(result.text, /A & B\ntail 25%\nOnly in shops/);
  assert.deepEqual(result.links, ['https://example.com/']);
  assert.equal(content('&lt;img src=x onerror=bad()&gt;').text, '<img src=x onerror=bad()>');
  assert.throws(() => content('x'.repeat(4 * 1024 * 1024 + 1)), /limit/);
});

test('promotion identities exclude private/utility routes and strip only tracking parameters', () => {
  assert.equal(
    promotionUrl('https://voordelen.cera.coop/offer/?utm_source=edition#details'),
    'https://voordelen.cera.coop/offer',
  );
  for (const url of [
    'https://voordelen.cera.coop/alle-voordelen',
    'https://voordelen.cera.coop/%61lle-voordelen',
    'https://voordelen.cera.coop/alle-voordelen/shopping',
    'https://voordelen.cera.coop/private-sales',
    'https://voordelen.cera.coop/customer/account',
    'https://voordelen.cera.coop/%63ustomer',
    'https://voordelen.cera.coop/a?token=secret',
    'https://evil.example/offer',
    'http://voordelen.cera.coop/offer',
  ]) {
    assert.equal(promotionUrl(url), null, url);
  }
});

test('catalogue pagination follows source page totals, checks counts and keeps the public visibility filter', async () => {
  const { http, client: c } = client();
  const result = await collectCatalogue(c, 'search');
  assert.equal(result.count, 25);
  assert.equal(result.pages, 2);
  assert.equal(result.products.length, 25);
  const bodies = http.calls.map(graphqlBody);
  assert.deepEqual(
    bodies.map((b) => b.variables.cp),
    [1, 2],
  );
  assert.match(bodies[0]?.query ?? '', /visibility.*Search.*Catalog, Search/);
  assert.match(bodies[0]?.query ?? '', /context: null/);
  const call = http.calls[0];
  assert.equal(call?.method, 'POST');
  assert.equal(call?.headers?.['x-api-key'], PINNED_STOREFRONT.apiKey);
  assert.equal(call?.headers?.['Magento-Environment-Id'], PINNED_STOREFRONT.environmentId);
  assert.equal(call?.headers?.Cookie, undefined);
});

test('partial/empty/drifting/duplicate catalogues and GraphQL errors fail closed with AdapterError', async () => {
  const cases: [string, (p: SearchPage, cp: number) => void][] = [
    ['catalogue_pagination', (p) => void p.data.productSearch.items.pop()],
    [
      'catalogue_pagination',
      (p, cp) => {
        if (cp === 2) p.data.productSearch.total_count = 26;
      },
    ],
    [
      'catalogue_pagination',
      (p, cp) => {
        if (cp === 2)
          (p.data.productSearch.items[0] as { productView: unknown }).productView = productFixture(0);
      },
    ],
    [
      'graphql_errors',
      (p) => {
        p.errors = [{ message: 'Merchant Registry Message is not found' }];
      },
    ],
    [
      'catalogue_count',
      (p) => {
        p.data.productSearch.total_count = 0;
      },
    ],
    [
      'catalogue_pagination',
      (p) => {
        p.data.productSearch.page_info = { current_page: 1, total_pages: 200 };
      },
    ],
    [
      'invalid_product',
      (p) => {
        (p.data.productSearch.items[0] as { productView: Record<string, unknown> }).productView.url =
          'https://127.0.0.1/private';
      },
    ],
    [
      'invalid_product',
      (p) => {
        (
          p.data.productSearch.items[0] as { productView: { attributes: unknown[] } }
        ).productView.attributes.push({ name: 'display_price', value: 'duplicate' });
      },
    ],
  ];
  for (const [reason, mutate] of cases) {
    const { client: c } = client(mutate);
    await assert.rejects(collectCatalogue(c, 'category'), (error: unknown) => {
      assert.ok(error instanceof AdapterError);
      assert.equal(error.reason, reason);
      return true;
    });
  }
});

test('rejected storefront headers and non-JSON answers fail closed', async () => {
  for (const [reply, reason] of [
    [
      { status: 403, headers: JSON_HEADERS, body: '{"title":"ErrInvalidAPIKey"}' },
      'storefront_headers_rejected',
    ],
    [
      { status: 200, headers: { 'content-type': 'text/html' }, body: '<html>challenge' },
      'catalogue_content_type',
    ],
    [{ status: 500, headers: JSON_HEADERS, body: '{}' }, 'catalogue_http'],
    [{ status: 200, headers: JSON_HEADERS, body: '{"data":' }, 'catalogue_json'],
  ] as const) {
    const http = fakeTransport(() => reply);
    const c: CatalogueClient = { http, headers: {}, now: () => new Date(CHECKED) };
    await assert.rejects(collectCatalogue(c, 'search'), { name: 'AdapterError', reason });
  }
});

test('menu categories are Dutch subcategories of alle-voordelen; member lists may be empty', async () => {
  const http = fakeTransport((req) => {
    const body = graphqlBody(req);
    if (body.operation === 'PublicMenu') return { headers: JSON_HEADERS, body: fixture('graphql-menu.json') };
    const page = pageFixture(
      body.variables.cp,
      body.variables.path === 'alle-voordelen/tuin' ? [] : [productFixture(1), productFixture(2)],
    );
    if (body.variables.path === 'alle-voordelen/tuin') {
      page.data.productSearch.page_info = { current_page: 1, total_pages: 0 };
    }
    return { headers: JSON_HEADERS, body: JSON.stringify(page) };
  });
  const c: CatalogueClient = { http, headers: {}, now: () => new Date(CHECKED) };
  const categories = await collectCategories(c);
  assert.ok(categories.length >= 8);
  assert.ok(categories.every((entry) => entry.path.startsWith('alle-voordelen/')));
  assert.ok(categories.some((entry) => entry.name === 'Eten & drinken'));
  assert.ok(
    categories.some((entry) => entry.name === 'Festivals & concerten'),
    'names are trimmed',
  );
  assert.equal(
    categories.some((entry) => entry.name === 'Default Category'),
    false,
  );
  assert.deepEqual(await collectCategoryMembers(c, { name: 'Tuin', path: 'alle-voordelen/tuin' }), []);
  assert.deepEqual(await collectCategoryMembers(c, { name: 'Cultuur', path: 'alle-voordelen/cultuur' }), [
    'synthetic_1',
    'synthetic_2',
  ]);
});

test('storefront CONFIG is parsed strictly; challenges and missing CONFIG fall back to pinned values', async () => {
  const config = (apiKey = PINNED_STOREFRONT.apiKey) => `<script>function catalogServicePlp() {
    const CONFIG = { endpoint: 'https://catalog-service.adobe.io/graphql', apiKey: '${apiKey}',
      environmentId: '${PINNED_STOREFRONT.environmentId}', websiteCode: 'cera_nl', storeCode: 'cera_nl_store',
      storeViewCode: 'nl' };
  }</script>`;
  assert.deepEqual(parseStorefrontConfig(config()), { ...PINNED_STOREFRONT });
  assert.equal(parseStorefrontConfig(config('not-a-key')), null);
  assert.equal(parseStorefrontConfig(config().replace('catalog-service.adobe.io', 'evil.example')), null);
  assert.equal(parseStorefrontConfig('<html></html>'), null);

  const run = (reply: Parameters<typeof fakeTransport>[0]) => discoverHeaders(fakeTransport(reply));
  const challenged = await run(() => ({ status: 403, challenge: true, body: 'Just a moment' }));
  assert.equal(challenged.origin, 'pinned');
  assert.equal(challenged.config, PINNED_STOREFRONT);
  assert.equal((await run(() => ({ status: 200, body: '<html></html>' }))).origin, 'pinned');
  assert.equal((await run(() => new Error('network'))).origin, 'pinned');
  const found = await run(() => ({ status: 200, body: config() }));
  assert.equal(found.origin, 'discovered');
  assert.equal(found.rotated, false);
  const rotated = await run(() => ({ status: 200, body: config('0'.repeat(32)) }));
  assert.equal(rotated.rotated, true);
  assert.equal(rotated.config.apiKey, '0'.repeat(32));
});

test('sitemap discovers candidates, supports bounded indexes and rejects entities', () => {
  const result = parseSitemap(
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://voordelen.cera.coop/no-image-offer</loc></url><url><loc>https://voordelen.cera.coop/customer/account</loc></url><url><loc>https://voordelen.cera.coop/alle-voordelen</loc></url></urlset>',
    SITEMAP_URL,
    CHECKED,
  );
  assert.equal(result.candidates.length, 1);
  assert.equal(result.excluded, 2);
  assert.deepEqual(result.candidates[0]?.source, { type: 'sitemap', url: SITEMAP_URL, checkedAt: CHECKED });
  const index = parseSitemap(
    `<sitemapindex><sitemap><loc>${SITEMAP_URL}</loc></sitemap></sitemapindex>`,
    SITEMAP_URL,
    CHECKED,
  );
  assert.deepEqual(index.children, [SITEMAP_URL]);
  assert.throws(
    () =>
      parseSitemap(
        '<!DOCTYPE x [<!ENTITY leak SYSTEM "file:///etc/passwd">]><urlset/>',
        SITEMAP_URL,
        CHECKED,
      ),
    /Unsafe/,
  );
  assert.throws(() => parseSitemap('<html>challenge</html>', SITEMAP_URL, CHECKED));
  assert.throws(
    () =>
      parseSitemap(
        '<sitemapindex><sitemap><loc>https://127.0.0.1/a.xml</loc></sitemap></sitemapindex>',
        SITEMAP_URL,
        CHECKED,
      ),
    /Unapproved/,
  );
});

test('magazine links keep edition/page evidence; malformed links are counted, not repaired', () => {
  const result = discoverMagazine(
    '<ul><li class="page" data-name="38"><div><a href="https://voordelen.cera.coop/j-bally-rum?utm_source=magazine">rum</a><a href="https:/voordelen.cera.coop/the-gardener-gin">malformed</a><a href="https://voordelen.cera.coop/customer/account">private</a></div></li></ul>',
    edition,
    CHECKED,
  );
  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0]?.source.page, 38);
  assert.equal(result.candidates[0]?.url, 'https://voordelen.cera.coop/j-bally-rum');
  assert.equal(result.malformedLinks, 1);
  assert.deepEqual(
    discoverEditions(
      `<a href="${edition}">NL</a><a href="https://magazines.cera.coop/Enjoy/FR/2026/5/no.html">FR</a>`,
      MAGAZINE_INDEX,
    ),
    [edition],
  );
});

test('live magazine index and edition fixtures: CeraSelect/ENJOY only, script links ignored', () => {
  assert.deepEqual(discoverEditions(fixture('magazine-index.html'), MAGAZINE_INDEX), [
    SELECT_EDITION,
    ENJOY_EDITION,
  ]);
  const result = discoverMagazine(fixture('edition-ceraselect.html'), SELECT_EDITION, CHECKED);
  const urls = result.candidates.map((c) => c.url);
  assert.equal(urls.includes('https://voordelen.cera.coop/scripted-link'), false);
  assert.equal(urls.includes('https://voordelen.cera.coop/the-gardener-gin'), false);
  assert.equal(result.malformedLinks, 1);
  const rum = result.candidates.find((c) => c.url === 'https://voordelen.cera.coop/j-bally-rum');
  assert.equal(rum?.source.page, 38);
  assert.equal(rum?.source.edition, 'CeraSelect/NL/2026/9');
  assert.ok(result.candidates.every((c) => c.source.page !== undefined));
});

test('first-party benefit pages on www.cera.coop are kept as candidates; editorial pages are not', () => {
  const page =
    'https://www.cera.coop/nl/particulieren/genieten-van-voordelen/voordelen-zoeken/synthetic-0_7253D8C1BA6E437CBDF7FB78B3E3442F';
  const result = discoverMagazine(
    `<li class="page" data-name="10"><a href="${page}?utm_source=magazine">offer</a><a href="https://www.cera.coop/nl/particulieren/nieuws/2026/editorial">not an offer</a></li>`,
    edition,
    CHECKED,
  );
  assert.deepEqual(
    result.candidates.map((c) => c.url),
    [page],
  );
});
