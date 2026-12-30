import assert from 'node:assert/strict';
import test from 'node:test';
import { AdapterError, type PlanContext, TransportError } from '@benefits-scanner/backend/contract';
import { adapter, LOGIN_KEY, NOTES } from '../ingest/index.ts';
import { DUE_AFTER_MS } from '../ingest/schedule.ts';
import { OVERVIEW_URL, ROBOTS_URL } from '../ingest/urls.ts';
import { assertValidOffers, context, FIXTURE_CODES, fixture, luminus, memoryLogger, NOW } from './helpers.ts';

function plan(lastSuccessAt: string | null, now: string, force = false): string[] {
  const ctx: PlanContext = {
    now: () => new Date(now),
    force,
    schedule: new Map(
      lastSuccessAt === null
        ? []
        : [
            [
              'overview',
              { sourceKey: 'overview', lastSuccessAt, lastAttemptAt: lastSuccessAt, lastStatus: 'ok' },
            ],
          ],
    ),
  };
  return adapter.sources(ctx);
}

const rejects = (promise: Promise<unknown>, reason: string) =>
  assert.rejects(promise, (error: unknown) => error instanceof AdapterError && error.reason === reason);

/** Fixture page with its flight data rewritten (keeps the chunk/escape structure intact). */
function rewritten(edit: (stream: string) => string): string {
  const html = fixture('overview.html');
  const chunks = [...html.matchAll(/<script>self\.__next_f\.push\((\[1,[\s\S]*?\])\)<\/script>/g)];
  const stream = chunks.map((m) => JSON.parse(m[1] as string)[1] as string).join('');
  const first = html.indexOf(chunks[0]?.[0] as string);
  const last = chunks.at(-1) as RegExpExecArray;
  const push = `<script>self.__next_f.push(${JSON.stringify([1, edit(stream)])})</script>`;
  return html.slice(0, first) + push + html.slice((last.index as number) + last[0].length);
}

// ---------------------------------------------------------------------------------------------
// Schedule

test('schedule: daily, 20 h after the last success; forced runs always fetch', () => {
  assert.deepEqual(plan(null, '2026-12-30T04:15:00Z'), ['overview']);
  assert.deepEqual(plan('2026-12-30T04:15:00Z', '2026-12-30T23:00:00Z'), []);
  assert.deepEqual(plan('2026-12-30T04:15:00Z', '2026-12-31T04:15:00Z'), ['overview']);
  assert.deepEqual(plan('2026-12-30T04:15:00Z', '2026-12-30T05:00:00Z', true), ['overview']);
  assert.equal(DUE_AFTER_MS, 20 * 3600_000);
});

// ---------------------------------------------------------------------------------------------
// Full run

test('run: robots + one overview request yield every live deal', async () => {
  const http = luminus();
  const log = memoryLogger();
  const result = await adapter.run(context(http, { log }));
  assert.deepEqual(
    http.calls.map((c) => [c.url, c.label]),
    [
      [ROBOTS_URL, 'robots'],
      [OVERVIEW_URL, 'overview'],
    ],
  );
  assert.equal(result.partial, undefined);
  assert.deepEqual(result.coverage, [
    { sourceKey: 'overview', status: 'ok' },
    { sourceKey: LOGIN_KEY, status: 'limited', note: NOTES.login },
  ]);
  assert.equal(result.sourceCheckedAt, '2026-12-30T04:15:00Z');
  assert.deepEqual(
    result.offers.map((o) => o.localId),
    ['AEG', 'bolcom', 'brita', 'gamma', 'hm', 'luminus-zonnepanelen', 'pizza_hut', 'samsung'],
  );
  assertValidOffers(result.offers);
  for (const offer of result.offers) {
    assert.equal(
      offer.data.link.kind === 'absolute' && offer.data.link.url,
      `https://www.luminus.be/nl/prive/extras/${offer.localId}/`,
    );
    assert.equal(offer.data.availability?.ordering, 'unknown');
    for (const domain of offer.scrapedDomains) assert.doesNotMatch(domain.hostname, /luminus\.be$/);
  }
  assert.deepEqual(result.stats, {
    'category:Energie-efficiëntie / Elektro': 4,
    'category:Keuken / Eten en drinken': 4,
    'category:Lifestyle / Fashion / Beauty / Deco': 3,
    'category:Multimedia / Entertainment': 2,
    'category:DIY / Tuin / Home': 4,
    'category:Bouwen en verbouwen': 1,
    items: 10,
    listed: 10,
    cards: 8,
    cards_missing: 0,
    offers: 8,
    expired: 1,
    malformed: 1,
    quarantined: 0,
    scraped_domains: 4,
    requests: 2,
  });
  assert.ok(log.lines.some((l) => l.level === 'warn' && l.msg.includes('malformed')));
  // Login-gated codes never reach the offers.
  const published = JSON.stringify(result.offers);
  for (const code of FIXTURE_CODES) assert.ok(!published.includes(code), code);
});

