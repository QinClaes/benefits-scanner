import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  AdapterError,
  type HttpRequest,
  type PlanContext,
  type PreviousOffer,
  TransportError,
} from '@benefits-scanner/backend/contract';
import { validateOffer } from '@benefits-scanner/schema';
import { DETAIL_VERSION, fingerprintOf } from '../ingest/incremental.ts';
import { adapter, createAdapter, OVERRIDES, planCategories, resolveOrigins } from '../ingest/index.ts';
import { loadOverrides } from '../ingest/overrides.ts';
import { KNOWN_CATEGORIES } from '../ingest/parse.ts';
import {
  type CardSpec,
  context,
  type DetailSpec,
  detailPage,
  fakeTransport,
  HOST,
  LOGIN_OK,
  memoryLogger,
  NOW,
  navPage,
  overviewPage,
  page,
  type Reply,
  type Route,
} from './helpers.ts';

const CATS = [
  { id: 2814, label: 'Vouchers' },
  { id: 42, label: 'Tickets' },
  { id: 38, label: 'Elektro' },
];

interface Site {
  nav?: string;
  overviews?: Record<number, CardSpec[]>;
  details?: Record<string, DetailSpec | Reply | Error>;
  login?: Reply;
  homeLang?: string;
  override?: Route;
}

const DEFAULT_OVERVIEWS: Record<number, CardSpec[]> = {
  2814: [
    { id: '100', name: 'Brand Gift Cards', sub: 2815 },
    { id: '101', name: 'Shared', sub: 2816 },
  ],
  42: [{ id: '200', name: 'Concert', sub: 122 }],
  38: [
    { id: '101', name: 'Shared', sub: 139 },
    { id: '300', name: 'Gadget', sub: 144, discount: '15% korting' },
  ],
};

const DEFAULT_DETAILS: Record<string, DetailSpec> = {
  '100': {
    id: '100',
    name: 'Brand Gift Cards',
    ctas: ['https://be.vouchers-at-work.com/?p=x'],
    links: ['https://www.brand.be/'],
  },
  '101': { id: '101', name: 'Shared', ctas: ['https://shared.example.com/'] },
  '200': { id: '200', name: 'Concert', ctas: ['https://www.concert.be/tickets'] },
  '300': { id: '300', name: 'Gadget', benefit: '15% korting', ctas: ['https://gadget.be/'] },
};

/** Fake portal: tracks the UI language like the real one (switched by ?lang=). */
function site(spec: Site = {}) {
  let lang = spec.homeLang ?? 'nl';
  const overviews = spec.overviews ?? DEFAULT_OVERVIEWS;
  const details: Record<string, DetailSpec | Reply | Error> = { ...DEFAULT_DETAILS, ...spec.details };
  return fakeTransport((req: HttpRequest, path: string) => {
    const custom = spec.override?.(req, path);
    if (custom) return custom;
    if (path === '/login' && req.method === 'POST') return spec.login ?? LOGIN_OK;
    const m = /^\/\?lang=([a-z]{2})$/.exec(path);
    if (m?.[1]) lang = m[1];
    if (path === '/' || m) return { body: spec.nav ?? navPage(CATS, lang).replace(/"nl"/g, `"${lang}"`) };
    const ov = /^\/overview\/(\d+)$/.exec(path);
    if (ov) {
      const id = Number(ov[1]);
      // Live quirk: authenticated pages come back as 302 → / with the full page body.
      return { status: 302, headers: { location: '/' }, body: overviewPage(id, overviews[id] ?? []) };
    }
    const d = /^\/offer\/(\d+)\/cat\/\d+$/.exec(path);
    if (d?.[1]) {
      const entry = details[d[1]];
      if (!entry) return { status: 404, body: page('<h1>Niet gevonden</h1>') };
      if (entry instanceof Error) return entry;
      if ('id' in entry) return { status: 302, headers: { location: '/' }, body: detailPage(entry) };
      return entry;
    }
    return undefined;
  });
}

function previousFrom(offer: {
  localId: string;
  data: unknown;
  scrapedDomains: unknown;
  adapterState?: unknown;
}) {
  return {
    localId: offer.localId,
    data: offer.data,
    scrapedDomains: offer.scrapedDomains,
    adapterState: offer.adapterState ?? {},
    firstSeenAt: '2026-11-01T00:00:00.000Z',
    lastSeenAt: '2026-12-23T00:00:00.000Z',
  } as PreviousOffer;
}

