/**
 * End-to-end runner test with a fake adapter, transport, AI enricher, translator and uploader.
 * Real SQLite (temp file), real publisher, real schema validation.
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  type FeedIndex,
  type PlatformFeed,
  validateFeed,
  validateIndex,
  validateOverlay,
} from '@benefits-scanner/schema';
import type { DomainEnricher, EnrichInput, Translator } from '../src/ai-contract.ts';
import type { AlertEvent } from '../src/alerts/index.ts';
import type { AdapterResult, PlatformAdapter, RunContext, ScrapedOffer, Transport } from '../src/contract.ts';
import { dbPath, openDb } from '../src/db/index.ts';
import { loadOffers } from '../src/db/offers.ts';
import { listRuns } from '../src/db/runs.ts';
import { silentLogger } from '../src/log.ts';
import { loadDescriptors } from '../src/platforms.ts';
import type { ObjectUploader } from '../src/publish/r2.ts';
import { type RunPlatformOptions, runPlatform } from '../src/runner/run.ts';

const DAY = 86_400_000;

function makeOffer(i: number, over: Partial<ScrapedOffer> = {}): ScrapedOffer {
  return {
    localId: `o${i}`,
    data: {
      merchant: { name: `Winkel${i}`, logoUrl: null },
      title: `Korting bij Winkel${i}`,
      benefit: '10% korting',
      summary: null,
      type: 'discount',
      categories: ['winkelen'],
      link: { kind: 'absolute', url: `https://voordelen.cera.coop/aanbod/o${i}` },
    },
    scrapedDomains: [{ hostname: `www.winkel${i}.be`, includeSubdomains: true }],
    ...over,
  };
}

interface Harness {
  dataDir: string;
  outDir: string;
  clock: { now: Date };
  offers: ScrapedOffer[];
  /** Due sources returned by the fake adapter (unless forced). */
  due: string[];
  partial: boolean;
  requests: number;
  transportsCreated: number;
  enrichCalls: EnrichInput[][];
  translateCalls: number;
  alerts: AlertEvent[];
  uploads: string[];
  run: (over?: Partial<RunPlatformOptions>) => ReturnType<typeof runPlatform>;
  feed: () => PlatformFeed;
  feedBytes: () => string;
  index: () => FeedIndex;
}

