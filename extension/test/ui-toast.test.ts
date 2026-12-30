import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { installToast } from '../src/content/toast.ts';
import { MAX_OFFERS_PER_GROUP, renderToast, TOAST_HOST_ID } from '../src/content/toast-view.ts';
import { getToastMessages } from '../src/i18n/index.ts';
import type { ToastPayload } from '../src/shared/messages.ts';
import { TOAST_CSS } from '../src/ui/toast-styles.ts';
import { dom, flush, MALICIOUS, offer } from './ui-helpers.ts';

function payload(overrides: Partial<ToastPayload> = {}): ToastPayload {
  return {
    language: 'en',
    messages: getToastMessages('en'),
    hostname: 'footlocker.be',
    groups: [
      { platformId: 'cera', platformName: 'Cera', accentColor: '#e2001a', offers: [offer()], more: 0 },
    ],
    ...overrides,
  };
}

function deps() {
  const calls: string[] = [];
  return {
    calls,
    openOffer: async (id: string) => {
      calls.push(`open:${id}`);
      return { ok: true };
    },
    setSaved: async (id: string, saved: boolean) => {
      calls.push(`save:${id}:${saved}`);
      return { saved };
    },
    dismiss: async () => {
      calls.push('dismiss');
      return { ok: true };
    },
    originals: new Set<string>(),
  };
}

