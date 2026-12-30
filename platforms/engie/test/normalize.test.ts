import assert from 'node:assert/strict';
import test from 'node:test';
import { buildOffers, localIdOf } from '../ingest/index.ts';
import {
  benefitOf,
  channelsOf,
  conditionsOf,
  endDay,
  merchantName,
  normalizeDeal,
  titleOf,
  visibility,
} from '../ingest/normalize.ts';
import { type Deal, parseOverview } from '../ingest/parse.ts';
import { assertValidOffers, byId, fixture, hosts, NOW } from './helpers.ts';

const overview = () => parseOverview(fixture('overview.html'));
const dealOf = (slug: string): Deal => {
  const deal = overview().deals.find((d) => d.slug === slug);
  assert.ok(deal, slug);
  return deal;
};

test('normalize: a deal becomes a Dutch offer with an absolute Engie deep link', () => {
  const lenovo = normalizeDeal(dealOf('lenovo'));
  assert.equal(lenovo.data.merchant.name, 'Lenovo');
  assert.equal(lenovo.data.title, 'Lenovo: 10% korting op het hele gamma Lenovo');
  assert.equal(lenovo.data.benefit, '10% korting');
  assert.match(lenovo.data.summary ?? '', /^Op zoek naar een nieuwe computer\?/);
  assert.equal(lenovo.data.type, 'discount');
  assert.deepEqual(lenovo.data.categories, ['Elektro / multimedia']);
  assert.deepEqual(lenovo.data.link, {
    kind: 'absolute',
    url: 'https://www.engie.be/nl/voordelen/detail/elektro-multimedia/lenovo',
  });
  assert.deepEqual(lenovo.data.redemption?.restrictions, [
    'Aanbieding enkel online geldig.',
    'Aanbieding niet cumuleerbaar met andere promoties.',
    'Alle voorwaarden vind je terug op de partner-website.',
  ]);
  assert.equal(lenovo.data.redemption?.steps[0], "Klik op de knop 'Naar mijn voordeel'");
  assert.deepEqual(lenovo.data.redemption?.channels, ['online']);
  // Brussels midnights → calendar days; the end day is included.
  assert.deepEqual(lenovo.data.ordering, {
    startDate: '2022-09-30',
    endDate: '2027-12-31',
    timeZone: 'Europe/Brussels',
  });
  assert.match(lenovo.data.eligibility?.[0] ?? '', /ENGIE-klanten/);
  assert.equal(lenovo.data.merchant.logoUrl, null);
});

test('normalize: benefit text follows the deal card (percent, amount, free text)', () => {
  const deal = (promotionType: string, promotionValue: string | null, promotionLabel: string[] = []) => ({
    promotionType,
    promotionValue,
    promotionLabel,
  });
  assert.equal(benefitOf(deal('percent', '2,5')), '2,5% korting');
  assert.equal(benefitOf(deal('amount', '-100')), '€100 korting');
  assert.equal(benefitOf(deal('freetext', null, ['Tot', '-30%'])), 'Tot -30%');
  assert.equal(benefitOf(deal('freetext', null, ['Gratis'])), 'Gratis');
  assert.equal(benefitOf(deal('percent', null)), null);
  assert.equal(benefitOf(deal('amount', 'veel')), null);
  assert.equal(
    titleOf({ title: 'Je laadpas', titleDetail: '' }, "D'Ieteren", 'Gratis'),
    "D'Ieteren: Gratis – Je laadpas",
  );
  assert.equal(
    titleOf({ title: 'Korting', titleDetail: '' }, 'Adidas', 'Tot 15%'),
    'Adidas: Tot 15% korting',
  );
  assert.equal(titleOf({ title: '', titleDetail: 'X - y' }, 'X', null), 'X: X - y');
});

test('normalize: merchant names come from titleDetail when it agrees with the deal name', () => {
  assert.equal(
    merchantName({ name: 'Dreamland', titleDetail: 'DreamLand - het kinderparadijs!' }),
    'DreamLand',
  );
  assert.equal(merchantName({ name: 'Rituals-vouchers Flash', titleDetail: 'Verwen jezelf' }), 'Rituals');
  assert.equal(
    merchantName({ name: 'HelloFresh new', titleDetail: "Kerst op z'n allerlekkerst" }),
    'HelloFresh',
  );
  assert.equal(
    merchantName({ name: 'Nausicaa', titleDetail: 'Nausicaá, een onvergetelijke dag' }),
    'Nausicaá',
  );
  assert.equal(
    merchantName({ name: 'Natuurpunt/Natagora', titleDetail: 'Geniet van de natuur' }),
    'Natuurpunt/Natagora',
  );
});

