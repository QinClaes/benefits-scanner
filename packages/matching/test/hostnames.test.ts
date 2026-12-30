import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  INTERMEDIARIES,
  isIntermediary,
  normalizeHostname,
  pageHostname,
  relationshipFor,
  validHostname,
  within,
} from '../src/index.ts';

describe('validHostname', () => {
  it('accepts lowercase public DNS names', () => {
    for (const host of ['footlocker.be', 'shop.adidas.com', 'a.b.c.d.example.org', 'x1.io', 'my-shop.be']) {
      assert.equal(validHostname(host), true, host);
    }
  });

  it('accepts punycode (IDN) labels', () => {
    assert.equal(validHostname('xn--bcher-kva.de'), true);
    assert.equal(validHostname('shop.xn--mnchen-3ya.de'), true);
    assert.equal(validHostname('example.xn--p1ai'), true);
  });

  it('rejects raw unicode, uppercase and whitespace', () => {
    assert.equal(validHostname('bücher.de'), false);
    assert.equal(validHostname('Example.com'), false);
    assert.equal(validHostname('EXAMPLE.COM'), false);
    assert.equal(validHostname(' example.com'), false);
    assert.equal(validHostname('exa mple.com'), false);
  });

  it('rejects ports, IPv4 and IPv6 literals', () => {
    assert.equal(validHostname('example.com:8080'), false);
    assert.equal(validHostname('127.0.0.1'), false);
    assert.equal(validHostname('192.168.1.10'), false);
    assert.equal(validHostname('::1'), false);
    assert.equal(validHostname('[::1]'), false);
    assert.equal(validHostname('[2001:db8::1]'), false);
    assert.equal(validHostname('1.2.3.4.5'), false);
    assert.equal(validHostname('example.123'), false);
  });

  it('rejects trailing dots and empty labels', () => {
    assert.equal(validHostname('example.com.'), false);
    assert.equal(validHostname('.example.com'), false);
    assert.equal(validHostname('example..com'), false);
  });

  it('rejects reserved and local suffixes', () => {
    for (const host of [
      'printer.local',
      'localhost',
      'app.localhost',
      'db.internal',
      'site.test',
      'foo.example',
      'x.invalid',
      'nas.lan',
      'router.home.arpa',
    ]) {
      assert.equal(validHostname(host), false, host);
    }
  });

  it('rejects single labels and bad label syntax', () => {
    assert.equal(validHostname('intranet'), false);
    assert.equal(validHostname('com'), false);
    assert.equal(validHostname('-shop.be'), false);
    assert.equal(validHostname('shop-.be'), false);
    assert.equal(validHostname('sh_op.be'), false);
    assert.equal(validHostname('shop.be/path'), false);
  });

  it('enforces label (63) and total (253) length limits', () => {
    assert.equal(validHostname(`${'a'.repeat(63)}.be`), true);
    assert.equal(validHostname(`${'a'.repeat(64)}.be`), false);
    const long = `${Array.from({ length: 4 }, () => 'a'.repeat(62)).join('.')}.be`;
    assert.ok(long.length > 253);
    assert.equal(validHostname(long), false);
  });

  it('rejects non-strings', () => {
    for (const value of [null, undefined, 42, {}, ['a.be']]) assert.equal(validHostname(value), false);
  });
});

describe('normalizeHostname', () => {
  it('strips www., trailing dots, ports, paths and case', () => {
    assert.equal(normalizeHostname('www.Example.com'), 'example.com');
    assert.equal(normalizeHostname('example.com.'), 'example.com');
    assert.equal(normalizeHostname('EXAMPLE.com:8080'), 'example.com');
    assert.equal(normalizeHostname('  www.Shop.X.com/path?q=1 '), 'shop.x.com');
  });

  it('accepts http(s) URLs and rejects other schemes', () => {
    assert.equal(normalizeHostname('https://www.footlocker.be/nl/'), 'footlocker.be');
    assert.equal(normalizeHostname('http://shop.example.org'), 'shop.example.org');
    assert.equal(normalizeHostname('ftp://example.com'), null);
    assert.equal(normalizeHostname('javascript://example.com'), null);
    assert.equal(normalizeHostname('chrome://extensions'), null);
  });

  it('converts unicode hostnames to punycode', () => {
    assert.equal(normalizeHostname('bücher.de'), 'xn--bcher-kva.de');
    assert.equal(normalizeHostname('https://www.MÜNCHEN.de/'), 'xn--mnchen-3ya.de');
  });

  it('rejects credentials', () => {
    assert.equal(normalizeHostname('https://user:pass@example.com'), null);
    assert.equal(normalizeHostname('user@example.com'), null);
  });

  it('rejects IPs, local names and garbage', () => {
    assert.equal(normalizeHostname('http://127.0.0.1/'), null);
    assert.equal(normalizeHostname('http://[::1]/'), null);
    assert.equal(normalizeHostname('localhost'), null);
    assert.equal(normalizeHostname('printer.local'), null);
    assert.equal(normalizeHostname(''), null);
    assert.equal(normalizeHostname('   '), null);
    assert.equal(normalizeHostname(42), null);
    assert.equal(normalizeHostname(`https://${'a'.repeat(2100)}.com`), null);
  });

  it('only strips one leading www.', () => {
    assert.equal(normalizeHostname('www.www.example.com'), 'www.example.com');
    assert.equal(normalizeHostname('www2.example.com'), 'www2.example.com');
  });
});

