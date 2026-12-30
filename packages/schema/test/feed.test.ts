import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { LIMITS, parseFeed, SchemaError, validateFeed, validateOffer } from '../src/index.ts';
import { BAW_LINK, bawFeed, bawOffer, CERA_LINK, ceraFeed, ceraOffer, clone } from './helpers.ts';

const rejects = (input: unknown, pattern: RegExp, link?: Parameters<typeof validateFeed>[1]) =>
  assert.throws(
    () => validateFeed(input, link),
    (error: unknown) => {
      assert.ok(error instanceof SchemaError, String(error));
      assert.match(error.message, pattern);
      return true;
    },
  );

describe('validateFeed: valid documents', () => {
  it('accepts a full Cera feed with its link policy', () => {
    const feed = validateFeed(ceraFeed(), CERA_LINK);
    assert.equal(feed.platformId, 'cera');
    assert.equal(feed.offers.length, 1);
    assert.equal(feed.offers[0]?.availability?.verification, 'unconfirmed');
  });

  it('accepts a minimal listed-only B@W feed with its link policy', () => {
    const feed = validateFeed(bawFeed(), BAW_LINK);
    const offer = feed.offers[0];
    assert.ok(offer);
    assert.deepEqual(offer.link, { kind: 'tenant-path', path: '/offer/10001/cat/35' });
    assert.equal(offer.availability, undefined);
    assert.equal(offer.redemption, undefined);
  });

  it('accepts an empty feed with status "empty"', () => {
    const feed = validateFeed(
      bawFeed({ health: { status: 'empty', sourceCheckedAt: null, coverageGaps: [] } }, []),
    );
    assert.equal(feed.offers.length, 0);
  });

  it('canonicalises instants to UTC seconds', () => {
    const feed = validateFeed(ceraFeed({ generatedAt: '2026-12-27T05:35:02.123+01:00' }));
    assert.equal(feed.generatedAt, '2026-12-27T04:35:02Z');
  });

  it('drops unknown fields (whitelist)', () => {
    const input = ceraFeed({ extra: 'x' }, [ceraOffer({ secret: 'nope', aliases: ['a'] })]);
    const feed = validateFeed(input) as unknown as Record<string, unknown>;
    assert.equal('extra' in feed, false);
    const offer = (feed.offers as Record<string, unknown>[])[0] ?? {};
    assert.equal('secret' in offer, false);
    assert.equal('aliases' in offer, false);
  });

  it('trims text fields', () => {
    const offer = validateOffer(ceraOffer({ title: '  Foot Locker  ' }));
    assert.equal(offer.title, 'Foot Locker');
  });
});

describe('validateFeed: envelope', () => {
  it('rejects wrong schema versions and non-objects', () => {
    rejects(ceraFeed({ schemaVersion: 1 }), /schemaVersion/);
    rejects(ceraFeed({ schemaVersion: '2' }), /schemaVersion/);
    rejects([], /expected an object/);
    rejects(null, /expected an object/);
  });

  it('rejects invalid platform ids, snapshot ids and languages', () => {
    rejects(ceraFeed({ platformId: 'Cera' }), /platformId/);
    rejects(ceraFeed({ platformId: 'c' }), /platformId/);
    rejects(ceraFeed({ snapshotId: 'other-123' }), /snapshotId/);
    rejects(ceraFeed({ language: 'en' }), /language/);
  });

  it('rejects "empty" status with offers and unknown statuses', () => {
    rejects(ceraFeed({ health: { status: 'empty', sourceCheckedAt: null, coverageGaps: [] } }), /empty/);
    rejects(ceraFeed({ health: { status: 'stale', sourceCheckedAt: null, coverageGaps: [] } }), /status/);
  });

  it('rejects too many offers', () => {
    const offers = Array.from({ length: LIMITS.offersPerFeed + 1 }, () => ({}));
    rejects(ceraFeed({}, offers), /at most 5000/);
  });

  it('rejects duplicate offer ids', () => {
    rejects(ceraFeed({}, [ceraOffer(), ceraOffer()]), /duplicate offer id/);
  });

  it('rejects generatedAt before any observation', () => {
    rejects(ceraFeed({ generatedAt: '2026-12-27T04:00:00Z' }), /predates/);
    const late = ceraOffer({
      availability: {
        ordering: 'open',
        stock: 'in_stock',
        verification: 'verified',
        checkedAt: '2026-12-27T05:00:00Z',
        reason: 'Bevestigd.',
      },
    });
    rejects(ceraFeed({}, [late]), /predates an observation/);
    rejects(
      ceraFeed({ health: { status: 'healthy', sourceCheckedAt: '2026-12-28T00:00:00Z', coverageGaps: [] } }),
      /sourceCheckedAt/,
    );
  });

  it('accepts generatedAt equal to the latest observation', () => {
    assert.doesNotThrow(() => validateFeed(ceraFeed({ generatedAt: '2026-12-27T04:31:10Z' })));
  });
});

