/** Incremental detail fetching: card fingerprints and per-offer adapter state. Pure. */
import type { PreviousOffer } from '@benefits-scanner/backend/contract';

/** Bump when parseDetail/extractDomains change so every detail page is fetched again once. */
export const DETAIL_VERSION = 1;
export const DETAIL_MAX_AGE_DAYS = 28;

export interface OfferState {
  /** name + path + logo of the overview card the detail was fetched for. */
  fingerprint: string;
  /** Last successful detail fetch (ISO), null when never fetched. */
  detailFetchedAt: string | null;
  detailVersion: number;
  /** The last detail fetch failed; fetch again next run. */
  detailError: boolean;
  /** Voucher wording seen on the detail page (gift card / e-voucher / cadeaubon). */
  voucher: boolean;
  aiHints: string[];
}

export function fingerprintOf(card: { name: string | null; path: string; logoUrl: string | null }): string {
  return JSON.stringify([card.name ?? '', card.path, card.logoUrl ?? '']);
}

export function readState(previous: PreviousOffer | undefined): OfferState | null {
  const raw = previous?.adapterState;
  if (!raw || typeof raw.fingerprint !== 'string') return null;
  return {
    fingerprint: raw.fingerprint,
    detailFetchedAt: typeof raw.detailFetchedAt === 'string' ? raw.detailFetchedAt : null,
    detailVersion: typeof raw.detailVersion === 'number' ? raw.detailVersion : 0,
    detailError: raw.detailError === true,
    voucher: raw.voucher === true,
    aiHints: Array.isArray(raw.aiHints) ? raw.aiHints.filter((h): h is string => typeof h === 'string') : [],
  };
}

export type DetailReason = 'new' | 'changed' | 'stale' | 'retry' | null;

/** Why the detail page must be fetched again, or null when the stored observation can be reused. */
export function detailReason(state: OfferState | null, fingerprint: string, now: Date): DetailReason {
  if (!state || state.detailFetchedAt === null) return state ? 'retry' : 'new';
  if (state.fingerprint !== fingerprint) return 'changed';
  if (state.detailError || state.detailVersion !== DETAIL_VERSION) return 'retry';
  const fetched = Date.parse(state.detailFetchedAt);
  if (!Number.isFinite(fetched)) return 'retry';
  return now.getTime() - fetched > DETAIL_MAX_AGE_DAYS * 86_400_000 ? 'stale' : null;
}

const PRIORITY: Record<Exclude<DetailReason, null>, number> = { new: 0, changed: 1, retry: 2, stale: 3 };

/** Order for a limited request budget: new, changed, retry, then the oldest stale observations. */
export function compareDetailNeed(
  a: { reason: Exclude<DetailReason, null>; fetchedAt: string | null },
  b: { reason: Exclude<DetailReason, null>; fetchedAt: string | null },
): number {
  const diff = PRIORITY[a.reason] - PRIORITY[b.reason];
  if (diff !== 0) return diff;
  return (a.fetchedAt ?? '').localeCompare(b.fetchedAt ?? '');
}
