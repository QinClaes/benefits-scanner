import assert from 'node:assert/strict';
import test from 'node:test';
import { extractDomains, mentionedHosts, registrableDomain } from '../ingest/domains.ts';
import {
  benefitFor,
  merchantNameFor,
  normalizeItem,
  orderingWindow,
  restrictionsOf,
  shortDescription,
  statedEndDate,
  typeFor,
} from '../ingest/normalize.ts';
import { parseOverview } from '../ingest/parse.ts';
import { portableContent } from '../ingest/portable.ts';
import { robotsAllows } from '../ingest/robots.ts';
import { findObject, flightRows, flightStream, resolveFlight } from '../ingest/rsc.ts';
import { CHECKED, fixture, TODAY } from './helpers.ts';

const IMAGE_BASE = 'https://cdn.sanity.io/images/0i0vhpm0/~production/';
const ctx = { checkedAt: CHECKED, today: TODAY, imageBase: IMAGE_BASE };

const block = (text: string, extra: Record<string, unknown> = {}) => ({
  _type: 'block',
  children: [{ _type: 'span', marks: [], text }],
  markDefs: [],
  style: 'normal',
  ...extra,
});

function item(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    _type: 'extrasItem',
    _id: 'doc-1',
    _rev: 'rev-1',
    _updatedAt: '2026-12-01T10:00:00Z',
    slug: 'winkel',
    title: 'Je Luminus Extras: 10% korting bij Winkel',
    shortTitle: '10% korting bij Winkel',
    startDate: '2026-01-01',
    endDate: '2027-01-01',
    categories: [{ _type: 'extrasCategory', title: 'Lifestyle / Fashion / Beauty / Deco' }],
    companyLogo: {
      alt: 'Logo Winkel',
      asset: { _ref: 'image-0123456789abcdef0123456789abcdef01234567-200x125-png' },
    },
    shortDescription: [block('Permanent voordeel'), block('Online')],
    content: [block('Als Luminus-klant krijg je 10% korting.')],
    hiddenTreasures: [{ _type: 'link', externalLink: 'https://extras.luminus.be/nl/x/1/winkel/2/' }],
    ...overrides,
  };
}

const deal = (raw: unknown) => {
  const outcome = normalizeItem(raw, ctx);
  assert.equal(outcome.kind, 'deal');
  return (outcome as Extract<typeof outcome, { kind: 'deal' }>).deal;
};

// ---------------------------------------------------------------------------------------------
// Flight data

test('rsc: chunks are joined, T rows are byte-exact and $ escapes resolve', () => {
  const text = 'é€ – twee';
  const bytes = Buffer.byteLength(text).toString(16);
  const stream = `0:{"a":1}\n5:T${bytes},${text}6:["$5","$$x","$undefined","$L3"]\n`;
  const html = [stream.slice(0, 7), stream.slice(7)]
    .map((part) => `<script>self.__next_f.push(${JSON.stringify([1, part])})</script>`)
    .join('');
  const joined = flightStream(`<script>self.__next_f.push([0])</script>${html}`);
  assert.equal(joined, stream);
  const rows = flightRows(joined as string);
  assert.deepEqual(
    rows.map((row) => [row.id, row.text]),
    [
      ['0', false],
      ['5', true],
      ['6', false],
    ],
  );
  assert.equal(rows[1]?.payload, text);
  const texts = new Map([['5', text]]);
  assert.deepEqual(resolveFlight(JSON.parse(rows[2]?.payload as string), texts), [
    text,
    '$x',
    undefined,
    '$L3',
  ]);
  assert.deepEqual(resolveFlight({ a: '$undefined', b: 1 }, texts), { b: 1 });
  assert.equal(flightStream('<html>no flight data</html>'), null);
  assert.deepEqual(
    findObject([{ x: [{ _type: 'hit', n: 1 }] }], (v) => v._type === 'hit'),
    { _type: 'hit', n: 1 },
  );
});

