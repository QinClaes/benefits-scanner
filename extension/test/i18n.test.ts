import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { UI_LANGUAGES } from '@benefits-scanner/schema';
import {
  CATALOGUES,
  flattenCatalogue,
  formatDate,
  formatNumber,
  getMessages,
  getToastMessages,
  resolveLanguage,
  t,
  tp,
} from '../src/i18n/index.ts';

const PLACEHOLDER = /\{([a-zA-Z][a-zA-Z0-9_]*)\}/g;
const placeholders = (text: string) => [...text.matchAll(PLACEHOLDER)].map((m) => m[1]).sort();
const flat = Object.fromEntries(
  UI_LANGUAGES.map((lang) => [lang, flattenCatalogue(CATALOGUES[lang])]),
) as Record<string, Record<string, string>>;

describe('catalogues', () => {
  const reference = flat.en as Record<string, string>;
  const pluralBases = (lang: string) =>
    Object.entries(CATALOGUES[lang as 'en'])
      .filter(([k, v]) => !k.startsWith('$') && typeof v === 'object')
      .map(([k]) => k)
      .sort();

  test('every language has exactly the same keys (plural bases compared per base)', () => {
    const scalar = (lang: string) =>
      Object.entries(CATALOGUES[lang as 'en'])
        .filter(([k, v]) => !k.startsWith('$') && typeof v === 'string')
        .map(([k]) => k)
        .sort();
    for (const lang of UI_LANGUAGES) {
      assert.deepEqual(scalar(lang), scalar('en'), `${lang} string keys`);
      assert.deepEqual(pluralBases(lang), pluralBases('en'), `${lang} plural keys`);
    }
  });

  test('plural entries have an "other" form and only valid CLDR categories for that language', () => {
    for (const lang of UI_LANGUAGES) {
      const categories = new Intl.PluralRules(lang).resolvedOptions().pluralCategories;
      for (const base of pluralBases(lang)) {
        const forms = Object.keys(CATALOGUES[lang][base] as Record<string, string>);
        assert.ok(forms.includes('other'), `${lang} ${base} needs other`);
        for (const form of forms)
          assert.ok(categories.includes(form as Intl.LDMLPluralRule), `${lang} ${base}.${form}`);
        for (const category of ['one', 'other'] as const) {
          if (categories.includes(category))
            assert.ok(forms.includes(category), `${lang} ${base} misses ${category}`);
        }
      }
    }
  });

  test('identical placeholder sets per key', () => {
    for (const lang of UI_LANGUAGES) {
      for (const [key, value] of Object.entries(flat[lang] as Record<string, string>)) {
        const base = key.replace(/\.(zero|one|two|few|many|other)$/, '.other');
        const ref = reference[key] ?? reference[base];
        assert.ok(ref !== undefined, `${lang}: unknown key ${key}`);
        assert.deepEqual(placeholders(value), placeholders(ref), `${lang} ${key}`);
      }
    }
  });

  test('no empty strings, no HTML, no stray whitespace', () => {
    for (const lang of UI_LANGUAGES) {
      for (const [key, value] of Object.entries(flat[lang] as Record<string, string>)) {
        assert.ok(value.trim().length > 0, `${lang} ${key} empty`);
        assert.equal(value, value.trim(), `${lang} ${key} whitespace`);
        assert.doesNotMatch(value, /<\/?[a-z][^>]*>|&[a-z]+;|&#\d+;/i, `${lang} ${key} contains HTML`);
      }
    }
  });

  test('catalogues are marked hand-written', () => {
    for (const lang of UI_LANGUAGES) {
      assert.deepEqual(CATALOGUES[lang].$meta, { language: lang, machineTranslated: false });
    }
  });

  test('availability wording is honest: only "orderable" may claim availability', () => {
    const claims: Record<string, RegExp> = {
      en: /\bavailable|order now|in stock/i,
      nl: /beschikbaar|te bestellen|op voorraad/i,
      fr: /disponible|en stock/i,
      de: /verfügbar|bestellbar|auf lager/i,
    };
    for (const lang of UI_LANGUAGES) {
      const m = flat[lang] as Record<string, string>;
      assert.match(m['availability.orderable'] as string, claims[lang] as RegExp, `${lang} orderable`);
      for (const state of ['sold_out', 'closed', 'not_yet_open']) {
        assert.doesNotMatch(m[`availability.${state}`] as string, claims[lang] as RegExp, `${lang} ${state}`);
      }
      assert.equal(m['availability.listed'], undefined, 'listed has no wording at all');
      assert.ok(m['availability.unconfirmed'], `${lang} unconfirmed`);
    }
    assert.equal(flat.nl?.['availability.unconfirmed'], 'Beschikbaarheid niet bevestigd');
  });

  test('address forms: fr uses vous, de uses Sie, nl uses je', () => {
    const all = (lang: string) => Object.values(flat[lang] as Record<string, string>).join('\n');
    const word = (alternatives: string, flags = 'u') =>
      new RegExp(`(?<!\\p{L})(?:${alternatives})(?!\\p{L})`, flags);
    assert.doesNotMatch(all('fr'), word('tu|ton|ta|tes|toi', 'iu'));
    assert.match(all('fr'), word('vous|votre|vos'));
    assert.doesNotMatch(all('de'), word('du|dein|deine|dich|dir'));
    assert.match(all('de'), word('Sie|Ihr|Ihre'));
    assert.doesNotMatch(all('nl'), word('u|uw'));
    assert.match(all('nl'), word('je'));
  });
});

describe('resolveLanguage', () => {
  test('explicit setting wins', () => {
    assert.equal(resolveLanguage('de', ['nl-BE']), 'de');
  });
  test('auto uses first supported primary subtag', () => {
    assert.equal(resolveLanguage('auto', ['es-ES', 'fr-BE', 'nl']), 'fr');
    assert.equal(resolveLanguage('auto', ['NL_be']), 'nl');
    assert.equal(resolveLanguage('auto', ['de-AT']), 'de');
  });
  test('falls back to English', () => {
    assert.equal(resolveLanguage('auto', ['es', 'pt-BR']), 'en');
    assert.equal(resolveLanguage('auto', []), 'en');
  });
});

describe('runtime helpers', () => {
  test('t fills placeholders and leaves unknown ones', () => {
    const m = getMessages('en');
    assert.equal(t(m, 'toast.title', { hostname: 'example.be' }), 'You have benefits on example.be');
    assert.equal(t(m, 'no.such.key'), 'no.such.key');
    assert.equal(t({ a: 'x {y} {z}' }, 'a', { y: 1 }), 'x 1 {z}');
  });

  test('placeholder values are inserted literally', () => {
    assert.equal(t({ a: '{v}' }, 'a', { v: '$& <b>' }), '$& <b>');
  });

  test('tp picks plural forms per language', () => {
    assert.equal(tp(getMessages('en'), 'en', 'count.offers', 1), '1 offer');
    assert.equal(tp(getMessages('en'), 'en', 'count.offers', 3), '3 offers');
    assert.equal(tp(getMessages('fr'), 'fr', 'count.more', 1), '+1 autre');
    assert.equal(tp(getMessages('fr'), 'fr', 'count.more', 0), '+0 autre');
    assert.equal(tp(getMessages('fr'), 'fr', 'count.more', 2), '+2 autres');
    assert.equal(tp(getMessages('de'), 'de', 'count.more', 1), '+1 weiterer');
    assert.equal(tp(getMessages('nl'), 'nl', 'count.offers', 1200), '1.200 voordelen');
  });

  test('number and date formatting use the UI language and Europe/Brussels', () => {
    assert.equal(formatNumber('fr', 1200).replace(/\s/g, ' '), '1 200');
    assert.equal(formatDate('nl', '2026-12-31'), '31 dec 2026');
    // 23:30 UTC on 31 Dec is already 1 Jan in Brussels.
    assert.match(formatDate('en', '2026-12-31T23:30:00Z'), /1 Jan 2027/);
    assert.equal(formatDate('en', 'garbage'), 'garbage');
  });

  test('toast subset contains what the toast renders', () => {
    const m = getToastMessages('de');
    for (const key of [
      'toast.title',
      'toast.closeLabel',
      'offer.open',
      'availability.unconfirmed',
      'toast.moreInExtension.other',
    ]) {
      assert.ok(m[key], key);
    }
    assert.equal(m['settings.reset.confirm'], undefined);
  });
});