function harness(): Harness {
  const dataDir = mkdtempSync(join(tmpdir(), 'bs-runner-'));
  const outDir = join(dataDir, 'feeds');
  const db = openDb(dbPath(dataDir));
  const h = {
    dataDir,
    outDir,
    clock: { now: new Date('2026-12-01T08:00:00Z') },
    offers: [] as ScrapedOffer[],
    due: ['catalog'],
    partial: false,
    requests: 0,
    transportsCreated: 0,
    enrichCalls: [] as EnrichInput[][],
    translateCalls: 0,
    alerts: [] as AlertEvent[],
    uploads: [] as string[],
  } as Harness;

  const adapter: PlatformAdapter = {
    id: 'cera',
    version: 'test-1',
    origins: ['https://voordelen.cera.coop'],
    budgets: {
      maxRequests: 10,
      maxBytes: 1_000_000,
      maxDurationMs: 60_000,
      perOrigin: { concurrency: 1, minIntervalMs: 0 },
    },
    secrets: ['CERA_TOKEN'],
    sources: ({ force }) => (force ? ['catalog'] : h.due),
    async run(ctx: RunContext): Promise<AdapterResult> {
      assert.deepEqual(Object.keys(ctx.secrets), ['CERA_TOKEN'], 'only declared secrets are passed');
      await ctx.http.request({ url: 'https://voordelen.cera.coop/api' });
      const checkedAt = new Date(ctx.now().getTime()).toISOString().replace(/\.\d{3}Z$/, 'Z');
      return {
        offers: structuredClone(h.offers),
        coverage: [{ sourceKey: 'catalog', status: 'ok' }],
        stats: {},
        sourceCheckedAt: checkedAt,
        partial: h.partial,
      };
    },
  };

  const createTransport = (): Transport => {
    h.transportsCreated += 1;
    const usage = { requests: 0, bytes: 0 };
    return {
      usage,
      async request(req) {
        usage.requests += 1;
        usage.bytes += 2;
        h.requests += 1;
        return {
          url: req.url,
          status: 200,
          headers: {},
          body: '{}',
          bytes: 2,
          sha256: '44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a',
          notModified: false,
          challenge: false,
          replayed: false,
        };
      },
    };
  };

  const enricher: DomainEnricher = {
    async enrich(inputs) {
      h.enrichCalls.push(inputs);
      const results = new Map();
      for (const input of inputs) {
        if (input.localId === 'o5') continue; // simulated failure: absent from results
        if (input.localId !== 'o3') results.set(input.localId, []);
        else {
          results.set('o3', [
            {
              hostname: 'winkel3.nl',
              includeSubdomains: false,
              relationship: 'merchant',
              evidenceUrl: 'https://winkel3.nl/',
              checkedAt: '2026-12-01T08:00:00Z',
            },
            // platform-own host suggested by a confused model: must be dropped
            {
              hostname: 'cera.coop',
              includeSubdomains: false,
              relationship: 'merchant',
              evidenceUrl: null,
              checkedAt: '2026-12-01T08:00:00Z',
            },
          ]);
        }
      }
      return {
        results,
        stats: {
          offers: inputs.length,
          cacheHits: 0,
          llmCalls: 1,
          suggested: 2,
          accepted: 2,
          rejected: 0,
          failures: 0,
          budgetExhausted: false,
        },
      };
    },
  };

  const translator: Translator = {
    model: 'fake-translator',
    async translate(items, languages) {
      h.translateCalls += 1;
      const results = new Map();
      for (const language of languages) {
        if (language !== 'en') continue;
        results.set(
          language,
          new Map(
            items.map((item) => [
              item.contentHash,
              { contentHash: item.contentHash, title: `EN ${item.title}` },
            ]),
          ),
        );
      }
      return { results, stats: { cached: 0, translated: items.length, failures: 0, budgetExhausted: false } };
    },
  };

  const uploader: ObjectUploader = {
    name: 'fake',
    async put(key) {
      h.uploads.push(key);
    },
  };

  h.run = (over = {}) =>
    runPlatform({
      platformId: 'cera',
      trigger: 'manual',
      force: false,
      upload: true,
      ai: true,
      env: { CERA_TOKEN: 'tok', OTHER_SECRET: 'nope' },
      now: () => h.clock.now,
      dataDir,
      outDir,
      log: silentLogger,
      deps: {
        db,
        loadAdapter: async () => adapter,
        createTransport,
        enricher,
        translator,
        uploader,
        alert: async (event) => {
          h.alerts.push(event);
          return true;
        },
      },
      ...over,
    });
  h.feedBytes = () => readFileSync(join(outDir, 'v2/platforms/cera.json'), 'utf8');
  h.feed = () =>
    validateFeed(JSON.parse(h.feedBytes()), loadDescriptors().find((d) => d.id === 'cera')?.link);
  h.index = () => validateIndex(JSON.parse(readFileSync(join(outDir, 'v2/index.json'), 'utf8')));
  return h;
}

const advance = (h: Harness, days = 1) => {
  h.clock.now = new Date(h.clock.now.getTime() + days * DAY);
};

const byId = (feed: PlatformFeed) => new Map(feed.offers.map((offer) => [offer.id, offer]));