test('parseOverview: real (redacted) page yields the Sanity items, counter and card links', () => {
  const overview = parseOverview(fixture('overview.html'));
  assert.equal(overview.pageId, 'extrasOverview-nl-res');
  assert.equal(overview.items.length, 10);
  assert.equal(overview.listedCount, 10);
  assert.deepEqual(overview.cardSlugs, [
    'samsung',
    'AEG',
    'luminus-zonnepanelen',
    'bolcom',
    'hm',
    'gamma',
    'brita',
    'pizza_hut',
  ]);
  assert.equal(overview.imageBase, IMAGE_BASE);
  assert.throws(() => parseOverview('<html></html>'), {
    name: 'OverviewError',
    reason: 'no_flight_data',
  } as never);
  const other = `<script>self.__next_f.push(${JSON.stringify([1, '0:{"_type":"page"}\n'])})</script>`;
  assert.throws(() => parseOverview(other), { reason: 'no_overview_page' } as never);
});

// ---------------------------------------------------------------------------------------------
// Portable text

test('portable text: lines, bullets, buttons, inline links; embedded internal pages ignored', () => {
  const content = portableContent([
    { _type: 'block', children: [{ text: 'Eerste\u00a0 regel\nTweede' }], markDefs: [] },
    {
      _type: 'block',
      listItem: 'bullet',
      children: [{ text: 'Bekijk ' }, { text: 'de site', marks: ['m1'] }],
      markDefs: [
        { _key: 'm1', _type: 'link', externalLink: 'http://www.technopolis.be/' },
        { _key: 'm2', _type: 'internalLink', internalLink: { externalLink: 'https://insaver.be/' } },
      ],
    },
    { _type: 'link', externalLink: 'https://www.raqueta.be/' },
    { _type: 'link', externalLink: null, fileLink: { asset: { _ref: 'file-abc-pdf' } } },
    { _type: 'image' },
    'junk',
  ]);
  assert.equal(content.text, 'Eerste regel\nTweede\n• Bekijk de site');
  assert.deepEqual(content.links, [
    { url: 'http://www.technopolis.be/', kind: 'inline' },
    { url: 'https://www.raqueta.be/', kind: 'button' },
  ]);
  assert.equal(content.fileButton, true);
  assert.deepEqual(portableContent(null), { text: '', links: [], fileButton: false });
});

// ---------------------------------------------------------------------------------------------
// Normalisation helpers

test('merchant names: "bij/van X", logo alt, slug as written in the text', () => {
  assert.equal(merchantNameFor('AEG', 'Tot 30% korting bij AEG + gratis levering', 'Logo AEG', ''), 'AEG');
  assert.equal(merchantNameFor('fleurop', '15% op het hele online gamma van Fleurop', '', ''), 'Fleurop');
  assert.equal(
    merchantNameFor('samsung', 'Tot 30% op een selectie Samsung-producten', 'Logo Samsung', ''),
    'Samsung',
  );
  // "Logo Luminus" on a partner deal is a CMS placeholder, not the merchant.
  assert.equal(
    merchantNameFor(
      'moviedeals',
      'Jouw voordelig ticket voor een filmavond!',
      'Logo Luminus',
      'Via MovieDeals koop je…',
    ),
    'MovieDeals',
  );
  assert.equal(
    merchantNameFor('luminus-zonnepanelen', '€ 250 korting op zonnepanelen', 'Logo Luminus', ''),
    'Luminus',
  );
  assert.equal(merchantNameFor('pazzox', 'Korting op je bestelling', '7% korting bij Pazzox', ''), 'Pazzox');
  assert.equal(merchantNameFor('dockxrental', 'Korting op je huur', '', ''), 'Dockxrental');
  assert.equal(merchantNameFor('x', '10% korting bij je volgende aankoop', '', ''), 'X');
});