describe('toast rendering', () => {
  test('renders platform group, merchant, benefit and actions as text', () => {
    const { doc } = dom();
    const handle = renderToast(doc, payload(), deps());
    const { root } = handle;
    assert.equal(handle.host.id, TOAST_HOST_ID);
    assert.equal(root.querySelector('.title')?.textContent, 'You have benefits on footlocker.be');
    assert.equal(root.querySelector('.platform')?.textContent, 'Cera');
    assert.equal(root.querySelector('.merchant')?.textContent, 'Foot Locker');
    assert.equal(root.querySelector('.benefit')?.textContent, '15% korting');
    assert.equal(root.querySelector('.state'), null, 'listed offers make no availability claim');
    assert.equal((root.querySelector('.group') as HTMLElement).style.getPropertyValue('--accent'), '#e2001a');
    const buttons = [...root.querySelectorAll('button')].map((b) => b.textContent);
    assert.deepEqual(buttons, ['×', 'Open', 'Save']);
    assert.equal(root.querySelectorAll('a').length, 0, 'no links built in the page');
  });

  test('malicious strings render as text only', () => {
    const { doc, window } = dom();
    const evil = offer({ merchantName: MALICIOUS, benefit: MALICIOUS, title: MALICIOUS });
    const handle = renderToast(
      doc,
      payload({
        hostname: MALICIOUS,
        groups: [
          {
            platformId: 'cera',
            platformName: MALICIOUS,
            accentColor: 'red;background:url(x)',
            offers: [evil],
            more: 0,
          },
        ],
      }),
      deps(),
    );
    doc.documentElement.append(handle.host);
    const { root } = handle;
    assert.equal(root.querySelectorAll('img').length, 0);
    assert.equal(root.querySelector('.merchant')?.textContent, MALICIOUS);
    assert.equal(root.querySelector('.platform')?.textContent, MALICIOUS);
    assert.equal(
      (root.querySelector('.group') as HTMLElement).getAttribute('style'),
      null,
      'invalid accent ignored',
    );
    assert.equal((window as unknown as { __pwned?: number }).__pwned, undefined);
  });

  test('caps offers per group and shows +N more hint', () => {
    const { doc } = dom();
    const offers = Array.from({ length: 8 }, (_, i) => offer({ id: `cera:sku:${i}`, merchantName: `M${i}` }));
    const { root } = renderToast(
      doc,
      payload({
        groups: [{ platformId: 'cera', platformName: 'Cera', accentColor: '#e2001a', offers, more: 2 }],
      }),
      deps(),
    );
    assert.equal(root.querySelectorAll('.offer').length, MAX_OFFERS_PER_GROUP);
    assert.equal(root.querySelector('.more')?.textContent, '+5 more — click the Benefits Scanner icon');
  });

  test('honest availability labels', () => {
    const { doc } = dom();
    const states = ['orderable', 'unconfirmed', 'sold_out'] as const;
    const offers = states.map((s, i) => offer({ id: `cera:sku:${i}`, availabilityState: s }));
    const { root } = renderToast(
      doc,
      payload({
        language: 'nl',
        messages: getToastMessages('nl'),
        groups: [{ platformId: 'cera', platformName: 'Cera', accentColor: '#e2001a', offers, more: 0 }],
      }),
      deps(),
    );
    assert.deepEqual(
      [...root.querySelectorAll('.state')].map((n) => n.textContent),
      ['Nu te bestellen', 'Beschikbaarheid niet bevestigd', 'Uitverkocht'],
    );
  });

  test('translated note with show-original toggle', () => {
    const { doc } = dom();
    const translated = offer({
      benefit: '15% off',
      title: 'Foot Locker: 15% off',
      translated: true,
      original: { title: 'Foot Locker: 15% korting', benefit: '15% korting', summary: null },
    });
    const d = deps();
    const { root } = renderToast(
      doc,
      payload({
        groups: [
          { platformId: 'cera', platformName: 'Cera', accentColor: '#e2001a', offers: [translated], more: 0 },
        ],
      }),
      d,
    );
    assert.match(
      root.querySelector('.note')?.textContent ?? '',
      /^Automatically translated · Show original$/,
    );
    assert.equal(root.querySelector('.benefit')?.textContent, '15% off');
    (root.querySelector('.note button') as HTMLButtonElement).click();
    assert.equal(root.querySelector('.benefit')?.textContent, '15% korting');
    assert.equal(root.querySelector('.note button')?.textContent, 'Show translation');
    assert.ok(d.originals.has(translated.id));
  });

  test('open, save and close send messages; close removes the toast', async () => {
    const { doc } = dom();
    const d = deps();
    const handle = renderToast(doc, payload(), d);
    doc.documentElement.append(handle.host);
    const [close, open, save] = [...handle.root.querySelectorAll('button')] as HTMLButtonElement[];
    open?.click();
    save?.click();
    await flush();
    assert.equal(save?.textContent, 'Saved');
    assert.equal(save?.getAttribute('aria-pressed'), 'true');
    close?.click();
    await flush();
    assert.deepEqual(d.calls, ['open:cera:sku:1', 'save:cera:sku:1:true', 'dismiss']);
    assert.equal(doc.getElementById(TOAST_HOST_ID), null);
  });

  test('Escape closes; nothing is focused on appear', async () => {
    const { doc, window } = dom();
    const d = deps();
    const handle = renderToast(doc, payload(), d);
    doc.documentElement.append(handle.host);
    assert.equal(doc.activeElement, doc.body);
    const button = handle.root.querySelector('button') as HTMLButtonElement;
    button.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await flush();
    assert.equal(handle.host.isConnected, false);
    assert.deepEqual(d.calls, ['dismiss']);
  });

  test('stylesheet is isolated and motion/colour-scheme aware', () => {
    const { doc } = dom();
    const { root } = renderToast(doc, payload(), deps());
    assert.ok(
      root.adoptedStyleSheets.length > 0 || root.querySelector('style'),
      'styles applied inside the shadow root',
    );
    assert.match(TOAST_CSS, /:host\s*\{\s*all:\s*initial/);
    assert.match(TOAST_CSS, /prefers-reduced-motion/);
    assert.match(TOAST_CSS, /prefers-color-scheme:\s*dark/);
    assert.doesNotMatch(TOAST_CSS, /url\(|@import|@font-face/);
  });
});

describe('toast entry', () => {
  test('installToast is idempotent and re-invocation replaces the toast', () => {
    const { doc } = dom();
    const scope: Record<string, unknown> = {};
    const d = deps();
    const show = installToast(scope, doc, d);
    assert.equal(installToast(scope, doc, d), show);
    show(payload());
    show(payload({ hostname: 'second.be' }));
    const hosts = doc.querySelectorAll(`#${TOAST_HOST_ID}`);
    assert.equal(hosts.length, 1);
    assert.equal(typeof scope.__benefitsScannerToast, 'function');
    show(payload({ groups: [] }));
    assert.equal(doc.getElementById(TOAST_HOST_ID), null, 'empty payload removes the toast');
  });

  test('host is attached to documentElement without reading the page', () => {
    const { doc } = dom('<!doctype html><html><body><p id="secret">secret</p></body></html>');
    const show = installToast({}, doc, deps());
    show(payload());
    const host = doc.getElementById(TOAST_HOST_ID);
    assert.equal(host?.parentElement, doc.documentElement);
    assert.equal(host?.shadowRoot, null, 'shadow root is closed');
    assert.equal(doc.getElementById('secret')?.textContent, 'secret');
  });
});
