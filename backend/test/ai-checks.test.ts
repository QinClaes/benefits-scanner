import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  brandKeyFor,
  brandTokens,
  CHECK_USER_AGENT,
  createDomainChecker,
  type DnsResolver,
  hasBrandEvidence,
  looksParked,
  parsePage,
  registrableDomain,
} from '../src/ai/checks.ts';

const dns = (known: Record<string, { a?: string[]; cname?: string[] }>, ns: string[] = []): DnsResolver => ({
  resolve4: async (host) => {
    const entry = known[host];
    if (!entry?.a) throw new Error('ENOTFOUND');
    return entry.a;
  },
  resolve6: async () => {
    throw new Error('ENODATA');
  },
  resolveCname: async (host) => {
    const entry = known[host];
    if (!entry?.cname) throw new Error('ENODATA');
    return entry.cname;
  },
  resolveNs: async () => ns,
});

type Route = { status: number; body?: string; location?: string; headers?: Record<string, string> };

function sites(routes: Record<string, Route>) {
  const seen: { url: string; ua: string | null; redirect: string | undefined }[] = [];
  const fn = (async (url: string, init: RequestInit) => {
    seen.push({ url, ua: new Headers(init.headers).get('user-agent'), redirect: init.redirect });
    const route = routes[url];
    if (!route) throw new TypeError('fetch failed');
    const headers = new Headers(route.headers);
    if (route.location) headers.set('location', route.location);
    return new Response(route.body ?? '', { status: route.status, headers });
  }) as unknown as typeof fetch;
  return { fn, seen };
}

const page = (title: string, text: string, extra = '') =>
  `<html><head><title>${title}</title>${extra}<script>var x=1</script></head><body><nav>Menu</nav><main>${text}</main></body></html>`;

const now = () => new Date('2026-12-30T10:00:00Z');

describe('brand tokens', () => {
  it('normalises and drops generic words', () => {
    assert.deepEqual(brandTokens('Pathé Belgium NV'), ['pathe']);
    assert.deepEqual(brandTokens('H&M Gift Cards'), []);
    assert.deepEqual(brandTokens('Canon - Black Weeks'), ['canon']);
    assert.equal(brandKeyFor('Thermae 2000'), 'thermae 2000');
    assert.equal(brandKeyFor('Shop'), '-');
  });
  it('finds evidence in text', () => {
    assert.equal(hasBrandEvidence('Pathé', ['Welkom bij PATHE cinemas']), true);
    assert.equal(hasBrandEvidence('Logitech G', ['Logitech gaming gear']), true);
    assert.equal(hasBrandEvidence('Big Bus Tours', ['bigbustours official']), true);
    assert.equal(hasBrandEvidence('Garmin', ['Some other company']), false);
    assert.equal(hasBrandEvidence('Lee', ['Leeuwarden news']), false);
  });
  it('approximates the registrable domain', () => {
    assert.equal(registrableDomain('store.eu.panasonic.com'), 'panasonic.com');
    assert.equal(registrableDomain('shop.example.co.uk'), 'example.co.uk');
  });
});

describe('parked detection', () => {
  it('detects for-sale phrases, parking markup and near-empty pages', () => {
    const forSale = page('brand.be', 'This domain may be for sale. Make an offer!');
    assert.equal(looksParked(parsePage(forSale), forSale, 'brand.be'), true);
    const markup =
      '<html><body><script src="https://www.sedoparking.com/x.js"></script>Loading</body></html>';
    assert.equal(looksParked(parsePage(markup), markup, 'brand.be'), true);
    const empty = '<html><body></body></html>';
    assert.equal(looksParked(parsePage(empty), empty, 'brand.be'), true);
    const nl = page('Te koop', 'Dit domein is te koop via onze makelaar');
    assert.equal(looksParked(parsePage(nl), nl, 'brand.be'), true);
    assert.equal(looksParked(parsePage(page('x', 'y')), '', 'hugedomains.com'), true);
    const real = page('Garmin Belgique', 'Montres GPS et plus');
    assert.equal(looksParked(parsePage(real), real, 'garmin.com'), false);
  });
});

