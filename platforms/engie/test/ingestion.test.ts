import assert from 'node:assert/strict';
import test from 'node:test';
import { AdapterError, type PlanContext, TransportError } from '@benefits-scanner/backend/contract';
import { adapter, NOTES } from '../ingest/index.ts';
import { extractContent } from '../ingest/parse.ts';
import { OVERVIEW_URL } from '../ingest/urls.ts';
import {
  asPrevious,
  assertValidOffers,
  byId,
  context,
  fakeTransport,
  fixture,
  hosts,
  memoryLogger,
  NOW,
  type Reply,
} from './helpers.ts';

const HTML = { 'content-type': 'text/html; charset=utf-8' };
const site = (reply: Reply = { body: fixture('overview.html'), headers: HTML }) =>
  fakeTransport((req) => (req.url === OVERVIEW_URL ? reply : undefined));

function plan(lastSuccessAt: string | null, now: string, force = false): string[] {
  const ctx: PlanContext = {
    now: () => new Date(now),
    force,
    schedule: new Map(
      lastSuccessAt
        ? [
            [
              'overview',
              { sourceKey: 'overview', lastSuccessAt, lastAttemptAt: lastSuccessAt, lastStatus: 'ok' },
            ],
          ]
        : [],
    ),
  };
  return adapter.sources(ctx);
}

test('schedule: the overview is due once per Brussels day', () => {
  assert.deepEqual(plan(null, '2026-12-31T04:00:00Z'), ['overview']);
  assert.deepEqual(plan('2026-12-31T04:00:00Z', '2026-12-31T20:00:00Z'), []);
  // 23:00 UTC on 31 Dec is already 1 Jan in Brussels.
  assert.deepEqual(plan('2026-12-31T04:00:00Z', '2026-12-31T23:00:00Z'), ['overview']);
  assert.deepEqual(plan('2026-12-31T04:00:00Z', '2026-12-31T05:00:00Z', true), ['overview']);
});

test('ingestion: one polite request, full inventory, honest coverage', async () => {
  const http = site();
  const log = memoryLogger();
  const result = await adapter.run(context(http, { log }));
  assert.equal(http.calls.length, 1);
  assert.equal(http.calls[0]?.url, OVERVIEW_URL);
  assert.equal(http.calls[0]?.label, 'overview');
  assert.ok((http.calls[0]?.maxBytes ?? 0) >= 1024 * 1024);
  assert.deepEqual(adapter.origins, ['https://www.engie.be']);
  assert.deepEqual(adapter.budgets.perOrigin, { concurrency: 1, minIntervalMs: 1000 });
  assert.equal(adapter.secrets.length, 0);

  const published = result.offers.filter((o) => !o.quarantined);
  assertValidOffers(published);
  assert.equal(published.length, 19);
  assert.equal(result.partial, undefined);
  assert.equal(result.sourceCheckedAt, NOW.toISOString().replace('.000Z', 'Z'));
  assert.equal(result.stats.expected, 19);
  assert.equal(result.stats.offers, 19);
  assert.equal(result.stats.requests, 1);
  assert.deepEqual(result.coverage, [
    { sourceKey: 'overview', status: 'degraded', note: NOTES.malformed(2) },
    { sourceKey: 'edenred', status: 'limited', note: NOTES.edenred },
  ]);
  assert.ok(log.lines.some((l) => l.msg === 'engie: malformed deals'));
  assert.equal(new Set(result.offers.map((o) => o.localId)).size, result.offers.length);
  assert.deepEqual(hosts(byId(published, 'deal:lenovo')), ['lenovo.com']);
});

/** The fixture with its embedded content rewritten (same page shape as live). */
function withContent(
  edit: (content: { benefits: Record<string, Record<string, unknown>[]> }) => void,
): string {
  const html = fixture('overview.html');
  const content = extractContent(html) as { benefits: Record<string, Record<string, unknown>[]> };
  edit(content);
  return html.replace(
    /(\.content = )\{[\s\S]*\};\n\}/,
    (_, head: string) => `${head}${JSON.stringify(content)};\n}`,
  );
}

