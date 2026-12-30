import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openDb } from '../src/db/index.ts';
import type { StoredOffer } from '../src/db/offers.ts';
import { getLease } from '../src/db/state.ts';
import { categoryCounts, differentMerchant, type GuardBaseline, runGuards } from '../src/runner/guards.ts';
import { acquireLease, LEASE_TTL_MS, releaseLease, withLease } from '../src/runner/lease.ts';
import { applyLifecycle, type Observation, publishedOffers } from '../src/runner/lifecycle.ts';
import { brandParent, mergeMatching, platformHostsFor } from '../src/runner/merge.ts';

const T0 = new Date('2026-12-30T10:00:00Z');
const at = (ms: number) => new Date(T0.getTime() + ms);

// ---------------------------------------------------------------------------------------------
// lease

test('lease: acquire, block, takeover after expiry, release', () => {
  const db = openDb(':memory:');
  assert.deepEqual(acquireLease(db, 'cera', 'a', T0), { acquired: true, tookOver: false });
  assert.deepEqual(acquireLease(db, 'cera', 'b', at(LEASE_TTL_MS - 1)), { acquired: false, holder: 'a' });
  assert.equal(acquireLease(db, 'cera', 'a', at(1000)).acquired, true, 'same owner re-acquires');
  assert.deepEqual(acquireLease(db, 'cera', 'b', at(LEASE_TTL_MS + 2000)), {
    acquired: true,
    tookOver: true,
  });
  assert.equal(releaseLease(db, 'cera', 'a'), false, 'old owner cannot release');
  assert.equal(releaseLease(db, 'cera', 'b'), true);
  assert.equal(getLease(db, 'cera'), null);
  db.close();
});

test('withLease releases on error and reports holder', async () => {
  const db = openDb(':memory:');
  acquireLease(db, 'x', 'other', T0);
  const blocked = await withLease(
    db,
    'x',
    'me',
    () => at(1),
    async () => 1,
  );
  assert.deepEqual(blocked, { acquired: false, holder: 'other' });
  releaseLease(db, 'x', 'other');
  await assert.rejects(
    withLease(
      db,
      'x',
      'me',
      () => at(1),
      async () => {
        throw new Error('boom');
      },
    ),
  );
  assert.equal(getLease(db, 'x'), null);
  db.close();
});

// ---------------------------------------------------------------------------------------------
// guards

const baseline = (over: Partial<GuardBaseline> = {}): GuardBaseline => ({
  count: 0,
  categories: {},
  domainCoverage: null,
  merchants: new Map(),
  ...over,
});

const obs = (n: number, extra: { category?: string; hasDomain?: (i: number) => boolean } = {}) =>
  Array.from({ length: n }, (_, i) => ({
    localId: `o${i}`,
    merchantName: `Merchant ${i}`,
    categories: [extra.category ?? 'shop'],
    hasDomain: extra.hasDomain ? extra.hasDomain(i) : true,
  }));

test('guards: count drop (skipped when partial)', () => {
  const observed = obs(70);
  const input = { observed, categories: categoryCounts({}, observed), baseline: baseline({ count: 100 }) };
  assert.deepEqual(
    runGuards({ ...input, partial: false }).map((f) => f.guard),
    ['count_drop'],
  );
  assert.deepEqual(runGuards({ ...input, partial: true }), []);
  assert.deepEqual(runGuards({ ...input, partial: false, config: { maxCountDrop: 0.5 } }), []);
  assert.deepEqual(runGuards({ ...input, observed: obs(80), partial: false }), []);
});

test('guards: empty category', () => {
  const observed = obs(20);
  const failures = runGuards({
    observed,
    categories: categoryCounts({}, observed),
    partial: false,
    baseline: baseline({
      count: 20,
      categories: { 'category:shop': 20, 'category:travel': 5, 'category:tiny': 4 },
    }),
  });
  assert.deepEqual(failures, [{ guard: 'empty_category', detail: 'travel' }]);
});

test('guards: domain coverage drop', () => {
  const observed = obs(20, { hasDomain: (i) => i < 10 });
  const failures = runGuards({
    observed,
    categories: {},
    partial: false,
    baseline: baseline({ count: 20, domainCoverage: 0.9 }),
  });
  assert.equal(failures[0]?.guard, 'domain_coverage_drop');
  assert.deepEqual(
    runGuards({
      observed,
      categories: {},
      partial: false,
      baseline: baseline({ count: 20, domainCoverage: 0.6 }),
    }),
    [],
  );
});

