import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { handleMessage, validatePatch } from '../src/background/router.ts';
import { readSettings } from '../src/background/store.ts';
import { syncAll } from '../src/background/sync.ts';
import {
  bawFeed,
  bawOffer,
  ceraFeed,
  EXT_BASE,
  extensionSender,
  harness,
  publish,
  setSettings,
  tabSender,
} from './bg-helpers.ts';

const SHOP = 'https://www.footlocker.be/nl';
const CERA_ID = 'cera:sku:0116a1bd4d105b3f53d5e9184d4257ec';

async function setup() {
  const h = harness();
  await setSettings(h, { enabledPlatforms: ['cera', 'benefitsatwork'] });
  publish(h, [
    { platformId: 'cera', adapter: 'absolute-link@1', feed: ceraFeed() },
    { platformId: 'benefitsatwork', adapter: 'tenant-path@1', feed: bawFeed({}, [bawOffer()]) },
  ]);
  await syncAll(h.ctx);
  h.fake.tabs.set(7, { id: 7, url: SHOP, active: true });
  return h;
}

const ext = extensionSender();

describe('router: envelope + allowlist', () => {
  it('rejects malformed envelopes and unknown types', async () => {
    const h = await setup();
    for (const message of [
      null,
      'getStatus',
      [],
      { type: 'evalCode' },
      { type: 'toString' },
      { type: '__proto__' },
      { type: 'getStatus', extra: 1 },
    ]) {
      const reply = await handleMessage(h.ctx, message, ext);
      assert.equal(reply.ok, false, JSON.stringify(message));
    }
  });

  it('rejects unexpected payload fields and bad types', async () => {
    const h = await setup();
    const bad = [
      { type: 'getStatus', payload: { x: 1 } },
      { type: 'search', payload: { query: 5 } },
      { type: 'search', payload: { query: 'x'.repeat(201) } },
      { type: 'search', payload: { query: 'a', limit: 0 } },
      { type: 'search', payload: { query: 'a', platformIds: ['../x'] } },
      { type: 'getTabMatches', payload: { tabId: -1 } },
      { type: 'setSaved', payload: { offerId: CERA_ID, saved: 'yes' } },
      { type: 'setSaved', payload: { offerId: '<script>', saved: true } },
      { type: 'openOffer', payload: {} },
      { type: 'syncNow', payload: { force: 'true' } },
      { type: 'setSettings', payload: { patch: [] } },
    ];
    for (const message of bad)
      assert.equal((await handleMessage(h.ctx, message, ext)).ok, false, JSON.stringify(message));
  });

  it('never echoes internal error text', async () => {
    const h = await setup();
    h.fake.raw.tabs.query = async () => {
      throw new Error('secret internals');
    };
    h.fake.raw.permissions.contains = async () => {
      throw new Error('secret internals');
    };
    const reply = await handleMessage(h.ctx, { type: 'getStatus' }, ext);
    assert.equal(JSON.stringify(reply).includes('secret'), false);
  });
});

describe('router: sender checks', () => {
  it('accepts extension pages for every message', async () => {
    const h = await setup();
    const reply = await handleMessage(h.ctx, { type: 'getSettings', payload: {} }, ext);
    assert.equal(reply.ok, true);
  });

  it('rejects other extensions and frames', async () => {
    const h = await setup();
    const other = { id: 'zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz', url: 'chrome-extension://zzzz/popup.html' };
    assert.equal((await handleMessage(h.ctx, { type: 'getSettings' }, other)).ok, false);
    const subframe = { ...tabSender(7, SHOP), frameId: 3 };
    assert.equal((await handleMessage(h.ctx, { type: 'dismissToast' }, subframe)).ok, false);
    assert.equal((await handleMessage(h.ctx, { type: 'getSettings' }, {})).ok, false);
  });

  it('content scripts may only send toast messages', async () => {
    const h = await setup();
    const toast = tabSender(7, SHOP);
    for (const type of [
      'getSettings',
      'setSettings',
      'resetAll',
      'search',
      'getSaved',
      'syncNow',
      'getStatus',
      'getTabMatches',
    ]) {
      assert.equal((await handleMessage(h.ctx, { type, payload: {} }, toast)).ok, false, type);
    }
    assert.equal((await handleMessage(h.ctx, { type: 'dismissToast' }, toast)).ok, true);
  });

  it('a page claiming an extension URL in a tab is still a content script', async () => {
    const h = await setup();
    const spoof = { ...tabSender(7, SHOP), url: `${EXT_BASE}options/options.html` };
    assert.equal((await handleMessage(h.ctx, { type: 'resetAll' }, spoof)).ok, false);
  });

  it('toast messages only for offers matched on the sending tab', async () => {
    const h = await setup();
    const toast = tabSender(7, SHOP);
    const elsewhere = tabSender(8, 'https://example.org/');
    const save = (offerId: string) => ({ type: 'setSaved', payload: { offerId, saved: true } });
    assert.equal((await handleMessage(h.ctx, save(CERA_ID), toast)).ok, true);
    assert.equal((await handleMessage(h.ctx, save(CERA_ID), elsewhere)).ok, false);
    assert.equal((await handleMessage(h.ctx, save('benefitsatwork:10001'), toast)).ok, false);
    const open = { type: 'openOffer', payload: { offerId: CERA_ID } };
    assert.equal((await handleMessage(h.ctx, open, elsewhere)).ok, false);
    assert.deepEqual(await handleMessage(h.ctx, open, toast), { ok: true, data: { ok: true } });
    assert.deepEqual(h.fake.created, ['https://voordelen.cera.coop/foot-locker-1']);
  });
});