test('run: merchant domains per deal (buttons, inline links, text mentions, Luminus own product)', async () => {
  const result = await adapter.run(context(luminus()));
  const domains = Object.fromEntries(
    result.offers.map((o) => [
      o.localId,
      o.scrapedDomains.map((d) => `${d.hostname}${d.includeSubdomains ? '*' : ''}`),
    ]),
  );
  assert.deepEqual(domains, {
    AEG: [],
    bolcom: ['bol.com'],
    brita: ['brita.be'],
    gamma: [],
    hm: ['www2.hm.com', 'hm.com'],
    'luminus-zonnepanelen': [],
    pizza_hut: [],
    samsung: ['shop.samsung.com', 'samsung.com'],
  });
  const bol = result.offers.find((o) => o.localId === 'bolcom');
  assert.equal(bol?.scrapedDomains[0]?.relationship, 'direct_platform_benefit');
  const samsung = result.offers.find((o) => o.localId === 'samsung');
  assert.equal(samsung?.data.merchant.name, 'Samsung');
  assert.equal(samsung?.data.ordering?.endDate, '2026-12-31');
  assert.deepEqual(samsung?.adapterState, {
    v: 1,
    slug: 'samsung',
    sanityId: '1ed43100-538e-4a63-b4d6-322de8d026a7',
    rev: 'u0E9BBWDGspIXzEcdTyDqi',
    updatedAt: '2025-12-29T10:45:24Z',
  });
});

test('run: a deal past its end date is skipped (counted as expired)', async () => {
  // 31 December 23:30 Brussels is still the last valid day of the fixture deals.
  const lastDay = await adapter.run(context(luminus(), { now: new Date('2026-12-31T22:30:00Z') }));
  assert.equal(lastDay.offers.length, 8);
  assert.equal(lastDay.stats?.expired, 1);
  // 1 January 00:30 Brussels: the deals ending 31/12/2026 are gone. GAMMA's text says "tot 31/12/2026"
  // but Luminus still lists it with a later Sanity end date, so it stays (with that date).
  const january = await adapter.run(context(luminus(), { now: new Date('2026-12-31T23:30:00Z') }));
  assert.deepEqual(
    january.offers.map((o) => [o.localId, o.data.ordering?.endDate]),
    [['gamma', '2027-12-31']],
  );
  assert.equal(january.stats?.expired, 8);
  // Nothing usable is a failure, not an empty feed.
  await rejects(adapter.run(context(luminus(), { now: new Date('2028-01-01T04:15:00Z') })), 'no_deals');
});

test('run: not due → no request, partial, previous offers kept by the runner', async () => {
  const http = luminus();
  const result = await adapter.run(context(http, { due: [] }));
  assert.equal(http.calls.length, 0);
  assert.equal(result.partial, true);
  assert.deepEqual(result.coverage, [{ sourceKey: 'overview', status: 'skipped' }]);
});

// ---------------------------------------------------------------------------------------------
// Failures never publish a partial catalogue

test('run: robots.txt rules are honoured', async () => {
  const disallowed = luminus({ robots: { body: 'User-agent: *\nDisallow: /nl/prive/' } });
  await rejects(adapter.run(context(disallowed)), 'robots_disallowed');
  assert.equal(disallowed.calls.length, 1);
  const missing = luminus({ robots: { status: 404, body: '' } });
  assert.equal((await adapter.run(context(missing))).offers.length, 8);
  await rejects(adapter.run(context(luminus({ robots: { status: 503 } }))), 'robots_unavailable');
  await rejects(adapter.run(context(luminus({ robots: new Error('socket hang up') }))), 'robots_unavailable');
});

test('run: challenge, HTTP errors and transport budget errors are fatal', async () => {
  await rejects(
    adapter.run(context(luminus({ overview: { status: 403, challenge: true, body: '' } }))),
    'challenge',
  );
  await rejects(adapter.run(context(luminus({ overview: { status: 500, body: '' } }))), 'http_status');
  await assert.rejects(
    adapter.run(context(luminus({ overview: new TransportError('budget', OVERVIEW_URL, 'maxBytes') }))),
    TransportError,
  );
});

test('run: unparseable, empty or incomplete overview is fatal', async () => {
  await rejects(
    adapter.run(context(luminus({ overview: { body: '<html>maintenance</html>' } }))),
    'no_flight_data',
  );
  const noPage = rewritten((s) => s.replaceAll('extrasOverviewPage', 'somethingElse'));
  await rejects(adapter.run(context(luminus({ overview: { body: noPage } }))), 'no_overview_page');
  const empty = rewritten((s) => s.replace(/"items":\[.*?\]\}\}\]\n2d:/s, '"items":[]}}]\n2d:'));
  await rejects(adapter.run(context(luminus({ overview: { body: empty } }))), 'empty_overview');
  const counter = fixture('overview.html').replace('Ontdek hier de 10 ', 'Ontdek hier de 30 ');
  await rejects(adapter.run(context(luminus({ overview: { body: counter } }))), 'incomplete_overview');
  const broken = rewritten((s) => s.replaceAll('"_type":"extrasItem"', '"_type":"brokenItem"'));
  await rejects(adapter.run(context(luminus({ overview: { body: broken } }))), 'no_deals');
});

test('run: a deal failing the feed schema is quarantined, the rest is kept', async () => {
  const body = rewritten((s) =>
    s.replace(
      '"shortTitle":"Tot 30% op een selectie Samsung-producten"',
      `"shortTitle":"${'x'.repeat(400)}"`,
    ),
  );
  const result = await adapter.run(context(luminus({ overview: { body } })));
  const samsung = result.offers.find((o) => o.localId === 'samsung');
  assert.match(samsung?.quarantined ?? '', /langer dan toegestaan/);
  assert.equal(result.stats?.quarantined, 1);
  assert.equal(result.offers.filter((o) => !o.quarantined).length, 7);
});

test('adapter: identity, origins, polite budgets', () => {
  assert.equal(adapter.id, 'luminus');
  assert.deepEqual(adapter.origins, ['https://www.luminus.be']);
  assert.deepEqual(adapter.budgets.perOrigin, { concurrency: 1, minIntervalMs: 1000 });
  assert.ok(adapter.budgets.maxRequests <= 6);
  assert.equal(NOW.toISOString(), '2026-12-30T04:15:00.000Z');
});
