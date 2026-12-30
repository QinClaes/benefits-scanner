import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { invalidateCatalog } from '../src/background/host-index.ts';
import { KEYS, readFeed, readOverlay, readSyncStatus } from '../src/background/store.ts';
import { syncAll, syncIndex } from '../src/background/sync.ts';
import {
  bawFeed,
  bawOffer,
  ceraFeed,
  ceraOffer,
  harness,
  ORIGIN,
  publish,
  setSettings,
  sha,
  sha256,
} from './bg-helpers.ts';

const CERA = (feed = ceraFeed(), overlays?: Record<string, Record<string, unknown>>) => ({
  platformId: 'cera',
  adapter: 'absolute-link@1',
  feed,
  ...(overlays ? { overlays } : {}),
});

const overlayFor = (offer: Record<string, unknown>, lang = 'en', extra: Record<string, unknown> = {}) => ({
  schemaVersion: 1,
  platformId: 'cera',
  language: lang,
  sourceSnapshotId: 'cera-2026-12-27T04:31:10Z-3f2a',
  generatedAt: '2026-12-27T05:00:00Z',
  machineTranslated: true,
  model: 'test-model',
  offers: {
    [offer.id as string]: { contentHash: offer.contentHash, title: 'Foot Locker: 15% off', ...extra },
  },
});