test('ingestion: a clean page is ok; ids are stable across reorderings', async () => {
  const clean = withContent((content) => {
    for (const [key, list] of Object.entries(content.benefits)) {
      content.benefits[key] = list.filter(
        (deal) => typeof deal.url === 'string' && deal.url !== 'synthetic-broken',
      );
    }
  });
  const first = await adapter.run(context(site({ body: clean, headers: HTML })));
  assert.deepEqual(first.coverage[0], { sourceKey: 'overview', status: 'ok' });
  assert.equal(first.stats.offers, 19);
  const reordered = withContent((content) => {
    const entries = Object.entries(content.benefits).reverse();
    content.benefits = Object.fromEntries(entries.map(([key, list]) => [key, [...list].reverse()]));
  });
  const a = await adapter.run(context(site()));
  const b = await adapter.run(context(site({ body: reordered, headers: HTML })));
  assert.deepEqual(b.offers, a.offers);
});

test('ingestion: blocked or unreachable page keeps the stored inventory (partial, failed)', async () => {
  const previous = asPrevious((await adapter.run(context(site()))).offers);
  for (const reply of [
    { status: 403, body: 'Forbidden' },
    { status: 200, body: '<html>Request unsuccessful. Incapsula incident ID: 1</html>' },
    { status: 200, body: '<html></html>', challenge: true },
  ] satisfies Reply[]) {
    const result = await adapter.run(context(site(reply), { previous }));
    assert.equal(result.partial, true);
    assert.deepEqual(result.offers, []);
    assert.deepEqual(result.coverage[0], {
      sourceKey: 'overview',
      status: 'failed',
      note: NOTES.overviewBlocked,
    });
  }
  const down = await adapter.run(context(site({ status: 503, body: '' }), { previous }));
  assert.deepEqual(down.coverage[0], {
    sourceKey: 'overview',
    status: 'failed',
    note: NOTES.overviewUnavailable,
  });
  const network = fakeTransport(() => new TransportError('network', OVERVIEW_URL, 'ECONNRESET'));
  const lost = await adapter.run(context(network, { previous }));
  assert.equal(lost.partial, true);
  assert.equal(lost.coverage[0]?.status, 'failed');
});

test('ingestion: no previous inventory, redesign or empty page fail loudly', async () => {
  await assert.rejects(adapter.run(context(site({ status: 403, body: '' }))), AdapterError);
  await assert.rejects(
    adapter.run(context(site({ body: '<html><body>Nieuwe site</body></html>' }), { previous: [] })),
    (error: unknown) => error instanceof AdapterError && error.reason === 'content_missing',
  );
  // Every deal ended: nothing publishable.
  await assert.rejects(
    adapter.run(context(site(), { now: new Date('2028-06-01T00:00:00Z') })),
    (error: unknown) => error instanceof AdapterError && error.reason === 'no_deals',
  );
  await assert.rejects(
    adapter.run(context(fakeTransport(() => new TransportError('budget', OVERVIEW_URL, 'over budget')))),
    TransportError,
  );
});

test('ingestion: not due → no requests, partial skip', async () => {
  const http = site();
  const result = await adapter.run(context(http, { due: [] }));
  assert.equal(http.calls.length, 0);
  assert.equal(result.partial, true);
  assert.deepEqual(result.coverage, [{ sourceKey: 'overview', status: 'skipped' }]);
});

test('ingestion: a deal that ends drops out; the day after, the rest is unchanged', async () => {
  const today = await adapter.run(context(site()));
  const tomorrow = await adapter.run(context(site(), { now: new Date('2027-01-01T04:00:00Z') }));
  const ids = (r: typeof today) => r.offers.filter((o) => !o.quarantined).map((o) => o.localId);
  assert.ok(ids(today).includes('deal:gamma-vouchers'));
  assert.ok(!ids(tomorrow).includes('deal:gamma-vouchers'));
  assert.equal(tomorrow.stats.filtered_expired, 2);
  assert.deepEqual(
    ids(tomorrow),
    ids(today).filter((id) => id !== 'deal:gamma-vouchers'),
  );
});
