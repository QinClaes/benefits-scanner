/** Offer → OfferView (display model): overlay application, link building, honest availability state. */
import {
  type Availability,
  brusselsDate,
  type Offer,
  type OrderingWindow,
  parseInstant,
  type TranslationOverlay,
} from '@benefits-scanner/schema';
import { buildOfferUrl } from '../platforms/index.ts';
import type { OfferView, PlatformGroup, Settings } from '../shared/messages.ts';
import type { Catalog } from './host-index.ts';

export const VERIFIED_FRESH_MS = 48 * 60 * 60 * 1000;
/** Tolerated clock skew for checkedAt timestamps slightly in the future. */
const FUTURE_SKEW_MS = 5 * 60 * 1000;

export type AvailabilityState = OfferView['availabilityState'];

/**
 * Derive the wording state. Negative facts (sold out, closed, not yet open, ordering window) are shown as
 * such; "orderable" only with a verified check younger than 48 h, ordering open and stock not sold out.
 * Without an availability block and without window facts the offer is merely "listed".
 */
export function availabilityState(
  availability: Availability | undefined | null,
  ordering: OrderingWindow | undefined | null,
  now: number,
): AvailabilityState {
  const today = brusselsDate(now);
  if (ordering?.endDate && ordering.endDate < today) return 'closed';
  if (ordering?.startDate && ordering.startDate > today) return 'not_yet_open';
  if (!availability) return 'listed';
  if (availability.stock === 'sold_out') return 'sold_out';
  if (availability.ordering === 'closed') return 'closed';
  const checked = availability.checkedAt ? parseInstant(availability.checkedAt) : null;
  const fresh = checked !== null && checked <= now + FUTURE_SKEW_MS && now - checked < VERIFIED_FRESH_MS;
  if (availability.verification === 'verified' && fresh && availability.ordering === 'open')
    return 'orderable';
  return 'unconfirmed';
}

export interface ViewContext {
  settings: Settings;
  saved: ReadonlySet<string>;
  now: number;
}

function applyOverlay(offer: Offer, overlay: TranslationOverlay | null) {
  const entry = overlay?.offers[offer.id];
  const practical = (offer.practical ?? []).map((p) => p.text);
  const base = {
    title: offer.title,
    benefit: offer.benefit,
    summary: offer.summary,
    restrictions: offer.redemption?.restrictions ?? [],
    steps: offer.redemption?.steps ?? [],
    eligibility: offer.eligibility ?? [],
    practical,
  };
  if (!entry || entry.contentHash !== offer.contentHash) return { ...base, translated: false };
  // Whole fields only: a translated list replaces the original list only when it has the same shape.
  const sameLength = (a: readonly string[] | undefined, b: readonly string[]) => !!a && a.length === b.length;
  return {
    title: entry.title ?? base.title,
    benefit: base.benefit === null ? null : (entry.benefit ?? base.benefit),
    summary: base.summary === null ? null : (entry.summary ?? base.summary),
    restrictions: sameLength(entry.restrictions, base.restrictions)
      ? (entry.restrictions as string[])
      : base.restrictions,
    steps: sameLength(entry.steps, base.steps) ? (entry.steps as string[]) : base.steps,
    eligibility: sameLength(entry.eligibility, base.eligibility)
      ? (entry.eligibility as string[])
      : base.eligibility,
    practical: sameLength(entry.practical, base.practical) ? (entry.practical as string[]) : base.practical,
    translated: true,
  };
}

export function toOfferView(
  catalog: Catalog,
  platformId: string,
  offer: Offer,
  ctx: ViewContext,
): OfferView | null {
  const platform = catalog.platforms.get(platformId);
  if (!platform) return null;
  const text = applyOverlay(offer, platform.overlay);
  const link = buildOfferUrl(platform.descriptor, offer, ctx.settings.platformSettings[platformId]);
  return {
    id: offer.id,
    platformId,
    merchantName: offer.merchant.name,
    logoUrl: offer.merchant.logoUrl,
    title: text.title,
    benefit: text.benefit,
    summary: text.summary,
    categories: [...offer.categories],
    type: offer.type,
    url: link.url,
    needsSettings: link.needsSettings,
    availability: offer.availability ?? null,
    availabilityState: availabilityState(offer.availability, offer.ordering, ctx.now),
    ordering: offer.ordering ?? null,
    redemption: offer.redemption
      ? { ...offer.redemption, restrictions: text.restrictions, steps: text.steps }
      : null,
    eligibility: text.eligibility,
    practical: text.practical,
    translated: text.translated,
    original: text.translated ? { title: offer.title, benefit: offer.benefit, summary: offer.summary } : null,
    saved: ctx.saved.has(offer.id),
  };
}