describe('sync: index + feeds', () => {
  it('downloads index and enabled feeds with privacy-preserving fetch options', async () => {
    const h = harness();
    await setSettings(h, { enabledPlatforms: ['cera'] });
    publish(h, [CERA()]);
    const summary = await syncAll(h.ctx);
    assert.equal(summary.index, null);
    assert.deepEqual(summary.platforms, [{ platformId: 'cera', changed: true, error: null }]);
    const cached = await readFeed(h.ctx, 'cera');
    assert.equal(cached?.feed.offers.length, 1);
    for (const call of h.net.calls) {
      assert.ok(call.url.startsWith(`${ORIGIN}/v2/`));
      assert.equal(new URL(call.url).search, '');
      assert.equal(call.init.credentials, 'omit');
      assert.equal(call.init.referrerPolicy, 'no-referrer');
      assert.equal(call.init.redirect, 'error');
      assert.equal(call.init.cache, 'no-cache');
      assert.ok(call.init.signal instanceof AbortSignal);
    }
    const status = await readSyncStatus(h.ctx);
    assert.equal(status.cera?.error, null);
    assert.ok(status.cera?.lastSuccessAt);
  });

  it('does not fetch disabled platforms', async () => {
    const h = harness();
    await setSettings(h, { enabledPlatforms: ['cera'] });
    publish(h, [CERA(), { platformId: 'benefitsatwork', adapter: 'tenant-path@1', feed: bawFeed() }]);
    await syncAll(h.ctx);
    assert.equal(
      h.net.calls.some((c) => c.url.includes('benefitsatwork')),
      false,
    );
  });

  it('skips the feed download when the sha256 is unchanged', async () => {
    const h = harness();
    await setSettings(h, { enabledPlatforms: ['cera'] });
    publish(h, [CERA()]);
    await syncAll(h.ctx);
    h.net.calls.length = 0;
    const summary = await syncAll(h.ctx, { force: true });
    assert.equal(summary.platforms[0]?.changed, false);
    assert.deepEqual(
      h.net.calls.map((c) => c.url),
      [`${ORIGIN}/v2/index.json`],
    );
  });

  it('uses If-None-Match and accepts 304 for the index, renewing receivedAt', async () => {
    const h = harness();
    await setSettings(h, { enabledPlatforms: ['cera'] });
    publish(h, [CERA()]);
    await syncIndex(h.ctx);
    h.clock.now += 25 * 60 * 60 * 1000;
    h.net.routes[`${ORIGIN}/v2/index.json`] = (init) => {
      assert.equal((init.headers as Record<string, string>)['If-None-Match'], '"idx1"');
      return { status: 304 };
    };
    const cached = await syncIndex(h.ctx);
    assert.equal(cached?.receivedAt, new Date(h.clock.now).toISOString());
  });

  it('does not refetch an index younger than 24 h unless forced', async () => {
    const h = harness();
    publish(h, [CERA()]);
    await syncIndex(h.ctx);
    await syncIndex(h.ctx);
    assert.equal(h.net.calls.length, 1);
    await syncIndex(h.ctx, { force: true });
    assert.equal(h.net.calls.length, 2);
  });

  it('rejects an oversized body while streaming and keeps the last good feed', async () => {
    const h = harness();
    await setSettings(h, { enabledPlatforms: ['cera'] });
    publish(h, [CERA()]);
    await syncAll(h.ctx);
    const newer = ceraFeed({ generatedAt: '2026-12-28T04:35:02Z', snapshotId: 'cera-new' });
    const { index } = publish(h, [CERA(newer)]);
    const big = new Uint8Array(4 * 1024 * 1024 + 10).fill(32);
    h.net.routes[`${ORIGIN}/v2/platforms/cera.json`] = { body: big };
    void index;
    const summary = await syncAll(h.ctx, { force: true });
    assert.equal(summary.platforms[0]?.error, 'too_large');
    assert.equal((await readFeed(h.ctx, 'cera'))?.feed.snapshotId, 'cera-2026-12-27T04:31:10Z-3f2a');
  });

  it('rejects a declared Content-Length above the cap', async () => {
    const h = harness();
    await setSettings(h, { enabledPlatforms: ['cera'] });
    publish(h, [CERA()]);
    h.net.routes[`${ORIGIN}/v2/platforms/cera.json`] = {
      body: '{}',
      headers: { 'content-length': '99999999' },
    };
    const summary = await syncAll(h.ctx);
    assert.equal(summary.platforms[0]?.error, 'too_large');
  });

  it('rejects a body whose sha256 differs from the index', async () => {
    const h = harness();
    await setSettings(h, { enabledPlatforms: ['cera'] });
    publish(h, [CERA()]);
    h.net.routes[`${ORIGIN}/v2/platforms/cera.json`] = {
      body: JSON.stringify(ceraFeed({ snapshotId: 'cera-x' })),
    };
    const summary = await syncAll(h.ctx);
    assert.equal(summary.platforms[0]?.error, 'integrity');
    assert.equal(await readFeed(h.ctx, 'cera'), null);
  });

  it('rejects a schema-invalid feed even with a matching sha256', async () => {
    const h = harness();
    await setSettings(h, { enabledPlatforms: ['cera'] });
    const evil = ceraFeed({}, [ceraOffer({ link: { kind: 'absolute', url: 'https://evil.example/phish' } })]);
    publish(h, [CERA(evil)]);
    const summary = await syncAll(h.ctx);
    assert.equal(summary.platforms[0]?.error, 'invalid');
    assert.equal(await readFeed(h.ctx, 'cera'), null);
  });

  it('rejects a non-JSON content type', async () => {
    const h = harness();
    await setSettings(h, { enabledPlatforms: ['cera'] });
    publish(h, [CERA()]);
    const route = h.net.routes[`${ORIGIN}/v2/platforms/cera.json`] as { body: string };
    h.net.routes[`${ORIGIN}/v2/platforms/cera.json`] = {
      body: route.body,
      headers: { 'content-type': 'text/html' },
    };
    assert.equal((await syncAll(h.ctx)).platforms[0]?.error, 'invalid');
  });

  it('refuses older generations (rollback guard)', async () => {
    const h = harness();
    await setSettings(h, { enabledPlatforms: ['cera'] });
    publish(h, [CERA()]);
    await syncAll(h.ctx);
    const older = ceraFeed(
      {
        generatedAt: '2026-12-20T04:35:02Z',
        snapshotId: 'cera-old',
        health: { status: 'healthy', sourceCheckedAt: null, coverageGaps: [] },
      },
      [ceraOffer({ sources: [], availability: undefined })],
    );
    publish(h, [CERA(older)], { generatedAt: '2026-12-29T04:00:00Z' });
    const summary = await syncAll(h.ctx, { force: true });
    assert.equal(summary.platforms[0]?.error, 'rollback');
    assert.equal((await readFeed(h.ctx, 'cera'))?.feed.generatedAt, '2026-12-27T04:35:02Z');
  });

  it('refuses a reused snapshotId with different content', async () => {
    const h = harness();
    await setSettings(h, { enabledPlatforms: ['cera'] });
    publish(h, [CERA()]);
    await syncAll(h.ctx);
    const same = ceraFeed({}, [ceraOffer({ title: 'Changed title' })]);
    publish(h, [CERA(same)], { generatedAt: '2026-12-29T04:00:00Z' });
    assert.equal((await syncAll(h.ctx, { force: true })).platforms[0]?.error, 'rollback');
  });

  it('refuses an older index generation', async () => {
    const h = harness();
    publish(h, [CERA()]);
    await syncIndex(h.ctx);
    publish(h, [CERA()], { generatedAt: '2026-12-01T00:00:00Z' });
    await assert.rejects(syncIndex(h.ctx, { force: true }), { code: 'rollback' });
  });

  it('keeps the last good feed on network failure and records the error per platform', async () => {
    const h = harness();
    await setSettings(h, { enabledPlatforms: ['cera', 'benefitsatwork'] });
    publish(h, [CERA(), { platformId: 'benefitsatwork', adapter: 'tenant-path@1', feed: bawFeed() }]);
    await syncAll(h.ctx);
    const newer = ceraFeed({ generatedAt: '2026-12-28T04:35:02Z', snapshotId: 'cera-new' });
    publish(
      h,
      [
        CERA(newer),
        {
          platformId: 'benefitsatwork',
          adapter: 'tenant-path@1',
          feed: bawFeed({ generatedAt: '2026-12-28T04:12:00Z', snapshotId: 'benefitsatwork-new' }),
        },
      ],
      { generatedAt: '2026-12-29T04:00:00Z' },
    );
    h.net.routes[`${ORIGIN}/v2/platforms/cera.json`] = { fail: true };
    const summary = await syncAll(h.ctx, { force: true });
    const byId = Object.fromEntries(summary.platforms.map((p) => [p.platformId, p]));
    assert.equal(byId.cera?.error, 'network');
    assert.equal(byId.benefitsatwork?.error, null);
    assert.equal((await readFeed(h.ctx, 'cera'))?.feed.snapshotId, 'cera-2026-12-27T04:31:10Z-3f2a');
    assert.equal((await readFeed(h.ctx, 'benefitsatwork'))?.feed.snapshotId, 'benefitsatwork-new');
    const status = await readSyncStatus(h.ctx);
    assert.equal(status.cera?.error, 'network');
    assert.ok(status.cera?.lastSuccessAt);
  });

  it('records http errors and index failures without touching caches', async () => {
    const h = harness();
    await setSettings(h, { enabledPlatforms: ['cera'] });
    h.net.routes[`${ORIGIN}/v2/index.json`] = { status: 500, body: 'oops' };
    const summary = await syncAll(h.ctx);
    assert.equal(summary.index, 'http');
    assert.equal((await readSyncStatus(h.ctx)).cera?.error, 'http');
  });

  it('marks enabled platforms absent from the index as not_in_index', async () => {
    const h = harness();
    await setSettings(h, { enabledPlatforms: ['luminus'] });
    publish(h, [CERA()]);
    assert.equal((await syncAll(h.ctx)).platforms[0]?.error, 'not_in_index');
  });

  it('ignores index entries with unknown adapters or newer minExtensionVersion', async () => {
    const h = harness();
    await setSettings(h, { enabledPlatforms: ['cera', 'benefitsatwork'] });
    const { index } = publish(h, [
      CERA(),
      { platformId: 'benefitsatwork', adapter: 'tenant-path@1', feed: bawFeed() },
    ]);
    const platforms = index.platforms as Array<Record<string, unknown>>;
    (platforms[0] as Record<string, unknown>).adapter = 'magic-link@9';
    (platforms[1] as Record<string, unknown>).minExtensionVersion = '9.0.0';
    h.net.routes[`${ORIGIN}/v2/index.json`] = { body: JSON.stringify(index) };
    const summary = await syncAll(h.ctx);
    assert.deepEqual(
      summary.platforms.map((p) => p.error),
      ['unsupported', 'unsupported'],
    );
    assert.equal(
      h.net.calls.some((c) => c.url.includes('/platforms/')),
      false,
    );
  });

  it('coalesces concurrent syncs into one fetch per document', async () => {
    const h = harness();
    await setSettings(h, { enabledPlatforms: ['cera'] });
    publish(h, [CERA()]);
    await Promise.all([syncAll(h.ctx), syncAll(h.ctx), syncAll(h.ctx)]);
    const feedCalls = h.net.calls.filter((c) => c.url.endsWith('/cera.json'));
    assert.equal(feedCalls.length, 1);
    assert.equal(h.net.calls.filter((c) => c.url.endsWith('/index.json')).length, 1);
  });

  it('invalidates the in-memory catalogue after a change', async () => {
    const h = harness();
    await setSettings(h, { enabledPlatforms: ['cera'] });
    publish(h, [CERA()]);
    h.ctx.state.catalog = Promise.resolve('stale');
    await syncAll(h.ctx);
    assert.equal(h.ctx.state.catalog, null);
    invalidateCatalog(h.ctx);
  });
});

