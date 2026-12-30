import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  brusselsDate,
  canonicalInstant,
  compareDates,
  compareVersions,
  isPlainDate,
  parseInstant,
  safeHttpsUrl,
  safeRelativePath,
  sameOrigin,
  tenantOrigin,
  translatableContent,
} from '../src/index.ts';

describe('parseInstant / canonicalInstant', () => {
  it('parses instants with Z or numeric offsets', () => {
    assert.equal(parseInstant('2026-12-27T04:35:02Z'), Date.UTC(2026, 11, 27, 4, 35, 2));
    assert.equal(parseInstant('2026-12-27T05:35:02+01:00'), Date.UTC(2026, 11, 27, 4, 35, 2));
    assert.equal(parseInstant('2026-12-27T04:35:02.123456789Z'), Date.UTC(2026, 11, 27, 4, 35, 2, 123));
  });

  it('rejects missing offsets, impossible dates and non-strings', () => {
    for (const value of [
      '2026-12-27T04:35:02',
      '2026-02-29T00:00:00Z',
      '2026-04-31T00:00:00Z',
      '2026-00-10T00:00:00Z',
      '2026-12-27T25:00:00Z',
      '2026-12-27T04:35Z',
      '2026-12-27t04:35:02z',
      `2026-12-27T04:35:02.${'1'.repeat(30)}Z`,
      '',
      null,
      0,
    ]) {
      assert.equal(parseInstant(value), null, String(value));
    }
    assert.notEqual(parseInstant('2028-02-29T00:00:00Z'), null);
  });

  it('canonicalises to whole seconds in UTC', () => {
    assert.equal(canonicalInstant(Date.UTC(2026, 11, 27, 4, 35, 2, 999)), '2026-12-27T04:35:02Z');
  });
});

describe('plain dates', () => {
  it('validates calendar dates', () => {
    assert.equal(isPlainDate('2026-12-31'), true);
    assert.equal(isPlainDate('2028-02-29'), true);
    assert.equal(isPlainDate('2026-02-29'), false);
    assert.equal(isPlainDate('2026-02-30'), false);
    assert.equal(isPlainDate('2026-1-01'), false);
    assert.equal(isPlainDate('2026-12-31T00:00:00Z'), false);
    assert.equal(isPlainDate(20261231), false);
  });

  it('compares dates lexicographically', () => {
    assert.equal(compareDates('2026-01-01', '2026-12-31'), -1);
    assert.equal(compareDates('2026-12-31', '2026-12-31'), 0);
    assert.equal(compareDates('2027-01-01', '2026-12-31'), 1);
  });
});

describe('brusselsDate', () => {
  it('uses CET (+01:00) in winter', () => {
    assert.equal(brusselsDate(Date.parse('2026-12-31T22:59:59Z')), '2026-12-31');
    assert.equal(brusselsDate(Date.parse('2026-12-31T23:00:00Z')), '2027-01-01');
  });

  it('uses CEST (+02:00) in summer', () => {
    assert.equal(brusselsDate(Date.parse('2026-07-14T21:59:59Z')), '2026-07-14');
    assert.equal(brusselsDate(Date.parse('2026-07-14T22:00:00Z')), '2026-07-15');
  });

  it('handles the DST transition days', () => {
    // 2026-03-29: clocks go forward at 01:00 UTC; 2026-10-25: back at 01:00 UTC.
    assert.equal(brusselsDate(Date.parse('2026-03-28T22:59:59Z')), '2026-03-28');
    assert.equal(brusselsDate(Date.parse('2026-03-28T23:00:00Z')), '2026-03-29');
    assert.equal(brusselsDate(Date.parse('2026-03-29T21:59:59Z')), '2026-03-29');
    assert.equal(brusselsDate(Date.parse('2026-03-29T22:00:00Z')), '2026-03-30');
    assert.equal(brusselsDate(Date.parse('2026-10-24T21:59:59Z')), '2026-10-24');
    assert.equal(brusselsDate(Date.parse('2026-10-24T22:00:00Z')), '2026-10-25');
    assert.equal(brusselsDate(Date.parse('2026-10-25T22:59:59Z')), '2026-10-25');
    assert.equal(brusselsDate(Date.parse('2026-10-25T23:00:00Z')), '2026-10-26');
  });
});

describe('compareVersions', () => {
  it('compares numerically per part', () => {
    assert.equal(compareVersions('0.1.0', '0.1.0'), 0);
    assert.equal(compareVersions('0.2.0', '0.10.0'), -1);
    assert.equal(compareVersions('1.0.0', '0.99.99'), 1);
    assert.equal(compareVersions('1.0', '1.0.0'), 0);
    assert.equal(compareVersions('1.0.1', '1.0'), 1);
  });
});

