import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Availability, OrderingWindow } from '@benefits-scanner/schema';
import { buildCatalog } from '../src/background/host-index.ts';
import { syncAll } from '../src/background/sync.ts';
import { availabilityState, foldText, groupViews, search, toOfferView } from '../src/background/views.ts';
import { bawFeed, bawOffer, ceraFeed, ceraOffer, harness, NOW, publish, setSettings } from './bg-helpers.ts';

const H = 60 * 60 * 1000;
const at = (ms: number) => new Date(ms).toISOString().replace('.000Z', 'Z');
const avail = (overrides: Partial<Availability> = {}): Availability => ({
  ordering: 'open',
  stock: 'in_stock',
  verification: 'verified',
  checkedAt: at(NOW - 2 * H),
  reason: 'ok',
  ...overrides,
});
const window = (startDate: string | null, endDate: string | null): OrderingWindow => ({
  startDate,
  endDate,
  timeZone: 'Europe/Brussels',
});

describe('availabilityState truth table', () => {
  const cases: Array<[string, Availability | undefined, OrderingWindow | undefined, string]> = [
    ['no block → listed', undefined, undefined, 'listed'],
    ['verified, fresh, open, in stock → orderable', avail(), undefined, 'orderable'],
    ['verified, stock unknown → orderable', avail({ stock: 'unknown' }), undefined, 'orderable'],
    ['verified 47 h ago → orderable', avail({ checkedAt: at(NOW - 47 * H) }), undefined, 'orderable'],
    [
      'verified exactly 48 h ago → unconfirmed',
      avail({ checkedAt: at(NOW - 48 * H) }),
      undefined,
      'unconfirmed',
    ],
    ['verified 3 days ago → unconfirmed', avail({ checkedAt: at(NOW - 72 * H) }), undefined, 'unconfirmed'],
    [
      'verified in the far future → unconfirmed',
      avail({ checkedAt: at(NOW + 24 * H) }),
      undefined,
      'unconfirmed',
    ],
    ['verified, ordering unknown → unconfirmed', avail({ ordering: 'unknown' }), undefined, 'unconfirmed'],
    ['unconfirmed, open → unconfirmed', avail({ verification: 'unconfirmed' }), undefined, 'unconfirmed'],
    [
      'sold out (even if stale) → sold_out',
      avail({ stock: 'sold_out', checkedAt: at(NOW - 99 * H) }),
      undefined,
      'sold_out',
    ],
    ['ordering closed → closed', avail({ ordering: 'closed' }), undefined, 'closed'],
    ['window ended → closed', avail(), window(null, '2026-12-27'), 'closed'],
    ['window ends today → orderable', avail(), window(null, '2026-12-28'), 'orderable'],
    ['window not started → not_yet_open', avail(), window('2026-12-29', null), 'not_yet_open'],
    ['listed-only but window ended → closed', undefined, window(null, '2026-12-01'), 'closed'],
    ['listed-only with open window → listed', undefined, window('2026-12-01', '2027-01-31'), 'listed'],
  ];
  for (const [name, a, o, expected] of cases) {
    it(name, () => assert.equal(availabilityState(a, o, NOW), expected));
  }
});

async function catalogWith(options: { translate?: boolean; tenant?: string } = {}) {
  const h = harness({ languages: ['en'] });
  const ceraA = ceraOffer();
  const ceraB = ceraOffer({
    id: 'cera:sku:2',
    merchant: { name: 'Été Café', logoUrl: null },
    title: 'Été Café: gratis koffie',
    benefit: 'Gratis koffie',
    categories: ['Horeca'],
    matching: [
      { hostname: 'etecafe.be', includeSubdomains: true, relationship: 'merchant', basis: 'manual' },
    ],
    availability: avail({ checkedAt: '2026-12-27T04:00:00Z' }),
    ordering: undefined,
  });
  const overlay = {
    schemaVersion: 1,
    platformId: 'cera',
    language: 'en',
    sourceSnapshotId: 'cera-2026-12-27T04:31:10Z-3f2a',
    generatedAt: '2026-12-27T05:00:00Z',
    machineTranslated: true,
    model: 'm',
    offers: {
      [ceraA.id as string]: {
        contentHash: ceraA.contentHash,
        title: 'Foot Locker: 15% off',
        benefit: '15% off',
      },
      [ceraB.id as string]: { contentHash: 'f'.repeat(64), title: 'Outdated translation' },
    },
  };
  publish(h, [
    {
      platformId: 'cera',
      adapter: 'absolute-link@1',
      feed: ceraFeed({}, [ceraA, ceraB]),
      overlays: { en: overlay },
    },
    { platformId: 'benefitsatwork', adapter: 'tenant-path@1', feed: bawFeed({}, [bawOffer()]) },
  ]);
  await setSettings(h, {
    enabledPlatforms: ['benefitsatwork', 'cera'],
    translateOffers: options.translate ?? false,
    ...(options.tenant ? { platformSettings: { benefitsatwork: { tenant: options.tenant } } } : {}),
  });
  await syncAll(h.ctx);
  const catalog = await buildCatalog(h.ctx);
  const ctx = { settings: catalog.settings, saved: new Set(['cera:sku:2']), now: NOW };
  return { h, catalog, ctx };
}

