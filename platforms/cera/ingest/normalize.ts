import type { ScrapedOfferData } from '@benefits-scanner/backend/contract';
import { LIMITS, type OfferSource, type Practical } from '@benefits-scanner/schema';
import type { Observation, Product } from './catalogue.ts';
import { interpretConditions } from './conditions.ts';
import { content } from './content.ts';
import type { Candidate } from './discovery.ts';
import { promotionUrl } from './urls.ts';

export const CONTENT_FIELDS = [
  'terms_and_conditions',
  'delivery_description',
  'location_description',
  'dates_description',
  'dates_summary',
  'delivery_summary',
  'location_summary',
  'display_price',
  'top_display_price',
] as const;
export const DATE_FIELDS = [
  'enabled_from',
  'enabled_until',
  'salable_from',
  'salable_until',
  'voucher_expiration_date',
] as const;
const PRACTICAL_FIELDS = [
  ['dates', 'dates_summary', 'summary'],
  ['dates', 'dates_description', 'description'],
  ['delivery', 'delivery_summary', 'summary'],
  ['delivery', 'delivery_description', 'description'],
  ['location', 'location_summary', 'summary'],
  ['location', 'location_description', 'description'],
] as const;

export const TEXT = Object.freeze({
  productSummary: 'Publiek Cera-product. Raadpleeg de bronvoorwaarden; bestelbaarheid is niet bevestigd.',
  productBenefit: 'Bekijk het voordeel en de voorwaarden bij Cera.',
  productReason:
    'Stockmelding uit publieke productdata; bestelperiode, lidvoorwaarden en verzilvering zijn nog niet volledig gecontroleerd. Geen checkout- of detailpaginaverificatie.',
  referenceSummary:
    'Bronverwijzing gevonden. Titel uit het webadres; inhoud, voorwaarden en beschikbaarheid zijn nog niet bevestigd.',
  referenceBenefit: 'Voorwaarden nog te controleren.',
  referenceReason:
    'Alleen een sitemap- of magazineverwijzing; ontbrekende zoekresultaten bewijzen geen uitverkoop of verlopen aanbod.',
});

type Field = (typeof CONTENT_FIELDS)[number];

/** Cut at a word boundary, marking the cut with an ellipsis. */
export function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > max * 0.8 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

export interface NormalizedProduct {
  sku: string;
  url: string;
  data: ScrapedOfferData;
  /** Hostnames of outbound links per product field (direct-link reviews, AI hints). */
  linkHosts: Record<string, string[]>;
  /** Public product data fingerprint (excludes observation times) for category/search consistency. */
  fingerprint: string;
  quarantined?: string;
  review: { reasons: string[]; conflicts: number };
}

const hostOf = (url: string): string | null => {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
};