test('benefit, type, channels, duration', () => {
  assert.equal(benefitFor('Tot 30% korting bij AEG + gratis levering'), 'Tot 30% korting');
  assert.equal(benefitFor('€ 250 korting op zonnepanelen'), '€ 250 korting');
  assert.equal(benefitFor('15% op het hele online gamma van Fleurop'), '15%');
  assert.equal(benefitFor('Smakelijke kortingen bij Pizza Hut'), null);
  assert.equal(typeFor('2% korting op je voucher van Carrefour'), 'voucher');
  assert.equal(typeFor('5% korting op je cadeaubon bij H&M'), 'voucher');
  assert.equal(typeFor('12% korting op toegangstickets bij Nausicaá'), 'ticket');
  assert.equal(typeFor('15% korting op alles bij GAMMA'), 'discount');
  assert.deepEqual(shortDescription([block('Tijdelijk voordeel'), block('In de winkel & online')]), {
    channels: ['online', 'in_store'],
    duration: 'Tijdelijk voordeel',
  });
  assert.deepEqual(shortDescription([block('In de winkel')]), { channels: ['in_store'], duration: null });
  assert.deepEqual(shortDescription(undefined), { channels: ['unknown'], duration: null });
});

test('dates: Sanity endDate is exclusive; the deal text can state an earlier last day', () => {
  assert.deepEqual(orderingWindow('2026-01-01', '2027-01-01'), {
    startDate: '2026-01-01',
    endDate: '2026-12-31',
  });
  assert.deepEqual(orderingWindow('2026-01-01', '2027-03-01'), {
    startDate: '2026-01-01',
    endDate: '2027-02-28',
  });
  assert.deepEqual(orderingWindow(null, 'gisteren'), { startDate: null, endDate: null });
  assert.equal(statedEndDate('• Aanbod geldig t.e.m. 31/12/2026. Niet cumuleerbaar.'), '2026-12-31');
  assert.equal(statedEndDate('Aanbieding geldig tot 31/12/26'), '2026-12-31');
  assert.equal(statedEndDate('Het aanbod is geldig tot 7/01/2027.'), '2027-01-07');
  assert.equal(statedEndDate('De actie is geldig van 1 januari tot en met 31 december 2026.'), '2026-12-31');
  assert.equal(statedEndDate('Open tot 22/12/2026 voor iedereen.'), null);
  assert.equal(statedEndDate('Geldig tot 31/02/2026.'), null);
});

test('restrictions: condition bullets only', () => {
  assert.deepEqual(
    restrictionsOf(
      'Intro\n• De kortingsbon is niet cumuleerbaar.\n• Leuk voor het hele gezin\n• Max. 1 bon per klant.',
    ),
    ['De kortingsbon is niet cumuleerbaar.', 'Max. 1 bon per klant.'],
  );
});