describe('OfferView', () => {
  it('applies overlays only on contentHash match and keeps originals', async () => {
    const { catalog, ctx } = await catalogWith({ translate: true });
    const a = catalog.offers.get('cera:sku:0116a1bd4d105b3f53d5e9184d4257ec');
    const b = catalog.offers.get('cera:sku:2');
    assert.ok(a && b);
    const va = toOfferView(catalog, 'cera', a.offer, ctx);
    assert.equal(va?.title, 'Foot Locker: 15% off');
    assert.equal(va?.translated, true);
    assert.deepEqual(va?.original, {
      title: 'Foot Locker: 15% korting',
      benefit: '15% korting',
      summary: 'Sneakers met korting.',
    });
    const vb = toOfferView(catalog, 'cera', b.offer, ctx);
    assert.equal(vb?.title, 'Été Café: gratis koffie');
    assert.equal(vb?.translated, false);
    assert.equal(vb?.original, null);
    assert.equal(vb?.saved, true);
    assert.equal(vb?.availabilityState, 'orderable');
  });

  it('shows Dutch when translation is off', async () => {
    const { catalog, ctx } = await catalogWith({ translate: false });
    const a = catalog.offers.get('cera:sku:0116a1bd4d105b3f53d5e9184d4257ec');
    assert.ok(a);
    assert.equal(toOfferView(catalog, 'cera', a.offer, ctx)?.translated, false);
  });

  it('marks tenant links as needing settings until the tenant is set', async () => {
    const without = await catalogWith();
    const found = without.catalog.offers.get('benefitsatwork:10001');
    assert.ok(found);
    const offer = found.offer;
    const v1 = toOfferView(without.catalog, 'benefitsatwork', offer, without.ctx);
    assert.equal(v1?.url, null);
    assert.equal(v1?.needsSettings, true);
    const withTenant = await catalogWith({ tenant: 'acme' });
    const v2 = toOfferView(withTenant.catalog, 'benefitsatwork', offer, withTenant.ctx);
    assert.equal(v2?.url, 'https://acme.benefitsatwork.be/offer/10001/cat/35');
  });

  it('groups by platform in bundled order, orderable first', async () => {
    const { catalog, ctx } = await catalogWith();
    const groups = groupViews(
      catalog,
      [
        { platformId: 'cera', offerId: 'cera:sku:0116a1bd4d105b3f53d5e9184d4257ec' },
        { platformId: 'cera', offerId: 'cera:sku:2' },
        { platformId: 'benefitsatwork', offerId: 'benefitsatwork:10001' },
        { platformId: 'cera', offerId: 'cera:unknown' },
      ],
      ctx,
    );
    assert.deepEqual(
      groups.map((g) => [g.platformId, g.offers.map((o) => o.id)]),
      [
        ['benefitsatwork', ['benefitsatwork:10001']],
        ['cera', ['cera:sku:2', 'cera:sku:0116a1bd4d105b3f53d5e9184d4257ec']],
      ],
    );
  });
});

describe('search', () => {
  it('is case- and diacritic-insensitive over merchant/title/benefit/categories', async () => {
    const { catalog, ctx } = await catalogWith();
    assert.equal(foldText('ÉTÉ Café'), 'ete cafe');
    for (const q of ['ete', 'CAFE', 'gratis koffie', 'horeca']) {
      const res = search(catalog, q, ctx);
      assert.deepEqual(
        res.groups.flatMap((g) => g.offers.map((o) => o.id)),
        ['cera:sku:2'],
        q,
      );
    }
    assert.equal(search(catalog, 'mode', ctx).total, 1);
    assert.equal(search(catalog, '   ', ctx).total, 0);
  });

  it('filters by platform and honours the limit', async () => {
    const { catalog, ctx } = await catalogWith();
    assert.equal(search(catalog, 'a', ctx, { platformIds: ['benefitsatwork'] }).groups.length, 1);
    const limited = search(catalog, 'o', ctx, { limit: 1 });
    assert.equal(limited.groups.flatMap((g) => g.offers).length, 1);
    assert.ok(limited.total >= 2);
  });

  it('matches translated titles when the overlay applies', async () => {
    const { catalog, ctx } = await catalogWith({ translate: true });
    assert.equal(search(catalog, '15% off', ctx).total, 1);
  });
});