const noOverrides = createAdapter({ overrides: new Map() });

describe('adapter shape', () => {
  it('declares origins, secrets and budgets', () => {
    assert.equal(adapter.id, 'benefitsatwork');
    assert.deepEqual(adapter.origins, ['https://cdn.mitarbeiterangebote.de']);
    assert.deepEqual(adapter.secrets, [
      'BENEFITSATWORK_EMAIL',
      'BENEFITSATWORK_PASSWORD',
      'BENEFITSATWORK_HOST',
    ]);
    assert.deepEqual(adapter.budgets.perOrigin, { concurrency: 2, minIntervalMs: 500 });
    assert.equal(adapter.budgets.maxRequests, 1500);
  });

  it('resolveOrigins accepts only https tenant subdomains of benefitsatwork.be', () => {
    assert.deepEqual(resolveOrigins({ BENEFITSATWORK_HOST: 'https://acme-1.benefitsatwork.be/' }), [
      'https://acme-1.benefitsatwork.be',
      'https://cdn.mitarbeiterangebote.de',
    ]);
    for (const bad of [
      '',
      'http://acme.benefitsatwork.be',
      'https://benefitsatwork.be',
      'https://acme.benefitsatwork.be.evil.example',
      'https://a.b.benefitsatwork.be',
      'https://acme.benefitsatwork.be:8443',
      'https://-acme.benefitsatwork.be',
    ]) {
      assert.throws(
        () => adapter.resolveOrigins({ BENEFITSATWORK_HOST: bad }),
        (err: unknown) => err instanceof AdapterError && err.reason === 'config',
        bad,
      );
    }
  });

  it('is due without a previous success, after 6 days, or on force', () => {
    const plan = (lastSuccessAt: string | null, force = false): string[] => {
      const ctx: PlanContext = {
        now: () => NOW,
        force,
        schedule: new Map(
          lastSuccessAt === null
            ? []
            : [
                [
                  'catalogue',
                  { sourceKey: 'catalogue', lastSuccessAt, lastAttemptAt: null, lastStatus: 'ok' },
                ],
              ],
        ),
      };
      return adapter.sources(ctx);
    };
    assert.deepEqual(plan(null), ['catalogue']);
    assert.deepEqual(plan('2026-12-24T04:00:00.000Z'), ['catalogue']);
    assert.deepEqual(plan('2026-12-24T04:00:01.000Z'), []);
    assert.deepEqual(plan('2026-12-29T04:00:00.000Z', true), ['catalogue']);
  });

  it('loads the curated overrides', () => {
    assert.equal(OVERRIDES.size, 51);
    assert.deepEqual(OVERRIDES.get('28055')?.domains, ['garmin-partner.com', 'garmin.com']);
    assert.throws(
      () => loadOverrides({ offers: [{ offerId: 1, name: 'X', domains: ['WWW.X.com'] }] }),
      /normalised/,
    );
    assert.throws(() => loadOverrides({ offers: [{ offerId: 'a', name: 'X', domains: [] }] }), /numeric/);
  });

  it('plans categories from the navigation and notes differences', () => {
    const same = planCategories(KNOWN_CATEGORIES.map((c) => ({ id: c.id, label: c.label.toUpperCase() })));
    assert.equal(same.categories[0]?.label, 'Reizen');
    assert.equal(same.stats.nav_categories_added, 0);
    const diff = planCategories([
      { id: 23, label: 'Reizen' },
      { id: 9999, label: 'Nieuw' },
    ]);
    assert.deepEqual(diff.stats, {
      nav_categories: 2,
      nav_fallback: 0,
      nav_categories_added: 1,
      nav_categories_missing: 10,
    });
    const fallback = planCategories([]);
    assert.equal(fallback.categories.length, 11);
    assert.equal(fallback.stats.nav_fallback, 1);
  });
});