test('domains: merchant hosts kept, Luminus hosts and intermediaries never count', () => {
  assert.equal(registrableDomain('www2.hm.com'), 'hm.com');
  assert.equal(registrableDomain('shop.example.co.uk'), 'example.co.uk');
  const samsung = extractDomains(
    [{ url: 'https://shop.samsung.com/be/multistore/bp/partnerportal2_be/?utm=x', kind: 'button' }],
    'Samsung',
  );
  assert.deepEqual(samsung.domains, [
    {
      hostname: 'shop.samsung.com',
      includeSubdomains: false,
      relationship: 'merchant',
      evidenceUrl: 'https://shop.samsung.com/be/multistore/bp/partnerportal2_be/',
    },
    {
      hostname: 'samsung.com',
      includeSubdomains: false,
      relationship: 'merchant',
      evidenceUrl: 'https://shop.samsung.com/be/multistore/bp/partnerportal2_be/',
    },
  ]);
  // Webshop button (Luminus) → the inline merchant link in the text is used.
  const hm = extractDomains(
    [
      { url: 'https://extras.luminus.be/shoppen/191/hm/1/', kind: 'button' },
      { url: 'https://www2.hm.com/nl_nl/customer-service/gift-card.html', kind: 'inline' },
    ],
    'H&M',
  );
  assert.deepEqual(
    hm.domains.map((d) => [d.hostname, d.includeSubdomains]),
    [
      ['www2.hm.com', false],
      ['hm.com', false],
    ],
  );
  // Only Luminus links: nothing.
  assert.deepEqual(
    extractDomains([{ url: 'https://cloud.luminus.be/solarpanelsimulation', kind: 'button' }], 'Luminus')
      .domains,
    [],
  );
  // An intermediary is an AI hint unless it is the merchant itself.
  const ticket = extractDomains(
    [{ url: 'https://www.ticketmaster.be/event/1', kind: 'button' }],
    'Autosalon',
  );
  assert.deepEqual(ticket, { domains: [], aiHints: ['ticketmaster.be'] });
  const bol = extractDomains([], 'Bol', mentionedHosts('Voorwaarden: https://www.bol.com/be/nl/tc/'));
  assert.deepEqual(bol.domains, [
    { hostname: 'bol.com', includeSubdomains: false, relationship: 'direct_platform_benefit' },
  ]);
  // Text mentions only count when they name the merchant.
  const fleurop = extractDomains(
    [{ url: 'https://www.fleurop.be/', kind: 'button' }],
    'Fleurop',
    mentionedHosts('Ook geldig op interflora.be en fleurop.be.'),
  );
  assert.deepEqual(
    fleurop.domains.map((d) => d.hostname),
    ['fleurop.be'],
  );
  assert.deepEqual(fleurop.aiHints, ['interflora.be']);
  assert.deepEqual(mentionedHosts('Kijk op brita.be of BRITA.BE en www.luminus.be'), [
    'brita.be',
    'luminus.be',
  ]);
});

test('robots: longest match wins, Allow wins ties, agent groups', () => {
  const robots = fixture('robots.txt');
  assert.equal(robotsAllows(robots, 'BenefitsScanner', '/nl/prive/extras/'), true);
  assert.equal(robotsAllows(robots, 'BenefitsScanner', '/nl/klantenzone/'), false);
  assert.equal(robotsAllows(robots, 'BenefitsScanner', '/api-next/anything'), false);
  const custom =
    'User-agent: *\nDisallow: /\nAllow: /open/\n\nUser-agent: benefitsscanner\nDisallow: /nl/\nAllow: /nl/prive/extras/$';
  assert.equal(robotsAllows(custom, 'BenefitsScanner', '/nl/prive/extras/'), true);
  assert.equal(robotsAllows(custom, 'BenefitsScanner', '/nl/prive/extras/x/'), false);
  assert.equal(robotsAllows(custom, 'OtherBot', '/open/x'), true);
  assert.equal(robotsAllows(custom, 'OtherBot', '/nl/'), false);
  assert.equal(robotsAllows('', 'BenefitsScanner', '/x'), true);
});

// ---------------------------------------------------------------------------------------------
// normalizeItem

test('normalizeItem: a full deal', () => {
  const d = deal(item());
  assert.equal(d.localId, 'winkel');
  assert.equal(d.data.merchant.name, 'Winkel');
  assert.equal(d.data.merchant.logoUrl, `${IMAGE_BASE}0123456789abcdef0123456789abcdef01234567-200x125.png`);
  assert.equal(d.data.title, '10% korting bij Winkel');
  assert.equal(d.data.benefit, '10% korting');
  assert.deepEqual(d.data.link, { kind: 'absolute', url: 'https://www.luminus.be/nl/prive/extras/winkel/' });
  assert.deepEqual(d.data.ordering, {
    startDate: '2026-01-01',
    endDate: '2026-12-31',
    timeZone: 'Europe/Brussels',
  });
  assert.deepEqual(d.data.redemption?.channels, ['online']);
  assert.deepEqual(d.data.redemption?.steps, [
    'Log in op My Luminus en open deze deal op de Luminus-website.',
    'Na het inloggen ga je via de dealpagina naar de Luminus Extras-webshop.',
  ]);
  assert.equal(d.data.availability?.verification, 'unconfirmed');
  assert.deepEqual(d.data.practical, [{ kind: 'dates', text: 'Permanent voordeel', variant: 'summary' }]);
  assert.deepEqual(d.scrapedDomains, []);
  assert.equal(d.quarantined, undefined);
});