describe('sync: translation overlays', () => {
  const offer = ceraOffer();

  it('does not download overlays unless translateOffers is on', async () => {
    const h = harness({ languages: ['en'] });
    await setSettings(h, { enabledPlatforms: ['cera'], translateOffers: false });
    publish(h, [CERA(ceraFeed(), { en: overlayFor(offer) })]);
    await syncAll(h.ctx);
    assert.equal(
      h.net.calls.some((c) => c.url.includes('/translations/')),
      false,
    );
  });

  it('does not download overlays when the UI language is nl', async () => {
    const h = harness({ languages: ['en'] });
    await setSettings(h, { enabledPlatforms: ['cera'], translateOffers: true, uiLanguage: 'nl' });
    publish(h, [CERA(ceraFeed(), { en: overlayFor(offer) })]);
    await syncAll(h.ctx);
    assert.equal(
      h.net.calls.some((c) => c.url.includes('/translations/')),
      false,
    );
  });

  it('downloads only the UI-language overlay when enabled, and drops it when disabled', async () => {
    const h = harness({ languages: ['fr-BE'] });
    await setSettings(h, { enabledPlatforms: ['cera'], translateOffers: true, uiLanguage: 'en' });
    publish(h, [CERA(ceraFeed(), { en: overlayFor(offer), fr: overlayFor(offer, 'fr') })]);
    await syncAll(h.ctx);
    const urls = h.net.calls.map((c) => c.url).filter((u) => u.includes('/translations/'));
    assert.deepEqual(urls, [`${ORIGIN}/v2/translations/cera.en.json`]);
    assert.ok(await readOverlay(h.ctx, 'cera', 'en'));
    await setSettings(h, { enabledPlatforms: ['cera'], translateOffers: false });
    await syncAll(h.ctx, { force: true });
    assert.equal(await readOverlay(h.ctx, 'cera', 'en'), null);
  });

  it('rejects an overlay with the wrong sha256 but keeps the feed', async () => {
    const h = harness();
    await setSettings(h, { enabledPlatforms: ['cera'], translateOffers: true, uiLanguage: 'de' });
    publish(h, [CERA(ceraFeed(), { de: overlayFor(offer, 'de') })]);
    h.net.routes[`${ORIGIN}/v2/translations/cera.de.json`] = {
      body: JSON.stringify(overlayFor(offer, 'de', { title: 'x' })),
    };
    const summary = await syncAll(h.ctx);
    assert.equal(summary.platforms[0]?.error, null);
    assert.ok(await readFeed(h.ctx, 'cera'));
    assert.equal(await readOverlay(h.ctx, 'cera', 'de'), null);
  });

  it('never stores raw bodies or error text', async () => {
    const h = harness();
    await setSettings(h, { enabledPlatforms: ['benefitsatwork'] });
    publish(h, [{ platformId: 'benefitsatwork', adapter: 'tenant-path@1', feed: bawFeed({}, [bawOffer()]) }]);
    h.net.routes[`${ORIGIN}/v2/platforms/benefitsatwork.json`] = { status: 404, body: 'secret server text' };
    await syncAll(h.ctx);
    assert.equal(JSON.stringify(h.fake.raw.storage.local.data).includes('secret server text'), false);
    assert.equal(KEYS.feed('benefitsatwork') in h.fake.raw.storage.local.data, false);
    void sha;
    void sha256;
  });
});
