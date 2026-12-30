import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { extractDomains, isExcludedHost } from '../ingest/domains.ts';
import {
  classifyPage,
  loginErrorText,
  pageLanguage,
  parseDetail,
  parseLogin,
  parseNavigationCategories,
  parseOverview,
  sessionCookie,
} from '../ingest/parse.ts';
import { card, detailPage, fixture, LOGIN_OK, navPage, overviewPage, page } from './helpers.ts';

describe('login', () => {
  it('accepts 302 → / with a CBG3FE cookie', () => {
    assert.deepEqual(parseLogin(LOGIN_OK), { ok: true, cookie: 'session-value' });
    const withQuery = { ...LOGIN_OK, headers: { ...LOGIN_OK.headers, location: '/?login=1' } };
    assert.equal(parseLogin(withQuery).ok, true);
  });

  it('picks CBG3FE out of several newline-joined cookies', () => {
    assert.equal(sessionCookie({ 'set-cookie': 'a=1; path=/\nCBG3FE=xyz; path=/; HttpOnly' }), 'xyz');
    assert.equal(sessionCookie({ 'set-cookie': 'CBG3FE=deleted; path=/' }), null);
  });

  it('rejects a 302 without cookie or to another location', () => {
    const noCookie = parseLogin({ status: 302, headers: { location: '/' }, body: '' });
    assert.equal(noCookie.ok, false);
    assert.match(noCookie.ok ? '' : noCookie.message, /no session cookie/);
    const elsewhere = parseLogin({
      status: 302,
      headers: { ...LOGIN_OK.headers, location: '/login' },
      body: '',
    });
    assert.equal(elsewhere.ok, false);
  });

  it('reports the form error text of a failed login (real, redacted page) without the submitted values', () => {
    const body = fixture('login-failed.html');
    // The portal sets a cookie even when the login fails: status decides.
    const res = { status: 200, headers: { 'set-cookie': 'CBG3FE=anon; path=/' }, body };
    const result = parseLogin(res);
    assert.equal(result.ok, false);
    const message = result.ok ? '' : result.message;
    assert.match(message, /status=200/);
    assert.match(message, /Gelieve jouw invoer na te kijken\./);
    assert.doesNotMatch(message, /example/);
    assert.equal(loginErrorText(body), 'Gelieve jouw invoer na te kijken.');
  });
});

describe('classifyPage', () => {
  const ok = page('<h1>x</h1>');
  it('treats 200 and the "302 → / with the full page" quirk as ok', () => {
    assert.equal(classifyPage({ status: 200, headers: {}, body: ok }), 'ok');
    assert.equal(classifyPage({ status: 302, headers: { location: '/' }, body: ok }), 'ok');
  });
  it('detects session loss: 302 → /login, the login form, or the 403 for an unknown cookie', () => {
    assert.equal(classifyPage({ status: 302, headers: { location: '/login' }, body: '' }), 'session_lost');
    assert.equal(
      classifyPage({
        status: 302,
        headers: { location: 'https://tenant.benefitsatwork.be/login?r=1' },
        body: ok,
      }),
      'session_lost',
    );
    assert.equal(
      classifyPage({ status: 200, headers: {}, body: fixture('login-failed.html') }),
      'session_lost',
    );
    const forbidden =
      '<html><body><h1>403 Forbidden</h1>\nRequest forbidden by administrative rules.\n</body></html>';
    assert.equal(classifyPage({ status: 403, headers: {}, body: forbidden }), 'session_lost');
  });
  it('separates challenges, empty redirects and errors', () => {
    assert.equal(
      classifyPage({ status: 403, headers: {}, body: 'Just a moment', challenge: true }),
      'blocked',
    );
    assert.equal(classifyPage({ status: 302, headers: { location: '/' }, body: '' }), 'redirected');
    assert.equal(classifyPage({ status: 302, headers: { location: '/elsewhere' }, body: ok }), 'redirected');
    assert.equal(classifyPage({ status: 404, headers: {}, body: ok }), 'error');
    assert.equal(classifyPage({ status: 200, headers: {}, body: '<html></html>' }), 'error');
  });
  it('reads the UI language', () => {
    assert.equal(pageLanguage(page('', 'en')), 'en');
    assert.equal(pageLanguage('<html lang="nl"><body></body></html>'), 'nl');
  });
});

