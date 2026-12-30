import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  deletePlatformData,
  KEYS,
  markToastSeen,
  migrate,
  normalizeSettings,
  readSaved,
  readSettings,
  readStorageVersion,
  readToastSeen,
  resetAll,
  SESSION_KEYS,
  STORAGE_VERSION,
  setSaved,
} from '../src/background/store.ts';
import { DEFAULT_SETTINGS } from '../src/shared/messages.ts';
import { harness } from './bg-helpers.ts';

describe('store: settings', () => {
  it('returns defaults when nothing is stored', async () => {
    const h = harness();
    assert.deepEqual(await readSettings(h.ctx), DEFAULT_SETTINGS);
  });

  it('normalises corrupted settings', () => {
    const s = normalizeSettings({
      enabledPlatforms: ['cera', 'cera', 'BAD ID', 3],
      platformSettings: { benefitsatwork: { tenant: 'acme', evil: { nested: 1 } }, 'x y': {} },
      uiLanguage: 'klingon',
      toastMode: 'always',
      translateOffers: 'yes',
      onboardingDone: true,
    });
    assert.deepEqual(s, {
      enabledPlatforms: ['cera'],
      platformSettings: { benefitsatwork: { tenant: 'acme' } },
      uiLanguage: 'auto',
      toastMode: 'every_visit',
      translateOffers: false,
      onboardingDone: true,
    });
  });
});

describe('store: removed platforms', () => {
  it('drops enabled ids that are no longer bundled', async () => {
    const h = harness();
    await h.fake.chrome.storage.local.set({
      'settings.v1': { ...DEFAULT_SETTINGS, enabledPlatforms: ['cera', 'eneco'] },
    });
    assert.deepEqual((await readSettings(h.ctx)).enabledPlatforms, ['cera']);
  });
});

describe('store: migrations', () => {
  it('migrates a fresh install to the current version and drops unknown keys', async () => {
    const h = harness();
    await h.fake.chrome.storage.local.set({
      legacyCache: { x: 1 },
      'feed.v1.cera': { keep: true },
      [KEYS.settings]: { toastMode: 'daily' },
    });
    assert.equal(await readStorageVersion(h.ctx), 0);
    assert.equal(await migrate(h.ctx), STORAGE_VERSION);
    const data = h.fake.raw.storage.local.data;
    assert.equal('legacyCache' in data, false);
    assert.ok('feed.v1.cera' in data);
    assert.equal((await readSettings(h.ctx)).toastMode, 'daily');
    assert.equal(await readStorageVersion(h.ctx), STORAGE_VERSION);
  });

  it('is idempotent and runs custom steps in order', async () => {
    const h = harness();
    const ran: number[] = [];
    const steps = {
      0: async () => {
        ran.push(0);
      },
      1: async () => {
        ran.push(1);
      },
    };
    assert.equal(await migrate(h.ctx, steps, 2), 2);
    assert.equal(await migrate(h.ctx, steps, 2), 2);
    assert.deepEqual(ran, [0, 1]);
  });

  it('fails loudly on a gap in the migration chain', async () => {
    const h = harness();
    await assert.rejects(migrate(h.ctx, {}, 1), /Missing storage migration 0/);
  });
});

describe('store: saved, toastSeen, deletion, reset', () => {
  it('saves and unsaves offer ids', async () => {
    const h = harness();
    await setSaved(h.ctx, 'cera:sku:1', true);
    await setSaved(h.ctx, 'cera:sku:1', true);
    await setSaved(h.ctx, 'benefitsatwork:2', true);
    await setSaved(h.ctx, 'cera:sku:1', false);
    assert.deepEqual(await readSaved(h.ctx), ['benefitsatwork:2']);
    await assert.rejects(setSaved(h.ctx, '../etc', true));
  });

  it('prunes toastSeen entries older than the cutoff', async () => {
    const h = harness();
    await h.fake.chrome.storage.local.set({
      [KEYS.toastSeen]: { 'old.be': '2026-12-01', 'recent.be': '2026-12-27' },
    });
    await markToastSeen(h.ctx, 'new.be', '2026-12-28', '2026-12-21');
    assert.deepEqual(await readToastSeen(h.ctx), { 'recent.be': '2026-12-27', 'new.be': '2026-12-28' });
  });

  it('deletes a platform feed, all its overlays and status', async () => {
    const h = harness();
    await h.fake.chrome.storage.local.set({
      'feed.v1.cera': {},
      'overlay.v1.cera.en': {},
      'overlay.v1.cera.fr': {},
      'feed.v1.benefitsatwork': {},
      [KEYS.syncStatus]: {
        cera: { lastAttemptAt: null, lastSuccessAt: null, error: null },
        benefitsatwork: {},
      },
    });
    await deletePlatformData(h.ctx, 'cera');
    const keys = Object.keys(h.fake.raw.storage.local.data).sort();
    assert.deepEqual(keys, ['feed.v1.benefitsatwork', KEYS.syncStatus]);
    assert.deepEqual(Object.keys(h.fake.raw.storage.local.data[KEYS.syncStatus] as object), [
      'benefitsatwork',
    ]);
  });

  it('reset deletes everything (local + session) and restores defaults', async () => {
    const h = harness();
    await h.fake.chrome.storage.local.set({
      'feed.v1.cera': {},
      [KEYS.saved]: ['cera:sku:1'],
      [KEYS.settings]: { toastMode: 'daily' },
    });
    await h.fake.chrome.storage.session.set({ [SESSION_KEYS.tabs]: { 1: { hostname: 'x.be' } } });
    const settings = await resetAll(h.ctx);
    assert.deepEqual(settings, DEFAULT_SETTINGS);
    assert.deepEqual(Object.keys(h.fake.raw.storage.local.data).sort(), [KEYS.meta, KEYS.settings]);
    assert.deepEqual(h.fake.raw.storage.session.data, {});
  });
});