test('runner integration: publish, refuse, lifecycle, curation, AI, index', async () => {
  const h = harness();
  h.offers = Array.from({ length: 10 }, (_, i) => makeOffer(i));
  h.offers[0] = makeOffer(0, {
    curated: {
      mode: 'replace',
      basis: 'manual',
      domains: [{ hostname: 'winkel0-official.be', includeSubdomains: false }],
    },
  });
  h.offers[1] = makeOffer(1, { curated: { mode: 'replace', basis: 'manual', domains: [] } });
  h.offers[2] = makeOffer(2, { skipAi: true });

  // ---- run 1: success + publish
  const first = await h.run();
  assert.equal(first.status, 'success', first.reason ?? '');
  assert.equal(first.counts.total, 10);
  assert.equal(first.counts.added, 10);
  assert.equal(h.requests, 1);
  assert.ok(first.snapshotId);

  const feed1 = h.feed();
  assert.equal(feed1.snapshotId, first.snapshotId);
  assert.equal(feed1.health.status, 'healthy');
  assert.equal(feed1.offers.length, 10);
  const offers1 = byId(feed1);
  // curated replace wins; [] suppresses
  assert.deepEqual(offers1.get('cera:o0')?.matching, [
    { hostname: 'winkel0-official.be', includeSubdomains: false, relationship: 'merchant', basis: 'manual' },
  ]);
  assert.deepEqual(offers1.get('cera:o1')?.matching, []);
  // AI results merged (platform-own host dropped)
  assert.deepEqual(offers1.get('cera:o3')?.matching, [
    { hostname: 'winkel3.be', includeSubdomains: true, relationship: 'merchant', basis: 'scraped' },
    { hostname: 'winkel3.nl', includeSubdomains: false, relationship: 'merchant', basis: 'ai_verified' },
  ]);
  // enrichment skipped for curated replace + skipAi
  const enriched = (h.enrichCalls[0] ?? []).map((input) => input.localId).sort();
  assert.deepEqual(enriched, ['o3', 'o4', 'o5', 'o6', 'o7', 'o8', 'o9']);
  assert.ok(h.enrichCalls[0]?.[0]?.platformHosts.includes('cera.coop'));

  // translation overlay for en only, entries for every offer
  const overlayPath = join(h.outDir, 'v2/translations/cera.en.json');
  const overlay = validateOverlay(JSON.parse(readFileSync(overlayPath, 'utf8')));
  assert.equal(overlay.sourceSnapshotId, feed1.snapshotId);
  assert.equal(overlay.model, 'fake-translator');
  assert.equal(Object.keys(overlay.offers).length, 10);
  assert.equal(overlay.offers['cera:o4']?.contentHash, offers1.get('cera:o4')?.contentHash);
  assert.equal(existsSync(join(h.outDir, 'v2/translations/cera.fr.json')), false);

  // index: all bundled platforms, energy platforms empty
  const index1 = h.index();
  assert.deepEqual(
    index1.platforms.map((p) => p.id),
    loadDescriptors().map((d) => d.id),
  );
  for (const id of ['eneco', 'engie', 'luminus', 'benefitsatwork']) {
    const entry = index1.platforms.find((p) => p.id === id);
    assert.equal(entry?.offerCount, 0, id);
    assert.equal(entry?.health, 'empty', id);
    const empty = validateFeed(JSON.parse(readFileSync(join(h.outDir, `v2/platforms/${id}.json`), 'utf8')));
    assert.equal(empty.offers.length, 0);
    assert.equal(empty.health.status, 'empty');
  }
  const ceraEntry = index1.platforms.find((p) => p.id === 'cera');
  assert.equal(ceraEntry?.offerCount, 10);
  assert.equal(ceraEntry?.health, 'healthy');
  assert.equal(ceraEntry?.translations.en?.path, '/v2/translations/cera.en.json');
  // upload order: feed → overlays → (empty feeds) → index
  assert.equal(h.uploads[0], 'v2/platforms/cera.json');
  assert.equal(h.uploads[1], 'v2/translations/cera.en.json');
  assert.equal(h.uploads.at(-1), 'v2/index.json');

  // ---- run 2: 30% fewer offers → refused, published feed unchanged
  advance(h);
  const before = h.feedBytes();
  const all = h.offers;
  h.offers = all.slice(0, 7);
  h.uploads.length = 0;
  const second = await h.run();
  assert.equal(second.status, 'refused');
  assert.match(second.reason ?? '', /count_drop/);
  assert.equal(h.feedBytes(), before);
  assert.deepEqual(h.uploads, []);
  assert.equal(h.alerts.length, 1);
  assert.equal(h.alerts[0]?.status, 'refused');

  // ---- run 3+4: o9 missing twice → removed
  advance(h);
  h.offers = all.slice(0, 9);
  const third = await h.run();
  assert.equal(third.status, 'success', third.reason ?? '');
  assert.equal(third.counts.total, 10, 'one miss keeps the offer');
  assert.equal(third.counts.removed, 0);
  assert.deepEqual(
    h.enrichCalls.slice(1).map((call) => call.map((input) => input.localId)),
    [['o5']],
    'only offers without a result are re-enriched',
  );

  advance(h);
  const fourth = await h.run();
  assert.equal(fourth.status, 'success', fourth.reason ?? '');
  assert.equal(fourth.counts.total, 9);
  assert.equal(fourth.counts.removed, 1);
  const feed4 = h.feed();
  assert.equal(byId(feed4).has('cera:o9'), false);
  assert.ok(feed4.generatedAt > feed1.generatedAt);
  // AI domains from run 1 survive
  assert.ok(
    byId(feed4)
      .get('cera:o3')
      ?.matching.some((rule) => rule.basis === 'ai_verified'),
  );
  const db = openDb(dbPath(h.dataDir));
  const stored = loadOffers(db, 'cera').get('o9');
  assert.equal(stored?.state, 'removed');
  assert.equal(stored?.missedRuns, 2);
  assert.deepEqual(
    listRuns(db, 'cera', 10).map((run) => run.status),
    ['success', 'success', 'refused', 'success'],
  );
  db.close();
  validateIndex(h.index());

  // ---- partial run: misses do not count
  advance(h);
  h.partial = true;
  h.offers = all.slice(0, 5);
  const partial = await h.run();
  assert.equal(partial.status, 'success', partial.reason ?? '');
  assert.equal(partial.counts.total, 9);
  h.partial = false;
  h.offers = all.slice(0, 9);

  // ---- nothing due → skipped, no HTTP
  advance(h);
  h.due = [];
  const transports = h.transportsCreated;
  const skipped = await h.run();
  assert.equal(skipped.status, 'skipped');
  assert.equal(skipped.reason, 'nothing_due');
  assert.equal(h.transportsCreated, transports);
  h.due = ['catalog'];

  // ---- invalid offer → failed, nothing published
  advance(h);
  const feedBefore = h.feedBytes();
  h.offers = [...all.slice(0, 9)];
  h.offers[4] = makeOffer(4, {
    data: { ...makeOffer(4).data, link: { kind: 'absolute', url: 'https://evil.example/x' } },
  });
  const failed = await h.run();
  assert.equal(failed.status, 'failed');
  assert.match(failed.reason ?? '', /invalid_offers: 1: cera:o4/);
  assert.equal(h.feedBytes(), feedBefore);
  assert.equal(h.alerts.at(-1)?.status, 'failed');

  // ---- adapter error → failed with reason
  advance(h);
  const { AdapterError } = await import('../src/contract.ts');
  const broken = await h.run({
    deps: {
      ...(await brokenDeps(h, () => {
        throw new AdapterError('layout_changed', 'selector missing');
      })),
    },
  });
  assert.equal(broken.status, 'failed');
  assert.match(broken.reason ?? '', /^layout_changed/);
  assert.equal(h.feedBytes(), feedBefore);
});

