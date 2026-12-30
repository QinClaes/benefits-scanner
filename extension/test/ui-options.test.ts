import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { mountOptions } from '../src/options/view.ts';
import { bundledPlatforms } from '../src/ui/platforms.ts';
import { dom, fakeSend, flush, status } from './ui-helpers.ts';

const platforms = bundledPlatforms();

function setup(
  send: ReturnType<typeof fakeSend>,
  opts: { languages?: string[]; grant?: boolean; confirm?: boolean } = {},
) {
  const { doc, root, window } = dom();
  const log: string[] = [];
  const app = mountOptions({
    doc,
    root,
    send,
    platforms,
    navigatorLanguages: opts.languages ?? ['en-GB'],
    version: '9.9.9',
    requestHostPermission: async () => {
      log.push('request');
      return opts.grant ?? true;
    },
    removeHostPermission: async () => {
      log.push('remove');
      return true;
    },
    confirm: () => {
      log.push('confirm');
      return opts.confirm ?? true;
    },
  });
  return { doc, root, window, app, log };
}

const click = (node: Element | null | undefined) => (node as HTMLElement).click();
const buttonByText = (root: HTMLElement, text: string) =>
  [...root.querySelectorAll('button')].find((b) => b.textContent === text) as HTMLButtonElement | undefined;

describe('onboarding', () => {
  test('full flow: welcome → platforms → settings → access → done', async () => {
    const send = fakeSend({}, { getStatus: () => status({ hostPermission: false }) });
    const { root, window, app, log } = setup(send, { languages: ['de-DE'] });
    await app;
    assert.equal(root.querySelector('.step-title')?.textContent, 'Willkommen bei Benefits Scanner');
    click(buttonByText(root, "Los geht's"));

    // Platforms: all five cards, energy platforms flagged "no offers yet".
    const cards = [...root.querySelectorAll('.platform-card')];
    assert.equal(cards.length, 5);
    assert.equal(root.querySelectorAll('.platform-card .badge').length, 3);
    assert.match(cards[0]?.textContent ?? '', /Mitarbeitervorteile/);
    const next = buttonByText(root, 'Weiter');
    assert.equal(next?.disabled, true);
    const bw = root.querySelector('input[value="benefitsatwork"]') as HTMLInputElement;
    bw.checked = true;
    bw.dispatchEvent(new window.Event('change'));
    await flush();
    assert.deepEqual(send.settings.enabledPlatforms, ['benefitsatwork']);
    assert.equal(buttonByText(root, 'Weiter')?.disabled, false);
    click(buttonByText(root, 'Weiter'));

    // Settings: subdomain validated against descriptor pattern.
    const input = root.querySelector('input[name="tenant"]') as HTMLInputElement;
    assert.equal(root.querySelector('.field-label')?.textContent, 'Firmen-Subdomain');
    assert.equal(root.querySelector('.field-suffix')?.textContent, '.benefitsatwork.be');
    input.value = 'Bad Name.';
    input.dispatchEvent(new window.Event('input'));
    input.dispatchEvent(new window.Event('change'));
    await flush();
    assert.equal(input.getAttribute('aria-invalid'), 'true');
    assert.match(root.querySelector('.field-error')?.textContent ?? '', /Kleinbuchstaben/);
    assert.deepEqual(send.settings.platformSettings, {});
    input.value = 'acme';
    input.dispatchEvent(new window.Event('input'));
    input.dispatchEvent(new window.Event('change'));
    await flush();
    assert.deepEqual(send.settings.platformSettings, { benefitsatwork: { tenant: 'acme' } });
    click(buttonByText(root, 'Weiter'));

    // Access.
    assert.equal(root.querySelector('.step-title')?.textContent, 'Zugriff auf Websites erlauben');
    click(buttonByText(root, 'Zugriff auf Websites erlauben'));
    await flush();
    assert.deepEqual(log, ['request']);
    assert.equal(root.querySelector('.access-state')?.textContent, 'Zugriff auf Websites ist aktiv.');
    click(buttonByText(root, 'Weiter'));

    assert.equal(root.querySelector('.step-title')?.textContent, 'Alles bereit');
    click(buttonByText(root, 'Fertig'));
    await flush();
    assert.equal(send.settings.onboardingDone, true);
    assert.ok(root.querySelector('.page-title'), 'regular settings view after onboarding');
  });
});