test('normalize: conditions are list items and lines under a "Voorwaarden" heading', () => {
  const result = conditionsOf([
    { kind: 'text', text: 'Over het merk.' },
    { kind: 'text', text: 'Voorwaarden:\nNiet cumuleerbaar.\n- Enkel in België.' },
    { kind: 'li', text: 'Geldig tot 31/12.' },
  ]);
  assert.deepEqual(result.restrictions, ['Niet cumuleerbaar.', 'Enkel in België.', 'Geldig tot 31/12.']);
  assert.deepEqual(result.prose, ['Over het merk.']);
  assert.deepEqual(channelsOf('Aanbieding enkel online geldig.'), ['online']);
  assert.deepEqual(channelsOf('Enkel geldig in de winkels.'), ['in_store']);
  assert.deepEqual(channelsOf('Geldig zolang de voorraad strekt.'), ['unknown']);
});

test('normalize: visibility follows the site (disabled, invalid or passed end date hidden)', () => {
  const base = dealOf('lenovo');
  const now = NOW.getTime();
  assert.equal(visibility(base, now), 'visible');
  assert.equal(visibility({ ...base, disabled: true }, now), 'disabled');
  assert.equal(visibility({ ...base, endDate: null }, now), 'invalid_end');
  // Gamma ends "2026-12-31" (Brussels midnight 31 Dec, end day included): visible all day, gone after.
  const gamma = dealOf('gamma-vouchers');
  assert.equal(endDay(gamma), '2026-12-31');
  assert.equal(visibility(gamma, Date.parse('2026-12-31T22:59:59Z')), 'visible');
  assert.equal(visibility(gamma, Date.parse('2026-12-31T23:00:00Z')), 'expired');
  assert.equal(endDay({ endDate: gamma.endDate, endDateIncluded: false }), '2026-12-30');
});

test('normalize: fixture offers, domains and edge cases', () => {
  const built = buildOffers(overview(), NOW.getTime());
  const published = built.offers.filter((o) => !o.quarantined);
  assertValidOffers(published);
  assert.equal(published.length, 19);
  assert.equal(built.stats.expected, 19);
  assert.equal(built.stats.filtered_expired, 1);
  assert.equal(built.stats.filtered_disabled, 1);
  assert.equal(built.stats.malformed_quarantined, 1);
  assert.equal(built.stats.malformed_skipped, 1);
  assert.equal(built.stats.not_yet_started, 1);
  assert.equal(built.stats['category:Elektro / multimedia'], 4);
  assert.equal(built.malformed, 2);
  // Expired and disabled deals are not published at all.
  assert.ok(!built.offers.some((o) => o.localId === 'deal:synthetic-expired'));
  assert.ok(!built.offers.some((o) => o.localId === 'deal:synthetic-disabled'));
  // A malformed entry with a usable alias is quarantined (keeps a stored offer's last good data).
  assert.match(byId(built.offers, 'deal:synthetic-broken').quarantined ?? '', /descriptions is geen lijst/);
  // Stable ids from the alias, lowercased; the deep link keeps the published case.
  const future = byId(published, localIdOf('Synthetic-Future'));
  assert.equal(future.localId, 'deal:synthetic-future');
  assert.equal(
    future.data.link.kind === 'absolute' && future.data.link.url,
    'https://www.engie.be/nl/voordelen/detail/kinderen-speelgoed/Synthetic-Future',
  );
  assert.equal(future.data.ordering?.startDate, '2027-01-31');

  assert.deepEqual(hosts(byId(published, 'deal:natuurpunt')), ['natuurpunt.be']);
  assert.deepEqual(hosts(byId(published, 'deal:lenovo')), ['lenovo.com']);
  assert.deepEqual(hosts(byId(published, 'deal:gamma-vouchers')), ['gamma.be']);
  assert.deepEqual(hosts(byId(published, 'deal:bosch')), ['bosch-home.be']);
  assert.deepEqual(hosts(byId(published, 'deal:aeg')), ['aeg.be']);
  // SENEC's stale CTA points at Ecowater; its own site comes from the text.
  assert.deepEqual(hosts(byId(published, 'deal:senec')), ['senec.be']);
  // Missing website: no domain rather than a wrong one.
  assert.deepEqual(hosts(byId(published, 'deal:dreamland')), []);
  assert.deepEqual(hosts(byId(published, 'deal:dockx')), []);
  assert.deepEqual(hosts(byId(published, 'deal:carrefour')), []);
  const kaspersky = byId(published, 'deal:kaspersky');
  assert.deepEqual(hosts(kaspersky), []);
  assert.deepEqual(kaspersky.aiHints, ['shop.home-use.eu']);
  assert.equal(built.stats.with_scraped_domain, published.filter((o) => o.scrapedDomains.length).length);
  for (const offer of published) {
    for (const domain of offer.scrapedDomains) {
      assert.ok(!/engie|edenred|ekivita/.test(domain.hostname), domain.hostname);
      assert.ok(!domain.evidenceUrl?.includes('?'), domain.evidenceUrl);
    }
  }
});
