import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  LIMITS,
  parseIndex,
  parseOverlay,
  validateDescriptor,
  validateIndex,
  validateOverlay,
} from '../src/index.ts';
import { descriptor, index, indexPlatform, overlay } from './helpers.ts';

describe('validateIndex', () => {
  it('accepts a valid index', () => {
    const result = validateIndex(index());
    assert.equal(result.platforms.length, 1);
    assert.equal(result.platforms[0]?.translations.fr?.bytes, 1);
    assert.equal(result.platforms[0]?.translations.en, undefined);
  });

  it('tolerates unknown adapters (filtered by the client)', () => {
    assert.equal(
      validateIndex(index({}, [indexPlatform({ adapter: 'future@3' })])).platforms[0]?.adapter,
      'future@3',
    );
  });

  it('accepts an empty platform list and null sourceCheckedAt', () => {
    assert.deepEqual(validateIndex(index({}, [])).platforms, []);
    assert.equal(
      validateIndex(index({}, [indexPlatform({ sourceCheckedAt: null })])).platforms[0]?.sourceCheckedAt,
      null,
    );
  });

  it('rejects bad versions and duplicate platforms', () => {
    assert.throws(() => validateIndex(index({ schemaVersion: 1 })), /schemaVersion/);
    assert.throws(() => validateIndex(index({}, [indexPlatform(), indexPlatform()])), /duplicate platform/);
    assert.throws(
      () => validateIndex(index({}, [indexPlatform({ feedSchemaVersion: 3 })])),
      /feedSchemaVersion/,
    );
  });

  it('only allows the canonical relative feed path', () => {
    for (const feed of [
      'https://evil.com/v2/platforms/benefitsatwork.json',
      '//evil.com/v2/platforms/benefitsatwork.json',
      '/v2/platforms/cera.json',
      '/v2/platforms/../benefitsatwork.json',
      'v2/platforms/benefitsatwork.json',
    ]) {
      assert.throws(() => validateIndex(index({}, [indexPlatform({ feed })])), /feed/, feed);
    }
  });

  it('validates translation refs', () => {
    const t = (path: string) => ({ fr: { path, sha256: 'a'.repeat(64), bytes: 10 } });
    assert.throws(
      () => validateIndex(index({}, [indexPlatform({ translations: t('/v2/translations/cera.fr.json') })])),
      /mismatch/,
    );
    assert.throws(
      () => validateIndex(index({}, [indexPlatform({ translations: t('https://evil.com/x.json') })])),
      /path/,
    );
    const ignored = validateIndex(index({}, [indexPlatform({ translations: { nl: t('/x').fr } })]));
    assert.deepEqual(ignored.platforms[0]?.translations, {});
  });

  it('validates numbers, hashes, versions and health', () => {
    const bad: Record<string, unknown>[] = [
      { sha256: 'xyz' },
      { bytes: 0 },
      { bytes: LIMITS.feedBytes + 1 },
      { bytes: 1.5 },
      { offerCount: -1 },
      { offerCount: LIMITS.offersPerFeed + 1 },
      { minExtensionVersion: '1.0' },
      { minExtensionVersion: 'v1.0.0' },
      { health: 'unknown' },
      { updatedAt: '2026-12-27T04:12:00' },
      { id: 'Bad_Id' },
    ];
    for (const overrides of bad) {
      assert.throws(() => validateIndex(index({}, [indexPlatform(overrides)])), JSON.stringify(overrides));
    }
  });

  it('caps the number of platforms', () => {
    const platforms = Array.from({ length: LIMITS.platformsPerIndex + 1 }, () => ({}));
    assert.throws(() => validateIndex(index({}, platforms)), /at most/);
  });
});

describe('parseIndex', () => {
  it('parses and enforces the 256 KiB cap', () => {
    assert.equal(parseIndex(JSON.stringify(index())).platforms.length, 1);
    const big = JSON.stringify(index({ padding: 'x'.repeat(LIMITS.indexBytes) }));
    assert.throws(() => parseIndex(big), /exceeds 262144 bytes/);
    assert.throws(() => parseIndex('not json'), /invalid JSON/);
  });
});

describe('validateOverlay', () => {
  it('accepts a valid overlay', () => {
    const result = validateOverlay(overlay());
    const entry = result.offers['cera:sku:0116a1bd4d105b3f53d5e9184d4257ec'];
    assert.equal(entry?.title, 'Foot Locker: 15% off');
    assert.deepEqual(entry?.restrictions, ['Belgian stores only']);
    assert.equal(entry?.summary, undefined);
  });

  it('uses a prototype-less record for offers', () => {
    const result = validateOverlay(overlay());
    assert.equal(Object.getPrototypeOf(result.offers), null);
  });

  it('rejects invalid overlays', () => {
    assert.throws(() => validateOverlay(overlay({ schemaVersion: 2 })), /schemaVersion/);
    assert.throws(() => validateOverlay(overlay({ machineTranslated: false })), /machineTranslated/);
    assert.throws(() => validateOverlay(overlay({ language: 'nl' })), /language/);
    assert.throws(() => validateOverlay(overlay({ model: '' })), /model/);
    assert.throws(
      () => validateOverlay(overlay({ offers: { 'bad id': { contentHash: 'a'.repeat(64) } } })),
      /invalid offer id/,
    );
    assert.throws(
      () => validateOverlay(overlay({ offers: { 'cera:1x': { contentHash: 'nope' } } })),
      /contentHash/,
    );
    assert.throws(() => validateOverlay(overlay({ offers: [] })), /offers/);
  });

  it('parseOverlay enforces the byte cap', () => {
    assert.throws(
      () => parseOverlay(JSON.stringify(overlay({ pad: 'x'.repeat(LIMITS.overlayBytes) }))),
      /exceeds/,
    );
    assert.equal(parseOverlay(JSON.stringify(overlay())).language, 'en');
  });
});

