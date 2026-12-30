import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { KEYS, readToastSeen } from '../src/background/store.ts';
import { syncAll } from '../src/background/sync.ts';
import { dismissTab, evaluateTab, markLoading } from '../src/background/tabs.ts';
import type { ToastMode } from '../src/shared/messages.ts';
import { ceraFeed, harness, publish, setSettings } from './bg-helpers.ts';

const SHOP = 'https://www.footlocker.be/nl/sale';
const D = 24 * 60 * 60 * 1000;

async function setup(toastMode: ToastMode, granted = true) {
  const h = harness({ granted });
  await setSettings(h, { enabledPlatforms: ['cera'], toastMode });
  publish(h, [{ platformId: 'cera', adapter: 'absolute-link@1', feed: ceraFeed() }]);
  await syncAll(h.ctx);
  h.fake.tabs.set(1, { id: 1, url: SHOP });
  return h;
}

const toasts = (h: Awaited<ReturnType<typeof setup>>) => h.fake.scripts.filter((s) => s.files).length;

async function visit(h: Awaited<ReturnType<typeof setup>>, url = SHOP, tabId = 1) {
  await markLoading(h.ctx, tabId);
  return evaluateTab(h.ctx, tabId, url, 'complete');
}

describe('tabs: badge', () => {
  it('shows the match count and clears it on non-matching pages', async () => {
    const h = await setup('badge_only');
    const res = await evaluateTab(h.ctx, 1, SHOP, 'activated');
    assert.equal(res.count, 1);
    assert.equal(h.fake.badges.get(1), '1');
    await evaluateTab(h.ctx, 1, 'https://example.org/', 'url');
    assert.equal(h.fake.badges.get(1), '');
  });
});

describe('tabs: toast modes', () => {
  it('every_visit: once per navigation, injects toast.js then the payload', async () => {
    const h = await setup('every_visit');
    assert.equal((await visit(h)).toast, true);
    assert.deepEqual(h.fake.scripts[0]?.files, ['content/toast.js']);
    const payload = h.fake.scripts[1]?.args?.[0] as {
      hostname: string;
      groups: Array<{ offers: unknown[] }>;
    };
    assert.equal(payload.hostname, 'footlocker.be');
    assert.equal(payload.groups[0]?.offers.length, 1);
    // Further updates without a new document load: no repeat.
    await evaluateTab(h.ctx, 1, SHOP, 'complete');
    await evaluateTab(h.ctx, 1, SHOP, 'activated');
    assert.equal(toasts(h), 1);
    // A new navigation on the same site toasts again.
    await visit(h, 'https://www.footlocker.be/nl/heren');
    assert.equal(toasts(h), 2);
  });

  it('every_visit: a dismissal holds while the tab stays on the site', async () => {
    const h = await setup('every_visit');
    await visit(h);
    await dismissTab(h.ctx, 1);
    await visit(h);
    assert.equal(toasts(h), 1);
    await visit(h, 'https://example.org/');
    await visit(h);
    assert.equal(toasts(h), 2);
  });

  it('daily: once per hostname per Brussels day, pruning old entries', async () => {
    const h = await setup('daily');
    await h.fake.chrome.storage.local.set({ [KEYS.toastSeen]: { 'old.be': '2026-12-01' } });
    await visit(h);
    await visit(h);
    h.fake.tabs.set(2, { id: 2, url: SHOP });
    await visit(h, SHOP, 2);
    assert.equal(toasts(h), 1);
    assert.deepEqual(await readToastSeen(h.ctx), { 'footlocker.be': '2026-12-28' });
    h.clock.now += D;
    await visit(h);
    assert.equal(toasts(h), 2);
  });

  it('badge_only: never injects', async () => {
    const h = await setup('badge_only');
    await visit(h);
    assert.equal(toasts(h), 0);
    assert.equal(h.fake.badges.get(1), '1');
  });

  it('does not inject without host permission for the origin', async () => {
    const h = await setup('every_visit', false);
    const asked: string[][] = [];
    h.fake.setGranted((origins) => {
      asked.push(origins);
      return false;
    });
    const res = await visit(h);
    assert.equal(res.toast, false);
    assert.equal(h.fake.scripts.length, 0);
    assert.deepEqual(asked, [['https://www.footlocker.be/*']]);
    assert.equal(h.fake.badges.get(1), '1');
  });

  it('injection failures (restricted pages) are swallowed', async () => {
    const h = await setup('every_visit');
    h.fake.raw.scripting.executeScript = async () => {
      throw new Error('Cannot access contents of the page');
    };
    assert.equal((await visit(h)).toast, false);
  });
});