describe('run', () => {
  it('logs in, reads overviews and details, and normalises offers', async () => {
    const http = site();
    const result = await noOverrides.run(context(http));
    const login = http.calls[0];
    assert.equal(login?.method, 'POST');
    assert.equal(login?.retry, false);
    assert.equal(login?.headers?.['content-type'], 'application/x-www-form-urlencoded');
    assert.match(login?.body ?? '', /loginData%5Bemail%5D=user%40example.invalid/);
    assert.ok(
      http.calls.every((c) => c.archive === false),
      'every request must opt out of archiving',
    );
    assert.ok(http.calls.slice(1).every((c) => c.headers?.cookie === 'CBG3FE=session-value'));
    assert.ok(http.calls.every((c) => c.url.startsWith(`${HOST}/`)));

    assert.deepEqual(
      result.offers.map((o) => o.localId),
      ['100', '101', '200', '300'],
    );
    const byId = new Map(result.offers.map((o) => [o.localId, o]));
    const shared = byId.get('101');
    assert.deepEqual(shared?.data.categories, ['Vouchers', 'Elektro']);
    assert.deepEqual(shared?.data.link, { kind: 'tenant-path', path: '/offer/101/cat/2816' });
    assert.equal(byId.get('100')?.data.type, 'voucher');
    assert.equal(byId.get('200')?.data.type, 'ticket');
    assert.equal(byId.get('300')?.data.type, 'discount');
    const gadget = byId.get('300');
    assert.equal(gadget?.data.title, 'Gadget: 15% korting');
    assert.equal(gadget?.data.benefit, '15% korting');
    assert.equal(gadget?.data.summary, 'Over Gadget.');
    assert.equal(gadget?.data.merchant.logoUrl, 'https://cdn.mitarbeiterangebote.de/v1/brand/logo/300.png');
    assert.deepEqual(
      byId.get('100')?.scrapedDomains.map((d) => d.hostname),
      ['brand.be'],
    );
    assert.equal(gadget?.adapterState?.detailFetchedAt, NOW.toISOString());
    assert.equal(
      gadget?.adapterState?.fingerprint,
      fingerprintOf({
        name: 'Gadget',
        path: '/offer/300/cat/144',
        logoUrl: 'https://cdn.mitarbeiterangebote.de/v1/brand/logo/300.png',
      }),
    );

    for (const offer of result.offers) {
      validateOffer(
        {
          ...offer.data,
          id: `benefitsatwork:${offer.localId}`,
          matching: [],
          firstSeenAt: '2026-12-30T04:00:00Z',
          contentHash: 'a'.repeat(64),
        },
        'offer',
        { platformId: 'benefitsatwork' },
      );
    }
    assert.deepEqual(result.coverage, [{ sourceKey: 'catalogue', status: 'ok' }]);
    assert.equal(result.stats['category:Vouchers'], 2);
    assert.equal(result.stats['category:Elektro'], 2);
    assert.equal(result.stats.offers, 4);
    assert.equal(result.stats.details_fetched, 4);
    assert.equal(result.stats.language_switched, 0);
  });

  it('switches an English account to Dutch for the run and restores it afterwards', async () => {
    const http = site({ homeLang: 'en' });
    await noOverrides.run(context(http));
    const paths = http.calls.map((c) => new URL(c.url).pathname + new URL(c.url).search);
    assert.equal(paths[1], '/');
    assert.equal(paths[2], '/?lang=nl');
    assert.equal(paths.at(-1), '/?lang=en');
  });

  it('fails with login_failed and the form error text', async () => {
    const body = page(`<form id="cbg-login--form"><div class="cbg3-form--item error">
      <small class="cbg3-form--error">Gelieve jouw invoer na te kijken.</small></div></form>`);
    const http = site({ login: { status: 200, headers: { 'set-cookie': 'CBG3FE=anon' }, body } });
    await assert.rejects(noOverrides.run(context(http)), (err: unknown) => {
      assert.ok(err instanceof AdapterError);
      assert.equal(err.reason, 'login_failed');
      assert.match(err.message, /Gelieve jouw invoer na te kijken/);
      assert.doesNotMatch(err.message, /example\.invalid|not-a-real-password/);
      return true;
    });
    assert.equal(http.calls.length, 1, 'no retry, no further requests');
  });

  it('fails with config when credentials are missing', async () => {
    const ctx = context(site());
    await assert.rejects(
      noOverrides.run({ ...ctx, secrets: { BENEFITSATWORK_HOST: HOST } }),
      (err: unknown) => err instanceof AdapterError && err.reason === 'config',
    );
  });

  it('fails with session_lost on a 302 → /login mid-run (overview or detail)', async () => {
    for (const lost of ['/overview/42', '/offer/300/cat/144']) {
      const http = site({
        override: (_req, path) =>
          path === lost ? { status: 302, headers: { location: '/login' } } : undefined,
      });
      await assert.rejects(
        noOverrides.run(context(http)),
        (err: unknown) => err instanceof AdapterError && err.reason === 'session_lost',
        lost,
      );
    }
  });

  it('fails with empty_category when a category yields no cards', async () => {
    const http = site({ overviews: { ...DEFAULT_OVERVIEWS, 42: [] } });
    await assert.rejects(noOverrides.run(context(http)), (err: unknown) => {
      assert.ok(err instanceof AdapterError);
      assert.equal(err.reason, 'empty_category');
      assert.match(err.message, /42 \(Tickets\)/);
      return true;
    });
  });

  it('falls back to the known category list when the navigation is missing (degraded)', async () => {
    const overviews = Object.fromEntries(
      KNOWN_CATEGORIES.map((c, i) => [c.id, [{ id: String(500 + i), name: `Merchant ${i}` }]]),
    );
    const http = site({ nav: page('<h1>Home</h1>'), overviews, details: {} });
    const result = await noOverrides.run(context(http));
    assert.equal(result.offers.length, 11);
    assert.equal(result.stats.nav_fallback, 1);
    assert.equal(result.coverage[0]?.status, 'degraded');
    assert.match(result.coverage[0]?.note ?? '', /vaste lijst/);
  });

  it('only refetches details that are new, changed, stale or failed', async () => {
    const first = await noOverrides.run(context(site()));
    const byId = new Map(first.offers.map((o) => [o.localId, previousFrom(o)]));
    const stale = byId.get('200');
    if (stale) stale.adapterState = { ...stale.adapterState, detailFetchedAt: '2026-11-30T00:00:00.000Z' };
    const changed: Record<number, CardSpec[]> = {
      ...DEFAULT_OVERVIEWS,
      38: [
        { id: '101', name: 'Shared', sub: 139 },
        { id: '300', name: 'Gadget', sub: 144, logo: 'https://cdn.mitarbeiterangebote.de/v1/new.png' },
        { id: '400', name: 'Newcomer' },
      ],
    };
    const http = site({
      overviews: changed,
      details: { '400': { id: '400', name: 'Newcomer', ctas: ['https://newcomer.be'] } },
    });
    const result = await noOverrides.run(context(http, [...byId.values()]));
    const fetched = http.calls.map((c) => new URL(c.url).pathname).filter((p) => p.startsWith('/offer/'));
    assert.deepEqual(fetched.sort(), ['/offer/200/cat/122', '/offer/300/cat/144', '/offer/400/cat/1000']);
    assert.equal(result.stats.details_reused, 2);
    const reused = result.offers.find((o) => o.localId === '101');
    assert.deepEqual(
      reused?.scrapedDomains.map((d) => d.hostname),
      ['shared.example.com'],
    );
    assert.equal(reused?.data.summary, 'Over Shared.');
    assert.equal(reused?.adapterState?.detailFetchedAt, NOW.toISOString());
    assert.equal(reused?.carriedOver, undefined);

    // A DETAIL_VERSION bump refetches everything once.
    const old = [...byId.values()].map((p) => ({
      ...p,
      adapterState: { ...p.adapterState, detailVersion: DETAIL_VERSION - 1 },
    }));
    const again = site();
    await noOverrides.run(context(again, old));
    assert.equal(again.calls.filter((c) => c.url.includes('/offer/')).length, 4);
  });

  it('keeps the previous domains when a detail fetch fails, redirects or returns another offer', async () => {
    const first = await noOverrides.run(context(site()));
    const previous = first.offers.map((o) =>
      previousFrom({
        ...o,
        adapterState: { ...o.adapterState, detailFetchedAt: '2026-10-01T00:00:00.000Z' },
      }),
    );
    const log = memoryLogger();
    const http = site({
      details: {
        '100': { status: 500, body: 'oops' },
        '101': { status: 302, headers: { location: '/' }, body: '' },
        '200': new TransportError('timeout', `${HOST}/offer/200/cat/122`, 'timed out'),
        '300': { id: '999', name: 'Other offer', ctas: ['https://other.be'] },
      },
    });
    const result = await noOverrides.run(context(http, previous, log));
    for (const offer of result.offers) {
      const before = first.offers.find((o) => o.localId === offer.localId);
      assert.deepEqual(offer.scrapedDomains, before?.scrapedDomains, offer.localId);
      assert.ok(offer.scrapedDomains.length > 0);
      assert.equal(offer.carriedOver, true, offer.localId);
      assert.equal(offer.adapterState?.detailError, true);
      assert.equal(offer.adapterState?.detailFetchedAt, '2026-10-01T00:00:00.000Z');
      assert.equal(offer.data.benefit, before?.data.benefit);
    }
    assert.equal(result.stats.details_failed, 4);
    assert.equal(result.stats.carried_over, 4);
    assert.ok(log.lines.some((l) => l.msg.includes('detail fetches failed')));
  });

  it('never writes [] for a new offer whose detail failed, and fetches it again next run', async () => {
    const http = site({ details: { '300': { status: 500, body: '' } } });
    const result = await noOverrides.run(context(http));
    const gadget = result.offers.find((o) => o.localId === '300');
    assert.deepEqual(gadget?.scrapedDomains, []);
    assert.equal(gadget?.carriedOver, undefined);
    assert.equal(gadget?.adapterState?.detailFetchedAt, null);
    const next = site();
    await noOverrides.run(context(next, result.offers.map(previousFrom)));
    assert.deepEqual(
      next.calls.filter((c) => c.url.includes('/offer/')).map((c) => new URL(c.url).pathname),
      ['/offer/300/cat/144'],
    );
  });

  it('applies curated overrides (replace and suppress) and warns on a name mismatch', async () => {
    const overrides = loadOverrides({
      offers: [
        {
          offerId: 300,
          name: 'GADGET',
          domains: ['gadget-official.be'],
          evidence: ['https://gadget-official.be/'],
        },
        { offerId: 200, name: 'Concert', domains: [] },
        { offerId: 101, name: 'Somebody Else', domains: ['else.be'] },
        { offerId: 777, name: 'Gone', domains: ['gone.be'] },
      ],
    });
    const log = memoryLogger();
    const result = await createAdapter({ overrides }).run(context(site(), [], log));
    const byId = new Map(result.offers.map((o) => [o.localId, o]));
    assert.deepEqual(byId.get('300')?.curated, {
      mode: 'replace',
      basis: 'manual',
      domains: [
        {
          hostname: 'gadget-official.be',
          includeSubdomains: false,
          evidenceUrl: 'https://gadget-official.be/',
        },
      ],
    });
    assert.equal(byId.get('300')?.skipAi, true);
    assert.deepEqual(
      byId.get('300')?.scrapedDomains.map((d) => d.hostname),
      ['gadget.be'],
    );
    assert.deepEqual(byId.get('200')?.curated, { mode: 'replace', basis: 'manual', domains: [] });
    assert.equal(byId.get('200')?.skipAi, true);
    assert.equal(byId.get('100')?.curated, undefined);
    assert.equal(byId.get('100')?.skipAi, undefined);
    assert.equal(result.stats.overrides_applied, 3);
    assert.equal(result.stats.override_name_mismatch, 1);
    assert.equal(result.stats.overrides_unseen, 1);
    assert.ok(log.lines.some((l) => l.level === 'warn' && l.msg.includes('override name differs')));
  });

  it('quarantines cards without a usable name and skips their detail fetch', async () => {
    const overviews = {
      ...DEFAULT_OVERVIEWS,
      38: [...(DEFAULT_OVERVIEWS[38] ?? []), { id: '301', name: 'Unknown' }],
    };
    const http = site({ overviews });
    const result = await noOverrides.run(context(http));
    const unknown = result.offers.find((o) => o.localId === '301');
    assert.match(unknown?.quarantined ?? '', /missing merchant name/);
    assert.equal(result.stats.quarantined, 1);
    assert.ok(!http.calls.some((c) => c.url.includes('/offer/301/')));
  });

  it('aborts on a bot challenge instead of treating it as data', async () => {
    const http = site({
      override: (_req, path) =>
        path === '/overview/38' ? { status: 403, body: 'Just a moment', challenge: true } : undefined,
    });
    await assert.rejects(
      noOverrides.run(context(http)),
      (err: unknown) => err instanceof AdapterError && err.reason === 'blocked',
    );
  });

  it('defers details when the request budget runs out (oldest last) instead of failing', async () => {
    const http = site({
      override: (_req, path) =>
        path.startsWith('/offer/300/')
          ? new TransportError('budget', `${HOST}${path}`, 'request budget exhausted')
          : undefined,
    });
    const result = await noOverrides.run(context(http));
    assert.equal(result.offers.length, 4);
    assert.ok((result.stats.details_deferred ?? 0) >= 1);
  });

  it('returns a skipped partial result when the catalogue is not due', async () => {
    const http = site();
    const result = await noOverrides.run({ ...context(http), dueSources: [] });
    assert.equal(http.calls.length, 0);
    assert.equal(result.partial, true);
    assert.equal(result.coverage[0]?.status, 'skipped');
  });
});