/** One public `productView` → offer data. Operational attributes never leave this function. */
export function normalizeProduct(observation: Observation): NormalizedProduct {
  const p: Product = observation.product;
  const { checkedAt } = observation;
  const texts = Object.fromEntries(
    CONTENT_FIELDS.map((name) => [name, content(p.attributes.get(name) ?? '', p.url)]),
  ) as Record<Field, ReturnType<typeof content>>;
  const description = content(p.shortDescription, p.url);
  const name = content(p.name).text;
  const rawDates: Record<string, string> = {};
  for (const field of DATE_FIELDS) {
    const value = p.attributes.get(field);
    if (value) rawDates[field] = value;
  }
  const interpreted = interpretConditions(texts, rawDates);
  const practical: Practical[] = [];
  for (const [kind, field, variant] of PRACTICAL_FIELDS) {
    const text = texts[field].text;
    if (text) practical.push({ kind, text: clip(text, LIMITS.text.practical), variant });
  }
  const benefit = [texts.top_display_price.text, texts.display_price.text].filter(Boolean).join(' ');
  const title = clip(name || p.sku, LIMITS.text.title);
  const data: ScrapedOfferData = {
    merchant: { name: clip(title, LIMITS.text.name), logoUrl: null },
    title,
    benefit: clip(benefit.replace(/\s+/g, ' ') || TEXT.productBenefit, LIMITS.text.benefit),
    summary: clip(description.text, LIMITS.text.summary) || TEXT.productSummary,
    type: interpreted.type,
    categories: [],
    link: { kind: 'absolute', url: p.url },
    redemption: interpreted.redemption,
    ordering: interpreted.ordering,
    availability: {
      ordering: 'unknown',
      stock: p.inStock ? 'in_stock' : 'sold_out',
      verification: 'unconfirmed',
      checkedAt,
      reason: TEXT.productReason,
    },
    eligibility: interpreted.eligibility,
    practical,
    sources: [{ type: 'catalogue', url: p.url, checkedAt }],
  };
  const linkHosts: Record<string, string[]> = {};
  for (const field of CONTENT_FIELDS) {
    const hosts = [...new Set(texts[field].links.map(hostOf).filter((h): h is string => h !== null))];
    if (hosts.length) linkHosts[field] = hosts.sort();
  }
  const reasons = ['catalogue_not_detail_verification', ...interpreted.reviewReasons];
  if (!texts.terms_and_conditions.text) reasons.push('missing_terms');
  const result: NormalizedProduct = {
    sku: p.sku,
    url: p.url,
    data,
    linkHosts,
    fingerprint: JSON.stringify({
      ...data,
      availability: { ...data.availability, checkedAt: null },
      sources: [],
    }),
    review: { reasons, conflicts: interpreted.conflicts.length },
  };
  if (!name) result.quarantined = 'Producttitel is leeg na tekstextractie.';
  else if (name.length > LIMITS.text.title) result.quarantined = 'Producttitel is langer dan toegestaan.';
  return result;
}

/** Title from the promotion slug: strip a trailing 32-hex id, separators become spaces. */
export function titleFromUrl(url: string): string {
  const slug = decodeURIComponent(new URL(url).pathname.split('/').at(-1) ?? '');
  const title = slug
    .replace(/_[a-f\d]{32}$/i, '')
    .replace(/[-_]+/g, ' ')
    .trim();
  return clip(title || slug, LIMITS.text.title);
}

/** A sitemap/magazine reference without public product data. */
export function referenceData(url: string, sources: OfferSource[]): ScrapedOfferData {
  if (promotionUrl(url) !== url) throw new TypeError('Invalid reference URL');
  const title = titleFromUrl(url);
  return {
    merchant: { name: clip(title, LIMITS.text.name), logoUrl: null },
    title,
    benefit: TEXT.referenceBenefit,
    summary: TEXT.referenceSummary,
    type: 'other',
    categories: [],
    link: { kind: 'absolute', url },
    redemption: { channels: ['unknown'], countries: [], steps: [], restrictions: [], expiresOn: null },
    ordering: { startDate: null, endDate: null, timeZone: 'Europe/Brussels' },
    availability: {
      ordering: 'unknown',
      stock: 'unknown',
      verification: 'unconfirmed',
      checkedAt: null,
      reason: TEXT.referenceReason,
    },
    eligibility: [],
    sources,
  };
}

export const MAX_SOURCES = 30;

export const sourceKey = (s: OfferSource): string => `${s.type}:${s.url}:${s.page ?? ''}`;

/** Union of sources keyed by type/url/page, keeping the newest observation; > 30 is a review case. */
export function combineSources(...lists: readonly (readonly OfferSource[])[]): OfferSource[] {
  const combined = new Map<string, OfferSource>();
  for (const source of lists.flat()) {
    const key = sourceKey(source);
    const prior = combined.get(key);
    if (!prior || prior.checkedAt < source.checkedAt) combined.set(key, source);
  }
  if (combined.size > MAX_SOURCES) throw new RangeError('Offer source limit requires review');
  return [...combined.values()].sort((a, b) => sourceKey(a).localeCompare(sourceKey(b)));
}

export const candidateSource = (candidate: Candidate): OfferSource => {
  const { type, url, checkedAt, edition, page } = candidate.source;
  const source: OfferSource = { type, url, checkedAt };
  if (edition !== undefined) source.edition = edition;
  if (page !== undefined) source.page = page;
  return source;
};
