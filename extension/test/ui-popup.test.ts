import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { mountPopup } from '../src/popup/view.ts';
import type { PlatformGroup } from '../src/shared/messages.ts';
import { bundledPlatforms } from '../src/ui/platforms.ts';
import { dom, fakeSend, flush, MALICIOUS, offer, status } from './ui-helpers.ts';

const platforms = bundledPlatforms();

function setup(send: ReturnType<typeof fakeSend>, extra: { hostPermission?: () => Promise<boolean> } = {}) {
  const { doc, root, window } = dom();
  let optionsOpened = 0;
  const app = mountPopup({
    doc,
    root,
    send,
    platforms,
    navigatorLanguages: ['nl-BE'],
    getActiveTabId: async () => 7,
    openOptions: () => {
      optionsOpened += 1;
    },
    requestHostPermission: extra.hostPermission ?? (async () => true),
    debounceMs: 0,
  });
  return { doc, root, window, app, opened: () => optionsOpened };
}

const ceraGroup = (offers = [offer()]): PlatformGroup => ({ platformId: 'cera', offers });

describe('popup', () => {
  test('bundled descriptors validate', () => {
    assert.deepEqual(
      platforms.map((p) => p.id),
      ['benefitsatwork', 'cera', 'eneco', 'engie', 'luminus'],
    );
  });

  test('no platforms → CTA opens options', async () => {
    const send = fakeSend();
    const { root, app, opened } = setup(send);
    await app;
    assert.equal(root.querySelector('.empty-title')?.textContent, 'Nog geen platformen gekozen');
    (root.querySelector('.empty-actions button') as HTMLButtonElement).click();
    assert.equal(opened(), 1);
  });

  test('this site: renders grouped matches in the browser language, text only', async () => {
    const send = fakeSend(
      { enabledPlatforms: ['cera'] },
      {
        getTabMatches: () => ({
          hostname: 'footlocker.be',
          groups: [ceraGroup([offer({ merchantName: MALICIOUS, availabilityState: 'unconfirmed' })])],
        }),
      },
    );
    const { root, doc, app } = setup(send);
    await app;
    assert.equal(doc.documentElement.lang, 'nl');
    assert.equal(root.querySelector('.panel-title')?.textContent, 'Op footlocker.be');
    assert.equal(root.querySelector('.group-title')?.textContent?.startsWith('Cera'), true);
    assert.equal(root.querySelector('.offer-merchant')?.textContent, MALICIOUS);
    assert.equal(root.querySelectorAll('img').length, 0);
    assert.equal(root.querySelector('.offer-state')?.textContent, 'Beschikbaarheid niet bevestigd');
    assert.deepEqual(send.calls.find((c) => c.type === 'getTabMatches')?.payload, { tabId: 7 });
  });

  test('open goes through openOffer; save toggles', async () => {
    const send = fakeSend(
      { enabledPlatforms: ['cera'] },
      { getTabMatches: () => ({ hostname: 'footlocker.be', groups: [ceraGroup()] }) },
    );
    const { root, app } = setup(send);
    await app;
    const [open, save] = [...root.querySelectorAll('.offer-actions button')] as HTMLButtonElement[];
    open?.click();
    save?.click();
    await flush();
    assert.ok(
      send.calls.some(
        (c) => c.type === 'openOffer' && (c.payload as { offerId: string }).offerId === 'cera:sku:1',
      ),
    );
    assert.equal(save?.textContent, 'Bewaard');
    assert.equal(root.querySelectorAll('a[href]').length, 0);
  });

  test('needsSettings offer shows settings button instead of Open', async () => {
    const send = fakeSend(
      { enabledPlatforms: ['benefitsatwork'] },
      {
        getTabMatches: () => ({
          hostname: 'x.be',
          groups: [
            {
              platformId: 'benefitsatwork',
              offers: [offer({ platformId: 'benefitsatwork', url: null, needsSettings: true })],
            },
          ],
        }),
        getStatus: () =>
          status({
            platforms: [
              {
                platformId: 'benefitsatwork',
                enabled: true,
                health: 'healthy',
                offerCount: 1,
                updatedAt: null,
                lastAttemptAt: null,
                lastSuccessAt: null,
                error: null,
                missingSettings: true,
              },
            ],
          }),
      },
    );
    const { root, app, opened } = setup(send);
    await app;
    assert.match(
      root.querySelector('.notices')?.textContent ?? '',
      /Benefits@Work heeft nog één gegeven nodig/,
    );
    const actions = root.querySelector('.offer-actions') as HTMLElement;
    assert.equal(actions.querySelector('button')?.textContent, 'Instellingen openen');
    (actions.querySelector('button') as HTMLButtonElement).click();
    assert.equal(opened(), 1);
  });

  test('no website access → explanation and grant button calls permission request', async () => {
    let requested = 0;
    const send = fakeSend(
      { enabledPlatforms: ['cera'] },
      { getStatus: () => status({ hostPermission: false }) },
    );
    const { root, app } = setup(send, {
      hostPermission: async () => {
        requested += 1;
        return false;
      },
    });
    await app;
    assert.equal(root.querySelector('.notice-title')?.textContent, 'Toegang tot websites nodig');
    (root.querySelector('.notice button') as HTMLButtonElement).click();
    await flush();
    assert.equal(requested, 1);
  });

  test('site not matched and energy platform empty', async () => {
    const send = fakeSend(
      { enabledPlatforms: ['eneco'] },
      {
        getStatus: () =>
          status({
            platforms: [
              {
                platformId: 'eneco',
                enabled: true,
                health: 'empty',
                offerCount: 0,
                updatedAt: null,
                lastAttemptAt: null,
                lastSuccessAt: null,
                error: null,
                missingSettings: false,
              },
            ],
          }),
      },
    );
    const { root, app } = setup(send);
    await app;
    assert.equal(root.querySelector('.empty-title')?.textContent, 'Geen voordelen gevonden op deze site.');
    assert.match(root.querySelector('.notices')?.textContent ?? '', /Eneco: nog geen voordelen/);
    assert.match(root.querySelector('.sync-row')?.textContent ?? '', /Nog geen voordelen/);
  });

  test('search: debounced query with platform filter chips', async () => {
    const send = fakeSend(
      { enabledPlatforms: ['benefitsatwork', 'cera'] },
      { search: ({ query }) => ({ groups: query === 'foot' ? [ceraGroup()] : [], total: 1 }) },
    );
    const { root, window, app } = setup(send);
    const popup = await app;
    await popup.showTab('search');
    const input = root.querySelector('input[type="search"]') as HTMLInputElement;
    assert.equal(root.querySelector('.hint')?.textContent, 'Typ minstens twee tekens.');
    const chips = [...root.querySelectorAll('.chip')] as HTMLButtonElement[];
    assert.deepEqual(
      chips.map((c) => c.textContent),
      ['Alle', 'Benefits@Work', 'Cera'],
    );
    chips[2]?.click();
    input.value = 'foot';
    input.dispatchEvent(new window.Event('input'));
    await flush();
    const call = send.calls.filter((c) => c.type === 'search').at(-1);
    assert.deepEqual(call?.payload, { query: 'foot', platformIds: ['cera'] });
    assert.equal(root.querySelector('.offer-merchant')?.textContent, 'Foot Locker');
    input.value = 'zzz';
    input.dispatchEvent(new window.Event('input'));
    await flush();
    assert.equal(root.querySelector('.empty-title')?.textContent, 'Niets gevonden voor “zzz”.');
  });

  test('saved tab and sync now', async () => {
    const send = fakeSend({ enabledPlatforms: ['cera'] }, { getSaved: () => ({ groups: [] }) });
    const { root, app } = setup(send);
    const popup = await app;
    await popup.showTab('saved');
    assert.match(root.querySelector('.empty-title')?.textContent ?? '', /^Nog niets bewaard/);
    assert.equal(root.querySelector('[role="tab"][aria-selected="true"]')?.textContent, 'Bewaard');
    (root.querySelector('.footer-actions button') as HTMLButtonElement).click();
    await flush();
    assert.deepEqual(send.calls.find((c) => c.type === 'syncNow')?.payload, { force: true });
  });

  test('language change re-renders without reload', async () => {
    const send = fakeSend({ enabledPlatforms: ['cera'] });
    const { root, doc, app } = setup(send);
    const popup = await app;
    send.settings.uiLanguage = 'fr';
    await popup.refresh();
    assert.equal(doc.documentElement.lang, 'fr');
    assert.equal(root.querySelector('[role="tab"]')?.textContent, 'Ce site');
  });
});