describe('createDomainChecker', () => {
  it('accepts a normal site with brand evidence and follows redirects manually', async () => {
    const { fn, seen } = sites({
      'https://garmin.com/': { status: 301, location: 'https://www.garmin.com/fr-BE/' },
      'https://www.garmin.com/fr-BE/': {
        status: 200,
        body: page('Site officiel', 'Montres', '<meta property="og:site_name" content="Garmin">'),
      },
    });
    const checker = createDomainChecker({
      resolver: dns({ 'garmin.com': { a: ['1.2.3.4'] } }),
      fetch: fn,
      now,
    });
    const result = await checker.check('garmin.com', 'Garmin');
    assert.equal(result.dns, true);
    assert.equal(result.https, true);
    assert.equal(result.brand, true);
    assert.equal(result.parked, false);
    assert.equal(result.finalUrl, 'https://www.garmin.com/fr-BE/');
    assert.equal(result.page?.siteName, 'Garmin');
    assert.equal(seen[0]?.ua, CHECK_USER_AGENT);
    assert.equal(seen[0]?.redirect, 'manual');
  });

  it('fails DNS', async () => {
    const { fn, seen } = sites({});
    const result = await createDomainChecker({ resolver: dns({}), fetch: fn, now }).check('nope.be', 'Nope');
    assert.equal(result.dns, false);
    assert.equal(result.error, 'dns');
    assert.equal(seen.length, 0);
  });

  it('records a redirect to another registrable domain', async () => {
    const { fn } = sites({
      'https://oldbrand.be/': { status: 301, location: 'https://www.newbrand.com/be' },
    });
    const result = await createDomainChecker({
      resolver: dns({ 'oldbrand.be': { a: ['1.1.1.1'] } }),
      fetch: fn,
      now,
    }).check('oldbrand.be', 'Oldbrand');
    assert.equal(result.https, false);
    assert.equal(result.redirectHost, 'newbrand.com');
    assert.equal(result.error, 'redirect');
  });

  it('stops after 3 redirects', async () => {
    const { fn } = sites({
      'https://a.be/': { status: 302, location: 'https://a.be/1' },
      'https://a.be/1': { status: 302, location: 'https://a.be/2' },
      'https://a.be/2': { status: 302, location: 'https://a.be/3' },
      'https://a.be/3': { status: 302, location: 'https://a.be/4' },
    });
    const result = await createDomainChecker({
      resolver: dns({ 'a.be': { a: ['1.1.1.1'] } }),
      fetch: fn,
      now,
    }).check('a.be', 'Aaa');
    assert.equal(result.error, 'too_many_redirects');
    assert.equal(result.https, false);
  });

  it('flags parking via CNAME/NS and for-sale pages', async () => {
    const { fn } = sites({ 'https://brand.be/': { status: 200, body: page('Brand', 'Welcome to Brand') } });
    const viaNs = await createDomainChecker({
      resolver: dns({ 'brand.be': { a: ['1.1.1.1'] } }, ['ns1.sedoparking.com']),
      fetch: fn,
      now,
    }).check('brand.be', 'Brand');
    assert.equal(viaNs.parked, true);
  });

  it('treats challenge pages as unknown, not as evidence', async () => {
    const { fn } = sites({
      'https://shop.be/': {
        status: 403,
        body: '<html><title>Just a moment...</title>shop.be</html>',
        headers: { 'cf-mitigated': 'challenge' },
      },
    });
    const result = await createDomainChecker({
      resolver: dns({ 'shop.be': { a: ['1.1.1.1'] } }),
      fetch: fn,
      now,
    }).check('shop.be', 'Shopbrand');
    assert.equal(result.challenge, true);
    assert.equal(result.https, true);
    assert.equal(result.brand, null);
    assert.equal(result.page, null);
  });

  it('falls back to www when the apex has no address', async () => {
    const { fn } = sites({ 'https://www.brand.be/': { status: 200, body: page('Brand', 'Brand home') } });
    const result = await createDomainChecker({
      resolver: dns({ 'www.brand.be': { cname: ['edge.cdn.net'] } }),
      fetch: fn,
      now,
    }).check('brand.be', 'Brand');
    assert.equal(result.dns, true);
    assert.equal(result.https, true);
    assert.equal(result.brand, true);
  });
});
