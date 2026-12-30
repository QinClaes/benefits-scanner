export const UI_LANGUAGES = ['nl', 'fr', 'en', 'de'] as const;
export type UiLanguage = (typeof UI_LANGUAGES)[number];
export const TRANSLATION_LANGUAGES = ['fr', 'en', 'de'] as const;
export type TranslationLanguage = (typeof TRANSLATION_LANGUAGES)[number];

export type Localized = Record<UiLanguage, string>;

export const ADAPTERS = ['tenant-path@1', 'absolute-link@1'] as const;
export type AdapterId = (typeof ADAPTERS)[number];

export const PLATFORM_KINDS = ['employer', 'membership', 'energy', 'other'] as const;
export type PlatformKind = (typeof PLATFORM_KINDS)[number];

export const HEALTH = ['healthy', 'degraded', 'stale', 'empty'] as const;
export type IndexHealth = (typeof HEALTH)[number];
export const FEED_HEALTH = ['healthy', 'degraded', 'empty'] as const;
export type FeedHealth = (typeof FEED_HEALTH)[number];

export const OFFER_TYPES = [
  'voucher',
  'discount',
  'ticket',
  'product',
  'booking',
  'competition',
  'service',
  'other',
] as const;
export type OfferType = (typeof OFFER_TYPES)[number];

export const MATCH_BASES = ['scraped', 'manual', 'reviewed', 'ai_verified'] as const;
export type MatchBasis = (typeof MATCH_BASES)[number];
export const RELATIONSHIPS = ['merchant', 'direct_platform_benefit'] as const;
export type Relationship = (typeof RELATIONSHIPS)[number];

export const CHANNELS = ['online', 'in_store', 'other', 'unknown'] as const;
export type Channel = (typeof CHANNELS)[number];
export const PRACTICAL_KINDS = ['dates', 'delivery', 'location'] as const;
export type PracticalKind = (typeof PRACTICAL_KINDS)[number];
export const SOURCE_TYPES = ['catalogue', 'sitemap', 'webshop', 'magazine', 'portal'] as const;
export type SourceType = (typeof SOURCE_TYPES)[number];

export interface PlatformSetting {
  key: string;
  type: 'subdomain';
  required: boolean;
  pattern: string;
  maxLength: number;
  label: Localized;
  help: Localized;
}

export type LinkPolicy =
  { kind: 'tenant-path'; hostTemplate: string } | { kind: 'absolute'; allowedOrigins: string[] };

export interface PlatformDescriptor {
  id: string;
  adapter: AdapterId;
  kind: PlatformKind;
  countries: string[];
  name: Localized;
  description: Localized;
  accentColor: string;
  logo?: string;
  settings: PlatformSetting[];
  link: LinkPolicy;
  sourceLanguage: 'nl';
}

export interface TranslationRef {
  path: string;
  sha256: string;
  bytes: number;
}

export interface IndexPlatform {
  id: string;
  adapter: AdapterId;
  feed: string;
  feedSchemaVersion: 2;
  sha256: string;
  bytes: number;
  offerCount: number;
  updatedAt: string;
  sourceCheckedAt: string | null;
  health: IndexHealth;
  translations: Partial<Record<TranslationLanguage, TranslationRef>>;
  minExtensionVersion: string;
}

export interface FeedIndex {
  schemaVersion: 2;
  generatedAt: string;
  platforms: IndexPlatform[];
}

export interface MatchRule {
  hostname: string;
  includeSubdomains: boolean;
  relationship: Relationship;
  basis: MatchBasis;
}

export type OfferLink = { kind: 'absolute'; url: string } | { kind: 'tenant-path'; path: string };

export interface Redemption {
  channels: Channel[];
  countries: string[];
  steps: string[];
  restrictions: string[];
  expiresOn: string | null;
}

export interface OrderingWindow {
  startDate: string | null;
  endDate: string | null;
  timeZone: 'Europe/Brussels';
}

export interface Availability {
  ordering: 'open' | 'closed' | 'unknown';
  stock: 'in_stock' | 'sold_out' | 'unknown';
  verification: 'verified' | 'unconfirmed';
  checkedAt: string | null;
  reason: string;
}

export const PRACTICAL_VARIANTS = ['summary', 'description'] as const;
export type PracticalVariant = (typeof PRACTICAL_VARIANTS)[number];

export interface Practical {
  kind: PracticalKind;
  text: string;
  /** Short source mention vs full source text of the same kind (optional, additive). */
  variant?: PracticalVariant;
}

export interface OfferSource {
  type: SourceType;
  url: string;
  checkedAt: string;
  edition?: string;
  page?: number;
}

export interface Offer {
  id: string;
  merchant: { name: string; logoUrl: string | null };
  title: string;
  benefit: string | null;
  summary: string | null;
  type: OfferType;
  categories: string[];
  link: OfferLink;
  matching: MatchRule[];
  redemption?: Redemption;
  ordering?: OrderingWindow;
  availability?: Availability;
  eligibility?: string[];
  practical?: Practical[];
  sources?: OfferSource[];
  firstSeenAt: string;
  contentHash: string;
}

export interface PlatformFeed {
  schemaVersion: 2;
  platformId: string;
  snapshotId: string;
  generatedAt: string;
  language: 'nl';
  health: { status: FeedHealth; sourceCheckedAt: string | null; coverageGaps: string[] };
  offers: Offer[];
}

export interface TranslatedOffer {
  contentHash: string;
  title?: string;
  benefit?: string;
  summary?: string;
  restrictions?: string[];
  steps?: string[];
  eligibility?: string[];
  practical?: string[];
}

export interface TranslationOverlay {
  schemaVersion: 1;
  platformId: string;
  language: TranslationLanguage;
  sourceSnapshotId: string;
  generatedAt: string;
  machineTranslated: true;
  model: string;
  offers: Record<string, TranslatedOffer>;
}