describe('parseNavigationCategories', () => {
  it('reads the 11 top-level categories with Dutch labels from the real navigation', () => {
    const categories = parseNavigationCategories(fixture('home-navigation.html'));
    assert.deepEqual(
      categories.map((c) => c.id),
      [23, 35, 36, 1740, 2814, 42, 37, 4428, 38, 2795, 41],
    );
    assert.equal(categories.find((c) => c.id === 38)?.label, 'Elektro');
    assert.equal(categories.find((c) => c.id === 41)?.label, 'Regionaal');
  });
  it('ignores flyout "all offers" links and duplicates', () => {
    const html = navPage([
      { id: 1, label: 'Een' },
      { id: 2, label: 'Twee' },
      { id: 1, label: 'Een' },
    ]);
    assert.deepEqual(parseNavigationCategories(html), [
      { id: 1, label: 'Een' },
      { id: 2, label: 'Twee' },
    ]);
  });
  it('returns [] when there is no navigation', () => {
    assert.deepEqual(parseNavigationCategories(page('<p>nothing</p>')), []);
  });
});

describe('parseOverview', () => {
  it('parses every card of the real Food overview', () => {
    const overview = parseOverview(fixture('overview-food.html'));
    assert.equal(overview.categoryId, 4428);
    assert.equal(overview.cards.length, 29);
    assert.ok(overview.cards.every((c) => c.pass === 1 && c.name && c.logoUrl));
    const ag1 = overview.cards[0];
    assert.deepEqual(ag1 && { ...ag1, copy: ag1.copy?.slice(0, 20) }, {
      offerId: '1008253',
      path: '/offer/1008253/cat/4438',
      name: 'AG1',
      logoUrl:
        'https://cdn.mitarbeiterangebote.de/v1/offer/category-view-logo/cbg-frontend/list-view-logo/122fcc0cc1f9f79c1222e32bad8e6837.png',
      discount: '10% korting',
      copy: 'Geef je dagelijkse r',
      pass: 1,
    });
    assert.equal(new Set(overview.cards.map((c) => c.offerId)).size, 29);
  });

  it('runs three passes (cards, banners, bare links) and dedupes by offer id', () => {
    const banner = (id: string, name: string) =>
      `<aside class="cbg3-banner" data-wt-teaser-tracking='{"ck":{"520":"Kategorie","521":"${name} -AN${id} -NAME2026-X","526":"12"}}'>
        <a href="/offer/${id}/cat/77"><img src="https://cdn.mitarbeiterangebote.de/b.png" alt=""></a></aside>`;
    const html = page(`<input id="cbg3-category-id" type="hidden" value="38"/>
      ${card({ id: '1', name: 'Alpha' })}
      ${card({ id: '2', name: 'Beta', extraClass: 'hidden-list' })}
      ${banner('1', 'Alpha banner')}
      ${banner('3', 'Gamma Gift Cards')}
      <div><a href="/offer/4/cat/9" title="Naar het voordeel Delta">Delta</a></div>
      <div><img alt="To the offer Epsilon"><a href="/offer/5/cat/9">meer</a></div>
      <a href="/offer/6/cat/9">?</a>
      <a href="https://evil.example/offer/7/cat/9">x</a>
      ${card({ id: '1', name: 'Alpha again' })}`);
    const overview = parseOverview(html);
    assert.deepEqual(
      overview.cards.map((c) => [c.offerId, c.name, c.pass, c.path]),
      [
        ['1', 'Alpha', 1, '/offer/1/cat/1000'],
        ['2', 'Beta', 1, '/offer/2/cat/1000'],
        ['3', 'Gamma Gift Cards', 2, '/offer/3/cat/77'],
        ['4', 'Delta', 3, '/offer/4/cat/9'],
        ['5', 'Epsilon', 3, '/offer/5/cat/9'],
        ['6', null, 3, '/offer/6/cat/9'],
      ],
    );
  });

  it('only accepts https logos on the image CDN and ignores content outside main', () => {
    const html = `<html><body><aside data-wt-teaser-tracking='{"ck":{"521":"Outside -AN99"}}'><a href="/offer/99/cat/1">x</a></aside>
      <main id="main-content">${card({ id: '1', name: 'A', logo: 'http://cdn.mitarbeiterangebote.de/x.png' })}
      ${card({ id: '2', name: 'B', logo: 'https://cdn.mitarbeiterangebote.de.evil.example/x.png' })}</main></body></html>`;
    const overview = parseOverview(html);
    assert.deepEqual(
      overview.cards.map((c) => [c.offerId, c.logoUrl]),
      [
        ['1', null],
        ['2', null],
      ],
    );
  });

  it('reports a page without main-content', () => {
    assert.deepEqual(parseOverview('<html><body>Onderhoud</body></html>'), {
      categoryId: null,
      hasMain: false,
      cards: [],
    });
  });

  it('builds a synthetic overview identical to the helpers used by the adapter tests', () => {
    const overview = parseOverview(overviewPage(42, [{ id: '10', name: 'Show', sub: 122 }]));
    assert.equal(overview.categoryId, 42);
    assert.equal(overview.cards[0]?.path, '/offer/10/cat/122');
  });
});