const collator = new Intl.Collator('nl', { sensitivity: 'base', numeric: true });

/** Positive availability first, then by title. */
export function compareViews(a: OfferView, b: OfferView): number {
  const rank = (v: OfferView) => (v.availabilityState === 'orderable' ? 0 : 1);
  return rank(a) - rank(b) || collator.compare(a.title, b.title) || a.id.localeCompare(b.id);
}

/** Group offer refs by platform in bundled display order; optionally keep the given order within groups. */
export function groupViews(
  catalog: Catalog,
  refs: ReadonlyArray<{ platformId: string; offerId: string }>,
  ctx: ViewContext,
  options: { sort?: boolean } = {},
): PlatformGroup[] {
  const byPlatform = new Map<string, OfferView[]>();
  for (const ref of refs) {
    const found = catalog.offers.get(ref.offerId);
    if (!found || found.platformId !== ref.platformId) continue;
    const view = toOfferView(catalog, ref.platformId, found.offer, ctx);
    if (!view) continue;
    const list = byPlatform.get(ref.platformId) ?? [];
    list.push(view);
    byPlatform.set(ref.platformId, list);
  }
  const groups: PlatformGroup[] = [];
  for (const platformId of catalog.platforms.keys()) {
    const offers = byPlatform.get(platformId);
    if (!offers?.length) continue;
    if (options.sort !== false) offers.sort(compareViews);
    groups.push({ platformId, offers });
  }
  return groups;
}

// ---------------------------------------------------------------------------------------------
// Search

export const SEARCH_DEFAULT_LIMIT = 50;
export const SEARCH_MAX_LIMIT = 200;

export function foldText(value: string): string {
  return value
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase();
}

export interface SearchResult {
  groups: PlatformGroup[];
  total: number;
}

export function search(
  catalog: Catalog,
  query: string,
  ctx: ViewContext,
  options: { platformIds?: readonly string[]; limit?: number } = {},
): SearchResult {
  const tokens = foldText(query)
    .split(/[\s,;]+/)
    .filter(Boolean);
  if (tokens.length === 0) return { groups: [], total: 0 };
  const allowed = options.platformIds?.length ? new Set(options.platformIds) : null;
  const limit = Math.min(Math.max(options.limit ?? SEARCH_DEFAULT_LIMIT, 1), SEARCH_MAX_LIMIT);
  const hits: Array<{ platformId: string; offerId: string; score: number; title: string }> = [];
  for (const [platformId, platform] of catalog.platforms) {
    if (allowed && !allowed.has(platformId)) continue;
    for (const offer of platform.offers) {
      const entry = platform.overlay?.offers[offer.id];
      const translated = entry && entry.contentHash === offer.contentHash ? entry : null;
      const merchant = foldText(offer.merchant.name);
      const haystack = foldText(
        [
          offer.merchant.name,
          offer.title,
          offer.benefit ?? '',
          ...offer.categories,
          translated?.title ?? '',
          translated?.benefit ?? '',
        ].join('\n'),
      );
      if (!tokens.every((token) => haystack.includes(token))) continue;
      const first = tokens[0] as string;
      const score = merchant.startsWith(first) ? 0 : merchant.includes(first) ? 1 : 2;
      hits.push({ platformId, offerId: offer.id, score, title: translated?.title ?? offer.title });
    }
  }
  hits.sort((a, b) => a.score - b.score || collator.compare(a.title, b.title));
  return { groups: groupViews(catalog, hits.slice(0, limit), ctx, { sort: false }), total: hits.length };
}