test('guards: duplicate ids and merchant mismatch (also when partial)', () => {
  const observed = [
    ...obs(3),
    { localId: 'o1', merchantName: 'Merchant 1', categories: [], hasDomain: true },
  ];
  assert.deepEqual(
    runGuards({ observed, categories: {}, partial: true, baseline: baseline() }).map((f) => f.guard),
    ['duplicate_ids'],
  );
  const merchants = new Map(obs(10).map((o) => [o.localId, `Brand${o.localId}`]));
  const renamed = obs(10).map((o, i) =>
    i < 3 ? { ...o, merchantName: `Other${i}` } : { ...o, merchantName: `Brand${o.localId}` },
  );
  assert.deepEqual(
    runGuards({ observed: renamed, categories: {}, partial: true, baseline: baseline({ merchants }) }).map(
      (f) => f.guard,
    ),
    ['merchant_mismatch'],
  );
  assert.equal(differentMerchant('Zalando', 'Zalando Lounge'), false);
  assert.equal(differentMerchant('Bol.com', 'bol'), false);
  assert.equal(differentMerchant('Zalando', 'Kinepolis'), true);
});

// ---------------------------------------------------------------------------------------------
// merge

const HOSTS = platformHostsFor(['https://voordelen.cera.coop', 'https://www.benefitsatwork.be']);

test('merge: scraped + curated add + ai, normalised, deduped, platform hosts dropped', () => {
  const rules = mergeMatching({
    merchantName: 'Zalando',
    scraped: [
      { hostname: 'WWW.Zalando.be', includeSubdomains: true },
      { hostname: 'voordelen.cera.coop', includeSubdomains: false },
      { hostname: 'shop.benefitsatwork.be', includeSubdomains: false },
    ],
    curated: {
      mode: 'add',
      basis: 'reviewed',
      domains: [{ hostname: 'zalando.nl', includeSubdomains: false }],
    },
    ai: [
      {
        hostname: 'zalando.be',
        includeSubdomains: false,
        relationship: 'merchant',
        evidenceUrl: null,
        checkedAt: '',
      },
      {
        hostname: 'zalando.de',
        includeSubdomains: false,
        relationship: 'merchant',
        evidenceUrl: null,
        checkedAt: '',
      },
    ],
    platformHosts: HOSTS,
  });
  assert.deepEqual(rules, [
    { hostname: 'zalando.be', includeSubdomains: true, relationship: 'merchant', basis: 'scraped' },
    { hostname: 'zalando.nl', includeSubdomains: false, relationship: 'merchant', basis: 'reviewed' },
    { hostname: 'zalando.de', includeSubdomains: false, relationship: 'merchant', basis: 'ai_verified' },
  ]);
});

test('merge: curated replace wins; [] suppresses', () => {
  const common = {
    merchantName: 'Shop',
    scraped: [{ hostname: 'shop.be', includeSubdomains: true }],
    ai: [
      {
        hostname: 'shop.nl',
        includeSubdomains: false,
        relationship: 'merchant' as const,
        evidenceUrl: null,
        checkedAt: '',
      },
    ],
    platformHosts: HOSTS,
  };
  assert.deepEqual(
    mergeMatching({
      ...common,
      curated: {
        mode: 'replace',
        basis: 'manual',
        domains: [{ hostname: 'shop.fr', includeSubdomains: false }],
      },
    }),
    [{ hostname: 'shop.fr', includeSubdomains: false, relationship: 'merchant', basis: 'manual' }],
  );
  assert.deepEqual(
    mergeMatching({ ...common, curated: { mode: 'replace', basis: 'manual', domains: [] } }),
    [],
  );
});

test('merge: intermediaries only as direct_platform_benefit; cap', () => {
  assert.deepEqual(
    mergeMatching({
      merchantName: 'Kinepolis',
      scraped: [{ hostname: 'ticketmaster.be', includeSubdomains: false }],
      curated: null,
      ai: [],
      platformHosts: HOSTS,
    }),
    [],
  );
  assert.deepEqual(
    mergeMatching({
      merchantName: 'Bol.com cadeaukaart',
      scraped: [{ hostname: 'bol.com', includeSubdomains: false }],
      curated: null,
      ai: [],
      platformHosts: HOSTS,
    }),
    [
      {
        hostname: 'bol.com',
        includeSubdomains: false,
        relationship: 'direct_platform_benefit',
        basis: 'scraped',
      },
    ],
  );
  const many = Array.from({ length: 40 }, (_, i) => ({ hostname: `shop${i}.be`, includeSubdomains: false }));
  assert.equal(
    mergeMatching({ merchantName: 'Shop', scraped: many, curated: null, ai: [], platformHosts: HOSTS })
      .length,
    30,
  );
});