describe('validateOffer: ids', () => {
  it('requires the "<platformId>:" prefix inside a feed', () => {
    rejects(ceraFeed({}, [ceraOffer({ id: 'benefitsatwork:1' })]), /must start with/);
    rejects(ceraFeed({}, [ceraOffer({ id: 'cerax:1' })]), /must start with/);
  });

  it('rejects malformed ids', () => {
    for (const id of ['', 'c:', 'Cera:1', ':abc', 'cera:a b', 'cera:a/b', `cera:${'a'.repeat(160)}`]) {
      assert.throws(() => validateOffer(ceraOffer({ id })), SchemaError, id);
    }
  });
});

describe('validateOffer: fields', () => {
  it('rejects unknown enum values', () => {
    assert.throws(() => validateOffer(ceraOffer({ type: 'coupon' })), /type/);
    const r = clone(ceraOffer().redemption) as Record<string, unknown>;
    assert.throws(() => validateOffer(ceraOffer({ redemption: { ...r, channels: ['mail'] } })), /channels/);
    assert.throws(() => validateOffer(ceraOffer({ practical: [{ kind: 'price', text: 'x' }] })), /practical/);
  });

  it('accepts an optional practical variant', () => {
    const practical = [
      { kind: 'dates', text: 'Kort', variant: 'summary' },
      { kind: 'dates', text: 'Volledige brontekst', variant: 'description' },
      { kind: 'location', text: 'Zonder variant' },
    ];
    assert.deepEqual(validateOffer(ceraOffer({ practical })).practical, practical);
    assert.throws(
      () => validateOffer(ceraOffer({ practical: [{ kind: 'dates', text: 'x', variant: 'long' }] })),
      /variant/,
    );
  });

  it('rejects over-long and empty text, and control characters', () => {
    assert.throws(() => validateOffer(ceraOffer({ title: 'x'.repeat(LIMITS.text.title + 1) })), /title/);
    assert.throws(() => validateOffer(ceraOffer({ title: '   ' })), /title/);
    assert.throws(() => validateOffer(ceraOffer({ title: 'a\u0000b' })), /control/);
    assert.doesNotThrow(() => validateOffer(ceraOffer({ summary: 'regel 1\nregel 2\ttab' })));
  });

  it('accepts null benefit/summary and rejects non-string', () => {
    assert.equal(validateOffer(ceraOffer({ benefit: null })).benefit, null);
    assert.throws(() => validateOffer(ceraOffer({ benefit: 15 })), /benefit/);
  });

  it('validates merchant logo URLs', () => {
    assert.throws(
      () => validateOffer(ceraOffer({ merchant: { name: 'X', logoUrl: 'http://x.be/a.png' } })),
      /logoUrl/,
    );
    assert.equal(
      validateOffer(ceraOffer({ merchant: { name: 'X', logoUrl: 'https://x.be/a.png' } })).merchant.logoUrl,
      'https://x.be/a.png',
    );
  });

  it('requires a lowercase sha256 contentHash', () => {
    assert.throws(() => validateOffer(ceraOffer({ contentHash: 'ABC' })), /contentHash/);
    assert.throws(() => validateOffer(ceraOffer({ contentHash: 'A'.repeat(64) })), /contentHash/);
  });

  it('validates ordering windows and plain dates', () => {
    const ordering = (startDate: unknown, endDate: unknown) => ({
      startDate,
      endDate,
      timeZone: 'Europe/Brussels',
    });
    assert.throws(
      () => validateOffer(ceraOffer({ ordering: ordering('2026-12-31', '2026-01-01') })),
      /start after/,
    );
    assert.throws(() => validateOffer(ceraOffer({ ordering: ordering('2026-02-30', null) })), /startDate/);
    assert.throws(() => validateOffer(ceraOffer({ ordering: ordering(null, '2026-13-01') })), /endDate/);
    assert.throws(
      () => validateOffer(ceraOffer({ ordering: { startDate: null, endDate: null, timeZone: 'UTC' } })),
      /timeZone/,
    );
    assert.doesNotThrow(() => validateOffer(ceraOffer({ ordering: ordering('2028-02-29', '2028-02-29') })));
  });

  it('rejects invalid redemption expiry and country codes', () => {
    const r = clone(ceraOffer().redemption) as Record<string, unknown>;
    assert.throws(
      () => validateOffer(ceraOffer({ redemption: { ...r, expiresOn: '2026-02-30' } })),
      /expiresOn/,
    );
    assert.throws(() => validateOffer(ceraOffer({ redemption: { ...r, countries: ['be'] } })), /countries/);
  });

  it('requires checkedAt for verified availability', () => {
    const availability = {
      ordering: 'open',
      stock: 'in_stock',
      verification: 'verified',
      checkedAt: null,
      reason: 'Bevestigd.',
    };
    assert.throws(() => validateOffer(ceraOffer({ availability })), /verified requires checkedAt/);
    const ok = validateOffer(
      ceraOffer({ availability: { ...availability, checkedAt: '2026-12-27T04:00:00Z' } }),
    );
    assert.equal(ok.availability?.verification, 'verified');
  });

  it('validates sources', () => {
    const src = (extra: Record<string, unknown>) => [
      {
        type: 'magazine',
        url: 'https://magazines.cera.coop/x.html',
        checkedAt: '2026-12-27T04:00:00Z',
        ...extra,
      },
    ];
    const ok = validateOffer(ceraOffer({ sources: src({ edition: 'Enjoy/NL/2026/5', page: 26 }) }));
    assert.deepEqual(ok.sources?.[0], {
      type: 'magazine',
      url: 'https://magazines.cera.coop/x.html',
      checkedAt: '2026-12-27T04:00:00Z',
      edition: 'Enjoy/NL/2026/5',
      page: 26,
    });
    assert.throws(() => validateOffer(ceraOffer({ sources: src({ type: 'rumour' }) })), /type/);
    assert.throws(() => validateOffer(ceraOffer({ sources: src({ url: 'http://x.be/' }) })), /url/);
    assert.throws(() => validateOffer(ceraOffer({ sources: src({ page: 0 }) })), /page/);
    assert.throws(() => validateOffer(ceraOffer({ sources: src({ checkedAt: '2026-12-27' }) })), /checkedAt/);
  });

  it('caps categories and list items', () => {
    const categories = Array.from({ length: LIMITS.categoriesPerOffer + 1 }, (_, i) => `c${i}`);
    assert.throws(() => validateOffer(ceraOffer({ categories })), /categories/);
    assert.throws(() => validateOffer(ceraOffer({ categories: [''] })), /categories/);
  });
});