describe('router: handlers', () => {
  it('openOffer reports needs_settings for a tenant platform without tenant', async () => {
    const h = await setup();
    const reply = await handleMessage(
      h.ctx,
      { type: 'openOffer', payload: { offerId: 'benefitsatwork:10001' } },
      ext,
    );
    assert.deepEqual(reply, { ok: true, data: { ok: false, reason: 'needs_settings' } });
    const unknown = await handleMessage(
      h.ctx,
      { type: 'openOffer', payload: { offerId: 'cera:sku:nope' } },
      ext,
    );
    assert.deepEqual(unknown, { ok: true, data: { ok: false, reason: 'unknown_offer' } });
    assert.deepEqual(h.fake.created, []);
  });

  it('getTabMatches uses the active tab or a given tabId', async () => {
    const h = await setup();
    const reply = await handleMessage(h.ctx, { type: 'getTabMatches', payload: {} }, ext);
    assert.ok(reply.ok);
    const data = reply.data as { hostname: string; groups: Array<{ platformId: string }> };
    assert.equal(data.hostname, 'footlocker.be');
    assert.deepEqual(
      data.groups.map((g) => g.platformId),
      ['cera'],
    );
    const missing = await handleMessage(h.ctx, { type: 'getTabMatches', payload: { tabId: 99 } }, ext);
    assert.deepEqual(missing, { ok: true, data: { hostname: null, groups: [] } });
  });

  it('search, saved and status round-trip', async () => {
    const h = await setup();
    const found = await handleMessage(h.ctx, { type: 'search', payload: { query: 'FOOT', limit: 5 } }, ext);
    assert.ok(found.ok && (found.data as { total: number }).total === 1);
    await handleMessage(h.ctx, { type: 'setSaved', payload: { offerId: CERA_ID, saved: true } }, ext);
    const saved = await handleMessage(h.ctx, { type: 'getSaved' }, ext);
    assert.ok(saved.ok);
    assert.equal(
      (saved.data as { groups: Array<{ offers: Array<{ saved: boolean }> }> }).groups[0]?.offers[0]?.saved,
      true,
    );
    const status = await handleMessage(h.ctx, { type: 'getStatus' }, ext);
    assert.ok(status.ok);
    const s = status.data as unknown as {
      version: string;
      hostPermission: boolean;
      platforms: Array<Record<string, unknown>>;
    };
    assert.equal(s.version, '0.1.0');
    assert.equal(s.hostPermission, true);
    const baw = s.platforms.find((p) => p.platformId === 'benefitsatwork');
    assert.equal(baw?.missingSettings, true);
    assert.equal(s.platforms.find((p) => p.platformId === 'cera')?.offerCount, 1);
  });

  it('setSettings validates against bundled descriptors', () => {
    assert.throws(() => validatePatch({ enabledPlatforms: ['nope'] }));
    assert.throws(() => validatePatch({ platformSettings: { benefitsatwork: { tenant: 'Evil.com' } } }));
    assert.throws(() => validatePatch({ platformSettings: { benefitsatwork: { other: 'x' } } }));
    assert.throws(() => validatePatch({ platformSettings: { nope: {} } }));
    assert.throws(() => validatePatch({ uiLanguage: 'xx' }));
    assert.throws(() => validatePatch({ toastMode: 'always' }));
    assert.throws(() => validatePatch({ translateOffers: 1 }));
    assert.throws(() => validatePatch({ hack: true }));
    assert.deepEqual(
      validatePatch({ enabledPlatforms: ['cera', 'benefitsatwork', 'cera'] }).enabledPlatforms,
      ['benefitsatwork', 'cera'],
    );
    assert.deepEqual(
      validatePatch({
        platformSettings: { benefitsatwork: { tenant: 'acme' } },
        uiLanguage: 'fr',
        toastMode: 'daily',
      }),
      {
        platformSettings: { benefitsatwork: { tenant: 'acme' } },
        uiLanguage: 'fr',
        toastMode: 'daily',
      },
    );
  });

  it('disabling a platform deletes its cached feed', async () => {
    const h = await setup();
    const reply = await handleMessage(
      h.ctx,
      { type: 'setSettings', payload: { patch: { enabledPlatforms: ['benefitsatwork'] } } },
      ext,
    );
    assert.ok(reply.ok);
    assert.equal('feed.v1.cera' in h.fake.raw.storage.local.data, false);
    assert.ok('feed.v1.benefitsatwork' in h.fake.raw.storage.local.data);
    assert.deepEqual((await readSettings(h.ctx)).enabledPlatforms, ['benefitsatwork']);
  });

  it('resetAll wipes everything', async () => {
    const h = await setup();
    const reply = await handleMessage(h.ctx, { type: 'resetAll' }, ext);
    assert.ok(reply.ok);
    assert.deepEqual(Object.keys(h.fake.raw.storage.local.data).sort(), ['meta.v1', 'settings.v1']);
  });
});