describe('validateDescriptor', () => {
  const tenantSetting = {
    key: 'tenant',
    type: 'subdomain',
    required: true,
    pattern: '^[a-z0-9][a-z0-9-]*$',
    maxLength: 63,
    label: { nl: 'a', fr: 'a', en: 'a', de: 'a' },
    help: { nl: 'b', fr: 'b', en: 'b', de: 'b' },
  };
  const tenant = (overrides: Record<string, unknown> = {}) =>
    descriptor({
      id: 'benefitsatwork',
      adapter: 'tenant-path@1',
      kind: 'employer',
      settings: [tenantSetting],
      link: { kind: 'tenant-path', hostTemplate: '{tenant}.benefitsatwork.be' },
      ...overrides,
    });

  it('accepts absolute and tenant-path descriptors', () => {
    assert.equal(validateDescriptor(descriptor()).link.kind, 'absolute');
    assert.equal(validateDescriptor(tenant()).link.kind, 'tenant-path');
    assert.equal(validateDescriptor(descriptor({ logo: 'logo.svg' })).logo, 'logo.svg');
  });

  it('requires adapter and link kind to agree', () => {
    assert.throws(
      () => validateDescriptor(descriptor({ adapter: 'tenant-path@1' })),
      /does not match adapter/,
    );
    assert.throws(() => validateDescriptor(tenant({ adapter: 'absolute-link@1' })), /does not match adapter/);
    assert.throws(() => validateDescriptor(descriptor({ adapter: 'other@1' })), /adapter/);
  });

  it('requires a tenant setting for tenant-path platforms', () => {
    assert.throws(() => validateDescriptor(tenant({ settings: [] })), /tenant/);
    assert.throws(
      () => validateDescriptor(tenant({ settings: [{ ...tenantSetting, required: false }] })),
      /tenant/,
    );
  });

  it('validates settings', () => {
    const s = (overrides: Record<string, unknown>) =>
      tenant({ settings: [{ ...tenantSetting, ...overrides }] });
    assert.throws(() => validateDescriptor(s({ pattern: '[a-z]+' })), /anchored/);
    assert.throws(() => validateDescriptor(s({ pattern: '^[a-z$' })), /invalid regular expression/);
    assert.throws(() => validateDescriptor(s({ key: 'Tenant' })), /key/);
    assert.throws(() => validateDescriptor(s({ type: 'text' })), /type/);
    assert.throws(() => validateDescriptor(s({ maxLength: 0 })), /maxLength/);
    assert.throws(() => validateDescriptor(s({ label: { nl: 'a', fr: 'a', en: 'a' } })), /label\.de/);
  });

  it('validates host templates and allowed origins', () => {
    for (const hostTemplate of [
      'evil.com',
      '{tenant}',
      'x.{tenant}.be',
      '{tenant}.Benefits.be',
      '{tenant}.be/x',
    ]) {
      assert.throws(
        () => validateDescriptor(tenant({ link: { kind: 'tenant-path', hostTemplate } })),
        /hostTemplate/,
        hostTemplate,
      );
    }
    for (const origin of [
      'http://cera.coop',
      'https://cera.coop/',
      'https://cera.coop/x',
      'https://cera.coop:8443',
    ]) {
      assert.throws(
        () => validateDescriptor(descriptor({ link: { kind: 'absolute', allowedOrigins: [origin] } })),
        /origin/,
        origin,
      );
    }
    assert.doesNotThrow(() =>
      validateDescriptor(descriptor({ link: { kind: 'absolute', allowedOrigins: [] } })),
    );
  });

  it('validates the remaining fields', () => {
    const bad: Record<string, unknown>[] = [
      { id: 'Cera' },
      { kind: 'bank' },
      { countries: ['be'] },
      { accentColor: 'red' },
      { accentColor: '#fff' },
      { logo: '../logo.svg' },
      { logo: 'logo.gif' },
      { sourceLanguage: 'fr' },
      { name: { nl: 'x' } },
      { description: { nl: '', fr: 'x', en: 'x', de: 'x' } },
    ];
    for (const overrides of bad) {
      assert.throws(() => validateDescriptor(descriptor(overrides)), JSON.stringify(overrides));
    }
  });
});