test('normalizeItem: missing website, title fallback, no logo base', () => {
  const d = normalizeItem(
    item({
      shortTitle: null,
      hiddenTreasures: [],
      companyLogo: null,
      title: 'Je Luminus Extras korting: 30% korting bij tado°',
    }),
    { ...ctx, imageBase: null },
  );
  assert.equal(d.kind, 'deal');
  if (d.kind !== 'deal') return;
  assert.equal(d.deal.data.title, '30% korting bij tado°');
  assert.equal(d.deal.data.merchant.name, 'tado°');
  assert.equal(d.deal.data.merchant.logoUrl, null);
  assert.deepEqual(d.deal.scrapedDomains, []);
  assert.deepEqual(d.deal.data.redemption?.steps, [
    'Log in op My Luminus en open deze deal op de Luminus-website.',
  ]);
});

test('normalizeItem: expired, malformed, quarantined', () => {
  assert.deepEqual(normalizeItem(item({ endDate: '2026-12-30' }), ctx), { kind: 'expired', slug: 'winkel' });
  assert.equal(normalizeItem(item({ endDate: '2026-12-31' }), ctx).kind, 'deal');
  assert.deepEqual(normalizeItem(null, ctx), { kind: 'malformed', reason: 'not an extrasItem' });
  assert.deepEqual(normalizeItem(item({ _type: 'page' }), ctx), {
    kind: 'malformed',
    reason: 'not an extrasItem',
  });
  assert.deepEqual(normalizeItem(item({ slug: '../x' }), ctx), {
    kind: 'malformed',
    reason: 'missing or invalid slug',
  });
  assert.match(deal(item({ shortTitle: '', title: '' })).quarantined ?? '', /zonder titel/);
  assert.match(deal(item({ endDate: '31/12/2026' })).quarantined ?? '', /einddatum/);
  assert.match(deal(item({ startDate: '2027-06-01' })).quarantined ?? '', /Begindatum/);
});

test('normalizeItem: earlier end date in the deal text wins unless it already passed', () => {
  const text = (s: string) => [block(`• Geldig tot ${s}.`, { listItem: 'bullet' })];
  assert.equal(
    deal(item({ endDate: '2028-01-01', content: text('31/12/2026') })).data.ordering?.endDate,
    '2026-12-31',
  );
  assert.equal(
    deal(item({ endDate: '2028-01-01', content: text('31/12/2025') })).data.ordering?.endDate,
    '2027-12-31',
  );
  assert.equal(
    deal(item({ endDate: '2027-01-01', content: text('31/12/2027') })).data.ordering?.endDate,
    '2026-12-31',
  );
});

test('normalizeItem: codes from the login-gated part are never published', () => {
  const d = deal(
    item({
      hiddenTreasures: [
        block('Geef de kortingscode SECRET42 in bij het afrekenen.'),
        { _type: 'link', externalLink: 'https://www.winkel.be/nl/' },
        { _type: 'link', fileLink: { asset: { _ref: 'file-abc-pdf' } } },
      ],
    }),
  );
  assert.doesNotMatch(JSON.stringify(d), /SECRET42/);
  assert.deepEqual(d.data.redemption?.steps, [
    'Log in op My Luminus en open deze deal op de Luminus-website.',
    'Na het inloggen staat de kortingscode op de dealpagina.',
    'Na het inloggen download je de voucher op de dealpagina.',
    'Na het inloggen ga je via de dealpagina naar de website van Winkel.',
  ]);
  assert.deepEqual(
    d.scrapedDomains.map((x) => x.hostname),
    ['winkel.be'],
  );
});