/** Same deps as the harness but with an adapter whose run() throws. */
async function brokenDeps(h: Harness, fail: () => never): Promise<RunPlatformOptions['deps']> {
  const db = openDb(dbPath(h.dataDir));
  return {
    db,
    loadAdapter: async () => ({
      id: 'cera',
      version: 'broken',
      origins: ['https://voordelen.cera.coop'],
      budgets: {
        maxRequests: 1,
        maxBytes: 1,
        maxDurationMs: 1000,
        perOrigin: { concurrency: 1, minIntervalMs: 0 },
      },
      secrets: [],
      sources: () => ['catalog'],
      run: async () => fail(),
    }),
    createTransport: () => ({ usage: { requests: 0, bytes: 0 }, request: async () => fail() }),
    enricher: null,
    translator: null,
    uploader: null,
    alert: async () => true,
  };
}

test('runner uses adapter.resolveOrigins(secrets) for the transport; config errors fail the run', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'bs-origins-'));
  const db = openDb(dbPath(dataDir));
  const { AdapterError } = await import('../src/contract.ts');
  const seen: string[][] = [];
  const adapter = {
    id: 'benefitsatwork',
    version: 't',
    origins: ['https://cdn.example.de'],
    budgets: {
      maxRequests: 1,
      maxBytes: 1,
      maxDurationMs: 1000,
      perOrigin: { concurrency: 1, minIntervalMs: 0 },
    },
    secrets: ['BENEFITSATWORK_HOST'],
    resolveOrigins(secrets: Record<string, string>) {
      if (!secrets.BENEFITSATWORK_HOST) throw new AdapterError('config', 'BENEFITSATWORK_HOST missing');
      return [secrets.BENEFITSATWORK_HOST, 'https://cdn.example.de'];
    },
    sources: () => ['catalog'],
    run: async () => ({ offers: [], coverage: [{ sourceKey: 'catalog', status: 'ok' as const }], stats: {} }),
  };
  const options = (env: Record<string, string>): RunPlatformOptions => ({
    platformId: 'benefitsatwork',
    trigger: 'manual',
    force: false,
    upload: false,
    ai: false,
    env,
    dataDir,
    log: silentLogger,
    deps: {
      db,
      loadAdapter: async () => adapter,
      createTransport: (opts) => {
        seen.push([...opts.origins]);
        return { usage: { requests: 0, bytes: 0 }, request: async () => assert.fail('no requests') };
      },
      uploader: null,
      alert: async () => true,
    },
  });
  const failed = await runPlatform(options({}));
  assert.equal(failed.status, 'failed');
  assert.match(failed.reason ?? '', /^config: /);
  assert.deepEqual(seen, []);
  const ok = await runPlatform(options({ BENEFITSATWORK_HOST: 'https://acme.benefitsatwork.be' }));
  assert.equal(ok.status, 'success', ok.reason ?? '');
  assert.deepEqual(seen, [['https://acme.benefitsatwork.be', 'https://cdn.example.de']]);
  db.close();
});
