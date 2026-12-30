/**
 * Test helper: converts the two legacy v1 feeds into v2 platform feeds. Not production code; it exists to
 * prove that the v2 schema can express everything the legacy feeds carried.
 */
import { createHash } from 'node:crypto';
import { relationshipFor } from '@benefits-scanner/matching';
import {
  type MatchRule,
  type Offer,
  type OfferSource,
  type OfferType,
  type PlatformFeed,
  type Practical,
  parseInstant,
  translatableContent,
} from '../src/index.ts';

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

const contentHash = (offer: Omit<Offer, 'contentHash'>): string => sha256(translatableContent(offer));

const earliest = (instants: readonly string[]): string =>
  instants.reduce((a, b) => ((parseInstant(a) ?? 0) <= (parseInstant(b) ?? 0) ? a : b));

// ------------------------------------------------------------------------------------------------
// Benefits@Work v1 (`{ version: 1, fetchedAt, partnerCount, partners[] }`)

export interface LegacyPartner {
  id: string;
  name: string;
  offerPath: string;
  primaryCategory: string;
  logoUrl: string | null;
  domains: string[];
}

export interface LegacyBenefitsAtWorkFeed {
  version: 1;
  fetchedAt: string;
  partnerCount: number;
  partners: LegacyPartner[];
}

const BAW_TYPES: Record<string, OfferType> = { Vouchers: 'voucher', Tickets: 'ticket', Travel: 'booking' };

export function convertBenefitsAtWork(legacy: LegacyBenefitsAtWorkFeed): PlatformFeed {
  const offers = legacy.partners.map((partner): Offer => {
    const matching: MatchRule[] = [];
    for (const hostname of partner.domains) {
      const relationship = relationshipFor(hostname, partner.name);
      if (relationship === null || matching.some((rule) => rule.hostname === hostname)) continue;
      // v1 matched every domain by suffix, so subdomains stay included.
      matching.push({ hostname, includeSubdomains: true, relationship, basis: 'scraped' });
    }
    const offer: Omit<Offer, 'contentHash'> = {
      id: `benefitsatwork:${partner.id}`,
      merchant: { name: partner.name, logoUrl: partner.logoUrl },
      title: partner.name,
      benefit: null,
      summary: null,
      type: BAW_TYPES[partner.primaryCategory] ?? 'discount',
      categories: partner.primaryCategory ? [partner.primaryCategory] : [],
      link: { kind: 'tenant-path', path: partner.offerPath },
      matching,
      firstSeenAt: legacy.fetchedAt,
    };
    return { ...offer, contentHash: contentHash(offer) };
  });
  return {
    schemaVersion: 2,
    platformId: 'benefitsatwork',
    snapshotId: `benefitsatwork-${legacy.fetchedAt}-${sha256(JSON.stringify(legacy.partners)).slice(0, 12)}`,
    generatedAt: legacy.fetchedAt,
    language: 'nl',
    health: {
      status: offers.length ? 'healthy' : 'empty',
      sourceCheckedAt: legacy.fetchedAt,
      coverageGaps: [],
    },
    offers,
  };
}

// ------------------------------------------------------------------------------------------------
// Cera v1 (`{ schemaVersion: 1, snapshotId, generatedAt, health, offers[] }`)

export interface LegacyCeraSource {
  type: 'catalogue' | 'sitemap' | 'webshop' | 'magazine';
  url: string;
  checkedAt: string;
  edition: string | null;
  page: number | null;
  excerpt: string | null;
}

export interface LegacyCeraOffer {
  id: string;
  title: string;
  merchant: string;
  summary: string;
  language: 'nl' | 'fr' | 'de' | 'en';
  type: OfferType;
  categories: string[];
  aliases: string[];
  matching: {
    hostname: string;
    includeSubdomains: boolean;
    relationship: 'merchant' | 'direct_platform_benefit';
    evidenceUrl: string;
    reason: string;
    registry?: 'merchant_identity';
    mappingVersion?: number;
  }[];
  benefit: string;
  detailUrl: string | null;
  ordering: { startDate: string | null; endDate: string | null; timeZone: 'Europe/Brussels' };
  redemption: {
    channels: ('online' | 'in_store' | 'other' | 'unknown')[];
    countries: string[];
    steps: string[];
    restrictions: string[];
    expiresOn: string | null;
  };
  eligibility: string[];
  practical: { kind: Practical['kind']; field: string; text: string; sourceUrl: string }[];
  availability: {
    ordering: 'open' | 'closed' | 'unknown';
    stock: 'in_stock' | 'sold_out' | 'unknown';
    verification: 'verified' | 'unconfirmed';
    checkedAt: string | null;
    reason: string;
  };
  sources: LegacyCeraSource[];
}

export interface LegacyCeraFeed {
  schemaVersion: 1;
  snapshotId: string;
  generatedAt: string;
  health: { status: 'healthy' | 'degraded'; sourceCheckedAt: string | null; coverageGaps: string[] };
  offers: LegacyCeraOffer[];
}

function ceraSource(source: LegacyCeraSource): OfferSource {
  const result: OfferSource = { type: source.type, url: source.url, checkedAt: source.checkedAt };
  if (source.edition !== null) result.edition = source.edition;
  if (source.page !== null) result.page = source.page;
  return result;
}

export function convertCera(legacy: LegacyCeraFeed): PlatformFeed {
  const offers = legacy.offers.map((entry): Offer => {
    const url = entry.detailUrl ?? entry.sources[0]?.url;
    if (!url) throw new TypeError(`${entry.id}: no link`);
    const offer: Omit<Offer, 'contentHash'> = {
      id: entry.id,
      merchant: { name: entry.merchant, logoUrl: null },
      title: entry.title,
      benefit: entry.benefit,
      summary: entry.summary,
      type: entry.type,
      categories: entry.categories,
      link: { kind: 'absolute', url },
      matching: entry.matching.map((rule) => ({
        hostname: rule.hostname,
        includeSubdomains: rule.includeSubdomains,
        relationship: rule.relationship,
        basis: 'reviewed',
      })),
      redemption: { ...entry.redemption },
      ordering: { ...entry.ordering },
      availability: { ...entry.availability },
      eligibility: entry.eligibility,
      practical: entry.practical.map(({ kind, field, text }) => ({
        kind,
        text,
        variant: field.endsWith('_summary') ? 'summary' : 'description',
      })),
      sources: entry.sources.map(ceraSource),
      firstSeenAt: earliest(entry.sources.map((source) => source.checkedAt)),
    };
    return { ...offer, contentHash: contentHash(offer) };
  });
  const digest = legacy.snapshotId.replace(/^draft:/, '').slice(0, 16);
  return {
    schemaVersion: 2,
    platformId: 'cera',
    snapshotId: `cera-${legacy.generatedAt}-${digest}`,
    generatedAt: legacy.generatedAt,
    language: 'nl',
    health: { ...legacy.health },
    offers,
  };
}