describe('validateOffer: matching rules', () => {
  const m = (hostname: string, extra: Record<string, unknown> = {}) => ({
    hostname,
    includeSubdomains: false,
    relationship: 'merchant',
    basis: 'reviewed',
    ...extra,
  });

  it('rejects invalid hostnames', () => {
    for (const host of ['Footlocker.be', 'www.x.be.', 'x.local', '10.0.0.1', 'x.be:443', 'bücher.de']) {
      assert.throws(() => validateOffer(ceraOffer({ matching: [m(host)] })), /hostname/, host);
    }
  });

  it('drops intermediaries as merchant rules (without rejecting the offer) but allows direct platform benefits', () => {
    assert.deepEqual(validateOffer(ceraOffer({ matching: [m('bol.com')] })).matching, []);
    assert.deepEqual(
      validateOffer(ceraOffer({ matching: [m('shop.paylogic.com'), m('footlocker.be')] })).matching.map(
        (rule) => rule.hostname,
      ),
      ['footlocker.be'],
    );
    const ok = validateOffer(
      ceraOffer({ matching: [m('bol.com', { relationship: 'direct_platform_benefit' })] }),
    );
    assert.equal(ok.matching[0]?.relationship, 'direct_platform_benefit');
  });

  it('rejects duplicate hostnames, unknown bases and too many rules', () => {
    assert.throws(() => validateOffer(ceraOffer({ matching: [m('a.be'), m('a.be')] })), /duplicate hostname/);
    assert.throws(() => validateOffer(ceraOffer({ matching: [m('a.be', { basis: 'guess' })] })), /basis/);
    assert.throws(
      () => validateOffer(ceraOffer({ matching: [m('a.be', { includeSubdomains: 'yes' })] })),
      /boolean/,
    );
    const many = Array.from({ length: LIMITS.rulesPerOffer + 1 }, (_, i) => m(`s${i}.be`));
    assert.throws(() => validateOffer(ceraOffer({ matching: many })), /at most 30/);
  });

  it('allows offers without matching rules', () => {
    assert.deepEqual(validateOffer(ceraOffer({ matching: [] })).matching, []);
  });
});