describe('pageHostname', () => {
  it('returns the normalised host of http(s) pages', () => {
    assert.equal(pageHostname('https://www.adidas.be/schoenen?size=42#top'), 'adidas.be');
    assert.equal(pageHostname('http://shop.example.com:8443/'), 'shop.example.com');
  });

  it('ignores non-web pages, credentials and invalid URLs', () => {
    assert.equal(pageHostname('about:blank'), null);
    assert.equal(pageHostname('file:///etc/hosts'), null);
    assert.equal(pageHostname('chrome-extension://abc/popup.html'), null);
    assert.equal(pageHostname('https://user:pw@example.com/'), null);
    assert.equal(pageHostname('not a url'), null);
    assert.equal(pageHostname('example.com'), null);
    assert.equal(pageHostname('http://localhost:3000/'), null);
  });
});

describe('within / isIntermediary', () => {
  it('within matches the domain itself and real subdomains only', () => {
    assert.equal(within('bol.com', 'bol.com'), true);
    assert.equal(within('www.bol.com', 'bol.com'), true);
    assert.equal(within('notbol.com', 'bol.com'), false);
    assert.equal(within('bol.com.evil.be', 'bol.com'), false);
  });

  it('detects intermediaries and their subdomains', () => {
    assert.equal(isIntermediary('bol.com'), true);
    assert.equal(isIntermediary('apps.ticketmatic.com'), true);
    assert.equal(isIntermediary('shop.paylogic.com'), true);
    assert.equal(isIntermediary('eur01.safelinks.protection.outlook.com'), true);
    assert.equal(isIntermediary('footlocker.be'), false);
    assert.equal(isIntermediary('notbooking.com'), false);
  });

  it('keeps the intermediary list valid, lowercase and unique', () => {
    assert.equal(new Set(INTERMEDIARIES).size, INTERMEDIARIES.length);
    for (const domain of INTERMEDIARIES) assert.equal(validHostname(domain), true, domain);
    assert.ok(Object.isFrozen(INTERMEDIARIES));
  });
});

describe('relationshipFor', () => {
  it('returns merchant for ordinary hosts', () => {
    assert.equal(relationshipFor('footlocker.be', 'Foot Locker'), 'merchant');
    assert.equal(relationshipFor('apple.com', 'Apple Gift Cards'), 'merchant');
  });

  it('keeps an intermediary only when it is the merchant itself', () => {
    assert.equal(relationshipFor('bol.com', 'bol.com'), 'direct_platform_benefit');
    assert.equal(relationshipFor('bol.com', 'Bol Gift Cards'), 'direct_platform_benefit');
    assert.equal(relationshipFor('www.booking.com', 'Booking.com Genius'), 'direct_platform_benefit');
    assert.equal(relationshipFor('apps.apple.com', 'Apple'), 'direct_platform_benefit');
    assert.equal(relationshipFor('amazon.com.be', 'Amazon cadeaubon'), 'direct_platform_benefit');
  });

  it('drops intermediaries for other merchants', () => {
    assert.equal(relationshipFor('bol.com', 'Foot Locker'), null);
    assert.equal(relationshipFor('apps.ticketmatic.com', 'Belgian Truck Grand Prix'), null);
    assert.equal(relationshipFor('ticketmaster.be', 'STOMP Brussels'), null);
    assert.equal(relationshipFor('eur01.safelinks.protection.outlook.com', 'Eco Boats'), null);
    assert.equal(relationshipFor('bol.com', 'Bolero'), null);
  });

  it('treats ticketing, booking-software, support-desk and affiliate hosts as intermediaries', () => {
    assert.equal(relationshipFor('feverup.com', 'Harry Potter: The Exhibition'), null);
    assert.equal(relationshipFor('feverup.com', 'Fever Gift Cards'), 'direct_platform_benefit');
    assert.equal(relationshipFor('reservation.elloha.com', 'Natura Parc'), null);
    assert.equal(relationshipFor('kambukka9094.zendesk.com', 'Kambukka'), null);
    assert.equal(relationshipFor('newbalanceemea.pxf.io', 'New Balance'), null);
    assert.equal(relationshipFor('lenovo.7eer.net', 'Lenovo'), null);
  });

  it('ignores accents and short tokens in merchant names', () => {
    assert.equal(relationshipFor('booking.com', 'Bóoking'), 'direct_platform_benefit');
    assert.equal(relationshipFor('x.com', 'X'), null);
  });
});
