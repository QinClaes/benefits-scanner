import { createHash } from 'node:crypto';
import { type LinkPolicy, translatableContent } from '../src/index.ts';

export const sha = (text: string): string => createHash('sha256').update(text).digest('hex');

export const CERA_LINK: LinkPolicy = {
  kind: 'absolute',
  allowedOrigins: ['https://voordelen.cera.coop', 'https://www.cera.coop', 'https://magazines.cera.coop'],
};
export const BAW_LINK: LinkPolicy = { kind: 'tenant-path', hostTemplate: '{tenant}.benefitsatwork.be' };

type Json = Record<string, unknown>;

export function ceraOffer(overrides: Json = {}): Json {
  const base: Json = {
    id: 'cera:sku:0116a1bd4d105b3f53d5e9184d4257ec',
    merchant: { name: 'Foot Locker', logoUrl: null },
    title: 'Foot Locker: 15% korting',
    benefit: '15% korting',
    summary: 'Sneakers met korting.',
    type: 'discount',
    categories: ['Mode'],
    link: { kind: 'absolute', url: 'https://voordelen.cera.coop/foot-locker-1' },
    matching: [
      { hostname: 'footlocker.be', includeSubdomains: false, relationship: 'merchant', basis: 'reviewed' },
    ],
    redemption: {
      channels: ['in_store'],
      countries: ['BE'],
      steps: [],
      restrictions: ['Alleen in Belgische winkels'],
      expiresOn: null,
    },
    ordering: { startDate: '2026-10-05', endDate: '2026-12-31', timeZone: 'Europe/Brussels' },
    availability: {
      ordering: 'unknown',
      stock: 'unknown',
      verification: 'unconfirmed',
      checkedAt: null,
      reason: 'Catalogus bevestigt geen bestelbaarheid.',
    },
    eligibility: [],
    practical: [{ kind: 'delivery', text: 'E-voucher' }],
    sources: [
      {
        type: 'catalogue',
        url: 'https://voordelen.cera.coop/foot-locker-1',
        checkedAt: '2026-12-27T04:31:10Z',
      },
    ],
    firstSeenAt: '2026-12-03T19:01:41Z',
    ...overrides,
  };
  base.contentHash ??= sha(translatableContent(base as never));
  return base;
}

export function ceraFeed(overrides: Json = {}, offers: Json[] = [ceraOffer()]): Json {
  return {
    schemaVersion: 2,
    platformId: 'cera',
    snapshotId: 'cera-2026-12-27T04:31:10Z-3f2a',
    generatedAt: '2026-12-27T04:35:02Z',
    language: 'nl',
    health: { status: 'healthy', sourceCheckedAt: '2026-12-27T04:31:10Z', coverageGaps: [] },
    offers,
    ...overrides,
  };
}

export function bawOffer(overrides: Json = {}): Json {
  const base: Json = {
    id: 'benefitsatwork:10001',
    merchant: { name: 'Adidas', logoUrl: 'https://cdn.example-cdn.com/logo.png' },
    title: 'Adidas',
    benefit: null,
    summary: null,
    type: 'discount',
    categories: ['Fashion'],
    link: { kind: 'tenant-path', path: '/offer/10001/cat/35' },
    matching: [
      { hostname: 'adidas.be', includeSubdomains: true, relationship: 'merchant', basis: 'scraped' },
    ],
    firstSeenAt: '2026-12-03T19:01:41Z',
    ...overrides,
  };
  base.contentHash ??= sha(translatableContent(base as never));
  return base;
}

export function bawFeed(overrides: Json = {}, offers: Json[] = [bawOffer()]): Json {
  return {
    schemaVersion: 2,
    platformId: 'benefitsatwork',
    snapshotId: 'benefitsatwork-2026-12-27T04:12:00Z-a1b2',
    generatedAt: '2026-12-27T04:12:00Z',
    language: 'nl',
    health: { status: 'healthy', sourceCheckedAt: null, coverageGaps: [] },
    offers,
    ...overrides,
  };
}

export function indexPlatform(overrides: Json = {}): Json {
  return {
    id: 'benefitsatwork',
    adapter: 'tenant-path@1',
    feed: '/v2/platforms/benefitsatwork.json',
    feedSchemaVersion: 2,
    sha256: sha('feed'),
    bytes: 151234,
    offerCount: 977,
    updatedAt: '2026-12-27T04:12:00Z',
    sourceCheckedAt: '2026-12-27T04:05:00Z',
    health: 'healthy',
    translations: {
      fr: { path: '/v2/translations/benefitsatwork.fr.json', sha256: sha('fr'), bytes: 1 },
    },
    minExtensionVersion: '0.1.0',
    ...overrides,
  };
}

export function index(overrides: Json = {}, platforms: Json[] = [indexPlatform()]): Json {
  return { schemaVersion: 2, generatedAt: '2026-12-30T04:40:00Z', platforms, ...overrides };
}

export function overlay(overrides: Json = {}): Json {
  return {
    schemaVersion: 1,
    platformId: 'cera',
    language: 'en',
    sourceSnapshotId: 'cera-2026-12-27T04:31:10Z-3f2a',
    generatedAt: '2026-12-27T05:00:00Z',
    machineTranslated: true,
    model: 'test-model',
    offers: {
      'cera:sku:0116a1bd4d105b3f53d5e9184d4257ec': {
        contentHash: sha('x'),
        title: 'Foot Locker: 15% off',
        restrictions: ['Belgian stores only'],
      },
    },
    ...overrides,
  };
}

export function descriptor(overrides: Json = {}): Json {
  const localized = (text: string) => ({ nl: text, fr: text, en: text, de: text });
  return {
    id: 'cera',
    adapter: 'absolute-link@1',
    kind: 'membership',
    countries: ['BE'],
    name: localized('Cera'),
    description: localized('Ledenvoordelen'),
    accentColor: '#e2001a',
    settings: [],
    link: { kind: 'absolute', allowedOrigins: ['https://voordelen.cera.coop'] },
    sourceLanguage: 'nl',
    ...overrides,
  };
}

export const clone = <T>(value: T): T => structuredClone(value);
