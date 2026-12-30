import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { type PlatformDescriptor, validateDescriptor } from '@benefits-scanner/schema';
import { PLATFORM_DESCRIPTORS } from '../../platforms/index.ts';
import {
  buildOfferUrl,
  isSupportedAdapter,
  linkAllowed,
  missingSettings,
  SUPPORTED_ADAPTERS,
} from '../src/platforms/index.ts';

const descriptors = PLATFORM_DESCRIPTORS.map((d) => validateDescriptor(d));
const byId = (id: string) => descriptors.find((d) => d.id === id) as PlatformDescriptor;
const baw = byId('benefitsatwork');
const cera = byId('cera');
const closed: PlatformDescriptor = { ...cera, link: { kind: 'absolute', allowedOrigins: [] } };

const tenantLink = (path: string) => ({ link: { kind: 'tenant-path' as const, path } });
const absLink = (url: string) => ({ link: { kind: 'absolute' as const, url } });

describe('adapter registry', () => {
  it('supports exactly the two compiled adapters', () => {
    assert.deepEqual([...SUPPORTED_ADAPTERS].sort(), ['absolute-link@1', 'tenant-path@1']);
    assert.equal(isSupportedAdapter('tenant-path@2'), false);
    assert.equal(isSupportedAdapter('__proto__'), false);
  });
});

describe('tenant-path@1', () => {
  it('builds https://<tenant>.benefitsatwork.be<path>', () => {
    assert.deepEqual(buildOfferUrl(baw, tenantLink('/offer/10001/cat/35'), { tenant: 'acme' }), {
      url: 'https://acme.benefitsatwork.be/offer/10001/cat/35',
      needsSettings: false,
    });
  });

  it('keeps query strings on the path', () => {
    assert.equal(
      buildOfferUrl(baw, tenantLink('/offer/1?ref=x'), { tenant: 'acme' }).url,
      'https://acme.benefitsatwork.be/offer/1?ref=x',
    );
  });

  it('asks for settings when the tenant is missing or invalid', () => {
    for (const settings of [
      undefined,
      {},
      { tenant: '' },
      { tenant: 'Acme' },
      { tenant: '-acme' },
      { tenant: 'a.b' },
      { tenant: 'evil.com/' },
      { tenant: 'x'.repeat(64) },
    ]) {
      assert.deepEqual(
        buildOfferUrl(baw, tenantLink('/offer/1'), settings),
        { url: null, needsSettings: true },
        JSON.stringify(settings),
      );
    }
    assert.equal(missingSettings(baw, undefined), true);
    assert.equal(missingSettings(baw, { tenant: 'acme' }), false);
    assert.equal(missingSettings(baw, { tenant: 'ACME' }), true);
    assert.equal(missingSettings(cera, undefined), false);
  });

  it('rejects malicious paths', () => {
    const bad = [
      '//evil.com/x',
      '/\\evil.com',
      'https://evil.com/',
      'javascript:alert(1)',
      '/../admin',
      '/a/%2e%2e/b',
      '/a b',
      '/a\nb',
      '',
      'offer/1',
      `/${'a'.repeat(600)}`,
    ];
    for (const path of bad) {
      assert.deepEqual(
        buildOfferUrl(baw, tenantLink(path), { tenant: 'acme' }),
        { url: null, needsSettings: false },
        path,
      );
    }
  });

  it('refuses an absolute link on a tenant-path platform', () => {
    assert.equal(
      buildOfferUrl(baw, absLink('https://acme.benefitsatwork.be/x'), { tenant: 'acme' }).url,
      null,
    );
  });

  it('linkAllowed only accepts URLs on the tenant origin', () => {
    assert.equal(linkAllowed(baw, 'https://acme.benefitsatwork.be/offer/1', { tenant: 'acme' }), true);
    assert.equal(linkAllowed(baw, 'https://other.benefitsatwork.be/offer/1', { tenant: 'acme' }), false);
    assert.equal(linkAllowed(baw, 'https://acme.benefitsatwork.be.evil.com/', { tenant: 'acme' }), false);
  });
});

describe('absolute-link@1', () => {
  it('accepts https URLs within allowedOrigins', () => {
    assert.deepEqual(buildOfferUrl(cera, absLink('https://voordelen.cera.coop/foot-locker-1'), undefined), {
      url: 'https://voordelen.cera.coop/foot-locker-1',
      needsSettings: false,
    });
  });

  it('rejects other origins, http, credentials, ports and lookalikes', () => {
    const bad = [
      'http://voordelen.cera.coop/x',
      'https://evil.example/x',
      'https://voordelen.cera.coop.evil.example/x',
      'https://user:pw@voordelen.cera.coop/x',
      'https://voordelen.cera.coop:8443/x',
      'javascript:alert(1)',
      'data:text/html,hi',
      'not a url',
    ];
    for (const url of bad) assert.equal(buildOfferUrl(cera, absLink(url), undefined).url, null, url);
  });

  it('never builds a link for platforms without allowed origins', () => {
    assert.equal(buildOfferUrl(closed, absLink('https://www.example.be/x'), undefined).url, null);
    assert.equal(linkAllowed(closed, 'https://www.example.be/x', undefined), false);
  });

  it('refuses a tenant-path link on an absolute platform', () => {
    assert.equal(buildOfferUrl(cera, tenantLink('/x'), undefined).url, null);
  });
});