// ---------------------------------------------------------------------------------------------
// lifecycle

const stored = (localId: string, over: Partial<StoredOffer> = {}): StoredOffer => ({
  platformId: 'cera',
  localId,
  id: `cera:${localId}`,
  data: {
    merchant: { name: 'Shop', logoUrl: null },
    title: localId,
    benefit: null,
    summary: null,
    type: 'discount',
    categories: [],
    link: { kind: 'absolute', url: 'https://voordelen.cera.coop/a' },
  },
  dataHash: `hash-${localId}`,
  contentHash: 'c',
  inputHash: 'i',
  aiInputHash: null,
  scrapedDomains: [],
  curated: null,
  adapterState: {},
  quarantined: null,
  firstSeenAt: '2026-01-01T00:00:00Z',
  lastSeenAt: '2026-01-01T00:00:00Z',
  missedRuns: 0,
  state: 'active',
  removedAt: null,
  aiDomains: [],
  ...over,
});

const observation = (offer: StoredOffer, dataHash = offer.dataHash): Observation => ({
  localId: offer.localId,
  next: {
    id: offer.id,
    data: offer.data,
    dataHash,
    contentHash: offer.contentHash,
    inputHash: offer.inputHash,
    scrapedDomains: offer.scrapedDomains,
    curated: offer.curated,
    adapterState: offer.adapterState,
  },
});

test('lifecycle: add, change, miss, remove after 2 misses, revive', () => {
  const a = stored('a');
  const b = stored('b');
  const c = stored('c', { missedRuns: 1 });
  const d = stored('d', { state: 'removed', removedAt: '2026-02-01T00:00:00Z', missedRuns: 2 });
  const n = stored('n');
  const result = applyLifecycle({
    platformId: 'cera',
    stored: new Map([a, b, c, d].map((o) => [o.localId, o])),
    observed: [observation(a, 'new'), observation(d), observation(n)],
    quarantined: new Map(),
    partial: false,
    at: '2026-12-30T10:00:00Z',
  });
  assert.deepEqual(result.diff, { added: ['d', 'n'], removed: ['c'], changed: ['a'], missed: ['b', 'c'] });
  assert.equal(result.offers.get('b')?.missedRuns, 1);
  assert.equal(result.offers.get('b')?.state, 'active');
  assert.equal(result.offers.get('c')?.state, 'removed');
  assert.equal(result.offers.get('c')?.removedAt, '2026-12-30T10:00:00Z');
  assert.equal(result.offers.get('d')?.state, 'active');
  assert.equal(result.offers.get('d')?.firstSeenAt, '2026-01-01T00:00:00Z');
  assert.equal(result.offers.get('n')?.firstSeenAt, '2026-12-30T10:00:00Z');
  assert.deepEqual(
    publishedOffers(result.offers).map((o) => o.localId),
    ['a', 'b', 'd', 'n'],
  );
});

test('lifecycle: partial runs do not count misses; quarantined offers are kept but unpublished', () => {
  const a = stored('a', { missedRuns: 1 });
  const b = stored('b');
  const result = applyLifecycle({
    platformId: 'cera',
    stored: new Map([a, b].map((o) => [o.localId, o])),
    observed: [],
    quarantined: new Map([['b', 'bad data']]),
    partial: true,
    at: '2026-12-30T10:00:00Z',
  });
  assert.equal(result.offers.get('a')?.missedRuns, 1);
  assert.equal(result.offers.get('a')?.state, 'active');
  assert.equal(result.offers.get('b')?.quarantined, 'bad data');
  assert.deepEqual(result.diff, { added: [], removed: ['b'], changed: [], missed: [] });
});

test('merge: a scraped brand subdomain also matches its registrable domain', () => {
  assert.equal(brandParent('tickets.gaiazoo.nl', 'GaiaZOO'), 'gaiazoo.nl');
  assert.equal(brandParent('xtg.lampen24.be', 'Lampen24'), 'lampen24.be');
  assert.equal(brandParent('ecopark-adventures.qweekle.com', 'Ecopark Adventures Tournai'), null);
  assert.equal(brandParent('corporate.kmda.org', 'ZOO Planckendael'), null);
  assert.equal(brandParent('gaiazoo.nl', 'GaiaZOO'), null);
  const rules = mergeMatching({
    merchantName: 'GaiaZOO',
    scraped: [{ hostname: 'tickets.gaiazoo.nl', includeSubdomains: false }],
    curated: null,
    ai: [],
    platformHosts: HOSTS,
  });
  assert.deepEqual(
    rules.map((rule) => rule.hostname),
    ['tickets.gaiazoo.nl', 'gaiazoo.nl'],
  );
});