describe('settings view', () => {
  const ready = { onboardingDone: true, enabledPlatforms: ['cera'] };

  test('renders all sections with version and privacy note', async () => {
    const send = fakeSend(ready);
    const { root, doc, app } = setup(send);
    await app;
    assert.equal(doc.title, 'Benefits Scanner settings');
    const titles = [...root.querySelectorAll('.section-title')].map((n) => n.textContent);
    assert.deepEqual(titles, [
      'Platforms',
      'Language',
      'Notifications on websites',
      'Translate offers',
      'Website access',
      'Offer data',
      'Privacy',
      'Start over',
    ]);
    assert.equal(root.querySelector('.page-footer')?.textContent, 'Version 9.9.9');
    assert.match(root.textContent ?? '', /Your browsing data stays on your device/);
    assert.equal((root.querySelector('input[value="every_visit"]') as HTMLInputElement).checked, true);
  });

  test('language switch re-renders immediately', async () => {
    const send = fakeSend(ready);
    const { root, doc, window, app } = setup(send);
    await app;
    const select = root.querySelector('select') as HTMLSelectElement;
    assert.equal(select.options.length, 5);
    select.value = 'nl';
    select.dispatchEvent(new window.Event('change'));
    await flush();
    assert.equal(send.settings.uiLanguage, 'nl');
    assert.equal(doc.documentElement.lang, 'nl');
    assert.equal(root.querySelector('.section-title')?.textContent, 'Platformen');
  });

  test('toast mode, translate toggle and storage change', async () => {
    const send = fakeSend(ready);
    const { root, window, app } = setup(send);
    const options = await app;
    const daily = root.querySelector('input[value="daily"]') as HTMLInputElement;
    daily.checked = true;
    daily.dispatchEvent(new window.Event('change'));
    const translate = root.querySelector('input[name="translateOffers"]') as HTMLInputElement;
    translate.checked = true;
    translate.dispatchEvent(new window.Event('change'));
    await flush();
    assert.equal(send.settings.toastMode, 'daily');
    assert.equal(send.settings.translateOffers, true);
    send.settings.uiLanguage = 'fr';
    options.onSettingsChanged({ ...send.settings });
    await flush();
    assert.equal(root.querySelector('.section-title')?.textContent, 'Plateformes');
  });

  test('reset asks for confirmation', async () => {
    const send = fakeSend({ ...ready, uiLanguage: 'en' });
    const { root, app, log } = setup(send, { confirm: false });
    await app;
    click(buttonByText(root, 'Reset everything'));
    await flush();
    assert.deepEqual(log, ['confirm']);
    assert.equal(
      send.calls.some((c) => c.type === 'resetAll'),
      false,
    );
  });

  test('reset after confirmation returns to onboarding', async () => {
    const send = fakeSend(ready);
    const { root, app } = setup(send, { confirm: true });
    await app;
    click(buttonByText(root, 'Reset everything'));
    await flush();
    assert.ok(send.calls.some((c) => c.type === 'resetAll'));
    assert.equal(root.querySelector('.step-title')?.textContent, 'Welcome to Benefits Scanner');
  });

  test('platform description strings come from descriptors and are text', async () => {
    const send = fakeSend(ready);
    const { root, app } = setup(send, { languages: ['fr-BE'] });
    await app;
    assert.match(
      root.querySelector('.platform-card')?.textContent ?? '',
      /portail Benefits@Work de votre employeur/,
    );
    assert.equal(root.querySelectorAll('script, img, a[href]').length, 0);
  });
});
