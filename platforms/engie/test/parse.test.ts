import assert from 'node:assert/strict';
import test from 'node:test';
import { AdapterError } from '@benefits-scanner/backend/contract';
import { fragment, plainText } from '../ingest/html.ts';
import { extractContent, parseOverview } from '../ingest/parse.ts';
import { fixture } from './helpers.ts';

const page = (content: string) =>
  `<script>\nif (jsAppConfig['b2c-benefit-platform-app']) {\njsAppConfig['b2c-benefit-platform-app'].content = ${content};\n}\n</script>`;
const categories =
  '"categories" : { "Kids-and-toys" : { "name" : "Kids-and-toys", "label" : "Kinderen", "url" : "kinderen" } }';

test('parse: embedded content of the overview page (categories, deals, malformed entries)', () => {
  const overview = parseOverview(fixture('overview.html'));
  assert.equal(overview.entries, 23);
  assert.equal(overview.deals.length, 21);
  assert.equal(overview.categories.length, 16);
  assert.deepEqual(overview.malformed, [
    { slug: 'synthetic-broken', reason: 'descriptions is geen lijst' },
    { slug: null, reason: 'ongeldige of ontbrekende url (alias)' },
  ]);
  const lenovo = overview.deals.find((d) => d.slug === 'lenovo');
  assert.ok(lenovo);
  assert.equal(lenovo.name, 'Lenovo');
  assert.deepEqual(lenovo.category, {
    key: 'Electronics-and-computers',
    label: 'Elektro / multimedia',
    url: 'elektro-multimedia',
  });
  assert.equal(lenovo.promotionType, 'percent');
  assert.equal(lenovo.promotionValue, '10');
  assert.equal(lenovo.linkType, 'ekivita');
  assert.equal(lenovo.startDate, 1664488800000);
  assert.equal(lenovo.endDate, 1830207600000);
  assert.equal(lenovo.descriptions.length, 3);
  const foodbag = overview.deals.find((d) => d.slug === 'foodbag');
  assert.deepEqual(foodbag?.promotionLabel, ['Of', '5% | 20€']);
  // Mixed-case aliases are kept as published (the deep link needs them).
  assert.ok(overview.deals.some((d) => d.slug === 'Synthetic-Future'));
});

test('parse: a missing, unterminated or empty payload is a loud AdapterError', () => {
  const code = (fn: () => unknown) => {
    try {
      fn();
    } catch (error) {
      assert.ok(error instanceof AdapterError);
      return error.reason;
    }
    assert.fail('expected an AdapterError');
  };
  assert.equal(
    code(() => parseOverview('<html><body>Onderhoud</body></html>')),
    'content_missing',
  );
  assert.equal(
    code(() => parseOverview(page('{ "benefits" : { "a" : [ { "name" : "x" '))),
    'content_unparseable',
  );
  assert.equal(
    code(() => parseOverview(page('{ benefits: {} }'))),
    'content_unparseable',
  );
  assert.equal(
    code(() => parseOverview(page(`{ "benefits" : {}, ${categories} }`))),
    'no_deals',
  );
  assert.equal(
    code(() => parseOverview(page(`{ ${categories} }`))),
    'content_unparseable',
  );
});

test('parse: braces and quotes inside strings do not end the object', () => {
  const content = extractContent(page('{ "benefits" : { "x" : [ { "name" : "a } \\" {" } ] }, "n" : 1 }'));
  assert.equal(content.n, 1);
});

test('parse: duplicate aliases (case-insensitive) and unknown categories are not published twice', () => {
  const deal = (url: string) => `{ "name" : "Deal ${url}", "url" : "${url}", "endDate" : 1830207600000 }`;
  const overview = parseOverview(
    page(
      `{ "benefits" : { "Kids-and-toys" : [ ${deal('abc')}, ${deal('ABC')} ], "Gone" : [ ${deal('x')} ] }, ${categories} }`,
    ),
  );
  assert.deepEqual(
    overview.deals.map((d) => d.slug),
    ['abc'],
  );
  assert.deepEqual(overview.duplicates, ['ABC']);
  assert.deepEqual(overview.malformed, [{ slug: null, reason: 'onbekende categorie Gone' }]);
});

test('html: CMS fragments become decoded blocks; links are collected', () => {
  const parsed = fragment(
    '<p><strong>Gebruiksvoorwaarden:</strong></p>\n<ul>\n\t<li>Enkel online&nbsp;geldig.</li>\n\t<li>Zie <a href="https://www.x.be/a?b=1&amp;c=2">partner</a>.</li>\n</ul><script>alert(1)</script>',
  );
  assert.deepEqual(parsed.blocks, [
    { kind: 'text', text: 'Gebruiksvoorwaarden:' },
    { kind: 'li', text: 'Enkel online geldig.' },
    { kind: 'li', text: 'Zie partner.' },
  ]);
  assert.deepEqual(parsed.links, ['https://www.x.be/a?b=1&c=2']);
  assert.equal(plainText('Belgi&euml; &amp; co<br />\n<br />\nTweede'), 'België & co\n\nTweede');
});