describe('safeHttpsUrl / sameOrigin', () => {
  it('accepts clean https URLs and normalises them', () => {
    assert.equal(safeHttpsUrl('https://Voordelen.Cera.coop/x'), 'https://voordelen.cera.coop/x');
    assert.equal(
      safeHttpsUrl('https://voordelen.cera.coop/x', ['https://voordelen.cera.coop']),
      'https://voordelen.cera.coop/x',
    );
  });

  it('rejects other schemes, credentials, ports and foreign origins', () => {
    for (const value of [
      'http://x.be/',
      'javascript:alert(1)',
      'data:text/html,hi',
      'https://u:p@x.be/',
      'https://x.be:444/',
      '//x.be/',
      '/relative',
      `https://x.be/${'a'.repeat(2100)}`,
      42,
    ]) {
      assert.equal(safeHttpsUrl(value), null, String(value));
    }
    assert.equal(safeHttpsUrl('https://evil.be/', ['https://voordelen.cera.coop']), null);
  });

  it('compares origins strictly', () => {
    assert.equal(sameOrigin('https://a.be/x', 'https://a.be'), true);
    assert.equal(sameOrigin('https://a.be:443/x', 'https://a.be'), true);
    assert.equal(sameOrigin('https://b.a.be/', 'https://a.be'), false);
    assert.equal(sameOrigin('http://a.be/', 'https://a.be'), false);
    assert.equal(sameOrigin('data:,x', 'data:,x'), false);
    assert.equal(sameOrigin('nonsense', 'https://a.be'), false);
  });
});

describe('safeRelativePath', () => {
  it('accepts ordinary paths', () => {
    assert.equal(safeRelativePath('/offer/1/cat/2'), '/offer/1/cat/2');
    assert.equal(safeRelativePath('/'), '/');
  });

  it('rejects traversal, protocol-relative and control characters', () => {
    for (const value of [
      '//evil',
      '/\\evil',
      '/a/../b',
      '/..',
      '/.',
      '/%2E%2E/x',
      '/a\rb',
      'a/b',
      '',
      null,
    ]) {
      assert.equal(safeRelativePath(value), null, String(value));
    }
  });

  it('respects the max length', () => {
    assert.equal(safeRelativePath('/abc', 3), null);
  });
});

describe('tenantOrigin', () => {
  const template = '{tenant}.benefitsatwork.be';
  const pattern = '^[a-z0-9][a-z0-9-]*$';

  it('builds the tenant origin', () => {
    assert.equal(tenantOrigin(template, 'mijnbedrijf', pattern), 'https://mijnbedrijf.benefitsatwork.be');
    assert.equal(tenantOrigin(template, 'a-1', pattern), 'https://a-1.benefitsatwork.be');
  });

  it('rejects tenants that could change the host', () => {
    for (const tenant of [
      '',
      'Mijn',
      '-x',
      'evil.com/',
      'a.b',
      'evil.com#',
      'a@b',
      'x:1',
      'a b',
      'ü',
      'x'.repeat(64),
    ]) {
      assert.equal(tenantOrigin(template, tenant, pattern), null, tenant);
    }
  });

  it('applies the descriptor pattern and max length', () => {
    assert.equal(tenantOrigin(template, 'abc', '^[a-z]{2}$'), null);
    assert.equal(tenantOrigin(template, 'abcd', pattern, 3), null);
  });
});

describe('translatableContent', () => {
  const offer = {
    title: 'Foot Locker',
    benefit: '25% korting',
    summary: 'Sneakers',
    redemption: {
      channels: [],
      countries: [],
      steps: ['Stap'],
      restrictions: ['Alleen BE'],
      expiresOn: null,
    },
    eligibility: ['Vennoten'],
    practical: [{ kind: 'delivery' as const, text: 'E-voucher' }],
  };

  it('is stable for equal content regardless of unrelated fields', () => {
    const a = translatableContent(offer);
    const b = translatableContent({
      ...structuredClone(offer),
      redemption: { ...offer.redemption, channels: ['online'] },
    });
    assert.equal(a, b);
    assert.equal(
      a,
      '{"title":"Foot Locker","benefit":"25% korting","summary":"Sneakers","restrictions":["Alleen BE"],"steps":["Stap"],"eligibility":["Vennoten"],"practical":["E-voucher"]}',
    );
  });

  it('normalises missing optional blocks', () => {
    assert.equal(
      translatableContent({ title: 'X', benefit: null, summary: null }),
      '{"title":"X","benefit":null,"summary":null,"restrictions":[],"steps":[],"eligibility":[],"practical":[]}',
    );
  });

  it('changes when any translatable text changes', () => {
    const base = translatableContent(offer);
    assert.notEqual(translatableContent({ ...offer, title: 'Foot Locker!' }), base);
    assert.notEqual(translatableContent({ ...offer, practical: [{ kind: 'delivery', text: 'Post' }] }), base);
    assert.notEqual(translatableContent({ ...offer, eligibility: [] }), base);
  });
});
