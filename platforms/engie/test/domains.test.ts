import assert from 'node:assert/strict';
import test from 'node:test';
import { brandHost, evidenceOf, extractDomains, isExcludedHost, textHosts } from '../ingest/domains.ts';

const extract = (input: Partial<Parameters<typeof extractDomains>[0]> & { names: string[] }) =>
  extractDomains({ cta: null, links: [], text: '', ...input });

test('domains: partner hrefs resolve to the merchant host, without tracking parameters', () => {
  const result = extract({
    names: ['Lenovo'],
    links: ['https://www.lenovo.com/be/nl/pc?clickid=abc&pid=1#top'],
  });
  assert.deepEqual(result.domains, [
    {
      hostname: 'lenovo.com',
      includeSubdomains: false,
      relationship: 'merchant',
      evidenceUrl: 'https://www.lenovo.com/be/nl/pc',
    },
  ]);
  assert.equal(evidenceOf('https://x.be/a?utm_source=engie'), 'https://x.be/a');
  assert.equal(evidenceOf('mailto:info@x.be'), null);
});

test('domains: Engie, Edenred, support desks and affiliate redirectors are never the merchant', () => {
  const result = extract({
    names: ['Carrefour'],
    links: [
      'https://support.carrefour.be/hc/nl/sections/1-Cadeaukaart',
      'https://www.engie.be/nl/voordelen/',
      'https://engiebenefits.engagement.edenred.be/Authentication/StartLogin',
      'https://bosch.prf.hn/click/camref:REDACTED',
      'https://assets.engie.be/image/upload/a.pdf',
    ],
  });
  assert.deepEqual(result.domains, []);
  assert.deepEqual(result.aiHints, []);
  for (const host of ['engie.be', 'help.twitch.tv', 'agreementservice.x.com', 'ekivita.eu']) {
    assert.ok(isExcludedHost(host), host);
  }
  assert.equal(isExcludedHost('carrefour.be'), false);
});

test('domains: intermediaries and resellers become AI hints, not merchant domains', () => {
  const kaspersky = extract({ names: ['Kaspersky'], links: ['https://shop.home-use.eu/nl'] });
  assert.deepEqual(kaspersky.domains, []);
  assert.deepEqual(kaspersky.aiHints, ['shop.home-use.eu']);
  const maeva = extract({
    names: ['maeva.com'],
    links: ['https://reservation.elloha.com/?IdPublication=1'],
    text: 'Boek op maeva.com',
  });
  assert.deepEqual(
    maeva.domains.map((d) => d.hostname),
    ['maeva.com'],
  );
  assert.deepEqual(maeva.aiHints, ['reservation.elloha.com']);
  // An intermediary that is the brand itself is a direct platform benefit.
  const ticketmaster = extract({ names: ['Ticketmaster'], cta: 'https://www.ticketmaster.be/' });
  assert.equal(ticketmaster.domains[0]?.relationship, 'direct_platform_benefit');
});

test('domains: text mentions count when written as a host and branded; others are hints', () => {
  assert.deepEqual(textHosts('Shop op Rituals.com of www.x-shop.be. De vouchers… info@mail.be aankopen.De'), [
    { host: 'rituals.com', explicit: false },
    { host: 'x-shop.be', explicit: true },
  ]);
  const colruyt = extract({ names: ['Colruyt'], text: 'Geef op mijnxtra.be je code in.' });
  assert.deepEqual(colruyt.domains, []);
  assert.deepEqual(colruyt.aiHints, ['mijnxtra.be']);
  const koffie = extract({ names: ['Koffiemarkt.be'], text: 'Bestel op Koffiemarkt.be.' });
  assert.deepEqual(
    koffie.domains.map((d) => [d.hostname, d.evidenceUrl]),
    [['koffiemarkt.be', undefined]],
  );
});

test('domains: a stale external URL only counts when it carries the brand', () => {
  // Dockx Rental still stores the tickets-for-parks link of another deal.
  const dockx = extract({ names: ['Dockx Rental'], staleCta: 'https://www.tickets-for-parks.be/' });
  assert.deepEqual(dockx.domains, []);
  assert.deepEqual(dockx.aiHints, []);
  const aeg = extract({ names: ['AEG'], staleCta: 'https://www.aeg.be/nl-be/' });
  assert.deepEqual(
    aeg.domains.map((d) => d.hostname),
    ['aeg.be'],
  );
  assert.ok(brandHost('theblender.be', ['Blender']));
  assert.ok(brandHost('factormeals.be', ['Factor']));
  assert.ok(brandHost('kalyora.com', ['Kaly Ora']));
  assert.equal(brandHost('decodedbags.com', ['Lenovo']), false);
  assert.equal(brandHost('ecowater.be', ['SENEC']), false);
});