describe('link policy', () => {
  it('enforces the absolute origin allowlist', () => {
    const link = (url: string) => [ceraOffer({ link: { kind: 'absolute', url } })];
    rejects(ceraFeed({}, link('https://evil.example.com/foot-locker')), /link policy/, CERA_LINK);
    rejects(ceraFeed({}, link('https://voordelen.cera.coop.evil.com/x')), /link policy/, CERA_LINK);
    rejects(ceraFeed({}, link('http://voordelen.cera.coop/x')), /link policy/, CERA_LINK);
    rejects(ceraFeed({}, link('https://voordelen.cera.coop:8443/x')), /link policy/, CERA_LINK);
    rejects(ceraFeed({}, link('https://user@voordelen.cera.coop/x')), /link policy/, CERA_LINK);
    rejects(ceraFeed({}, link('javascript:alert(1)')), /link policy/, CERA_LINK);
    assert.doesNotThrow(() => validateFeed(ceraFeed({}, link('https://www.cera.coop/nl/x')), CERA_LINK));
  });

  it('rejects a link kind that does not match the policy', () => {
    rejects(ceraFeed(), /does not match/, BAW_LINK);
    rejects(bawFeed(), /does not match/, CERA_LINK);
  });

  it('without a policy, absolute links still need https', () => {
    rejects(ceraFeed({}, [ceraOffer({ link: { kind: 'absolute', url: 'http://x.be/' } })]), /link/);
    assert.doesNotThrow(() =>
      validateFeed(ceraFeed({}, [ceraOffer({ link: { kind: 'absolute', url: 'https://x.be/' } })])),
    );
  });

  it('only accepts safe tenant-relative paths', () => {
    const path = (p: string) => [bawOffer({ link: { kind: 'tenant-path', path: p } })];
    for (const bad of [
      '//evil.com/offer',
      '/\\evil.com',
      '\\\\evil.com',
      'offer/1',
      'https://evil.com/offer',
      '/../admin',
      '/offer/../../x',
      '/offer/./1',
      '/offer/%2e%2e/admin',
      '/offer/1\u0000',
      '/offer/1\n',
      '/offer/ 1',
      '/offer/\t1',
      '',
      `/${'a'.repeat(600)}`,
    ]) {
      rejects(bawFeed({}, path(bad)), /path/, BAW_LINK);
    }
    for (const good of ['/offer/10001/cat/35', '/offer/1?ref=x', '/a..b/c', '/offer/1#details']) {
      assert.doesNotThrow(() => validateFeed(bawFeed({}, path(good)), BAW_LINK), good);
    }
  });
});

describe('strict instants', () => {
  it('rejects instants without an offset or with invalid dates', () => {
    for (const value of [
      '2026-12-27T04:35:02',
      '2026-12-27 04:35:02Z',
      '2026-12-27',
      '2026-02-30T00:00:00Z',
      '2026-13-01T00:00:00Z',
      '2026-12-27T24:00:00Z',
      '2026-12-27T23:60:00Z',
      '2026-12-27T23:59:60Z',
      'Sun, 27 Dec 2026 04:35:02 GMT',
      1767000000000,
    ]) {
      rejects(ceraFeed({ generatedAt: value }), /generatedAt/);
    }
  });

  it('rejects firstSeenAt without an offset', () => {
    assert.throws(() => validateOffer(ceraOffer({ firstSeenAt: '2026-12-03T19:01:41' })), /firstSeenAt/);
  });
});

describe('parseFeed', () => {
  it('parses a JSON body', () => {
    const feed = parseFeed(JSON.stringify(ceraFeed()), CERA_LINK);
    assert.equal(feed.offers.length, 1);
  });

  it('rejects invalid JSON and non-strings', () => {
    assert.throws(() => parseFeed('{'), /invalid JSON/);
    assert.throws(() => parseFeed(42), /expected text/);
  });

  it('enforces the byte cap (UTF-8 bytes, not characters)', () => {
    const big = JSON.stringify(ceraFeed({ padding: 'x'.repeat(LIMITS.feedBytes) }));
    assert.throws(() => parseFeed(big), /exceeds/);
    const chars = Math.ceil(LIMITS.feedBytes / 3) + 10;
    const multiByte = JSON.stringify(ceraFeed({ padding: '€'.repeat(chars) }));
    assert.ok(multiByte.length < LIMITS.feedBytes);
    assert.throws(() => parseFeed(multiByte), /exceeds/);
  });
});