describe('parseDetail + extractDomains', () => {
  it('reads name, claim, benefit, summary and the shop CTA (real Panasonic page)', () => {
    const detail = parseDetail(fixture('detail-panasonic.html'));
    assert.equal(detail.offerId, '1003754');
    assert.equal(detail.name, 'Panasonic');
    assert.equal(detail.claim, 'Werknemersvoordelen in de officiële Panasonic online shop');
    assert.equal(detail.benefit, '< 40% korting');
    assert.match(detail.summary ?? '', /^Een beter leven een betere wereld Met ongeveer 245\.000/);
    assert.ok((detail.summary ?? '').length <= 1000);
    assert.deepEqual(detail.ctaUrls, ['https://store.eu.panasonic.com/nl-be']);
    assert.deepEqual(detail.linkUrls, ['https://support-de.panasonic.eu/']);
    const { domains } = extractDomains(detail.ctaUrls, detail.linkUrls, 'Panasonic');
    assert.deepEqual(domains, [
      {
        hostname: 'store.eu.panasonic.com',
        includeSubdomains: false,
        relationship: 'merchant',
        evidenceUrl: 'https://store.eu.panasonic.com/nl-be',
      },
    ]);
  });

  it('falls back to content links when the only CTA is the excluded voucher shop (real gift card page)', () => {
    const detail = parseDetail(fixture('detail-giftcard.html'));
    assert.equal(detail.offerId, '1010195');
    assert.equal(detail.benefit, '8% korting');
    assert.equal(detail.ctaUrls.length, 1);
    assert.match(detail.ctaUrls[0] ?? '', /^https:\/\/be\.vouchers-at-work\.com/);
    const { domains } = extractDomains(detail.ctaUrls, detail.linkUrls, detail.name ?? '');
    assert.deepEqual(
      domains.map((d) => d.hostname),
      ['maisonsdumonde.com'],
    );
    assert.equal(domains[0]?.evidenceUrl, 'https://www.maisonsdumonde.com/BE/nl/');
  });

  it('uses the website link of an in-store offer without CTA (real page)', () => {
    const detail = parseDetail(fixture('detail-instore.html'));
    assert.equal(detail.name, 'Sleep Design');
    assert.equal(detail.claim, 'Beter kopen, beter dromen');
    assert.deepEqual(detail.ctaUrls, []);
    assert.deepEqual(
      extractDomains(detail.ctaUrls, detail.linkUrls, 'Sleep Design').domains.map((d) => d.hostname),
      ['sleep-design.be'],
    );
  });

  it('drops the EXCLUDE list, service prefixes and intermediaries; keeps tracking hosts as AI hints', () => {
    const html = detailPage({
      id: '5',
      name: 'Brand',
      ctas: [
        'https://play.google.com/store/apps/details?id=x',
        'https://shop.vouchers-at-work.com/x',
        'https://www.facebook.com/brand',
        'https://support.brand.be/faq',
        'https://images.brand.be/a.png',
        'https://www.booking.com/hotel/brand.html',
        'https://go.brandvpn.net/aff?id=1',
        'https://www.brand.be/nl?utm_source=x',
        'https://brand.be/other',
      ],
    });
    const detail = parseDetail(html);
    const result = extractDomains(detail.ctaUrls, detail.linkUrls, 'Brand');
    assert.deepEqual(
      result.domains.map((d) => d.hostname),
      ['go.brandvpn.net', 'brand.be'],
    );
    assert.equal(result.domains[1]?.evidenceUrl, 'https://www.brand.be/nl');
    assert.deepEqual(result.aiHints, ['booking.com', 'go.brandvpn.net']);
  });

  it('keeps an intermediary when it is the merchant itself', () => {
    const result = extractDomains(['https://www.booking.com/deals'], [], 'Booking.com');
    assert.deepEqual(
      result.domains.map((d) => [d.hostname, d.relationship]),
      [['booking.com', 'direct_platform_benefit']],
    );
  });

  it('knows its exclusions', () => {
    assert.equal(isExcludedHost('tenant.benefitsatwork.be'), true);
    assert.equal(isExcludedHost('text.mitarbeiterangebote.de'), true);
    assert.equal(isExcludedHost('status.intersolve.com'), true);
    assert.equal(isExcludedHost('home-appliances.philips'), false);
  });

  it('returns an empty detail for a page without main-content', () => {
    const detail = parseDetail('<html><body></body></html>');
    assert.equal(detail.offerId, null);
    assert.deepEqual(detail.ctaUrls, []);
  });
});
