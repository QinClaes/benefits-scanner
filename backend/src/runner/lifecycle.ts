/**
 * Offer lifecycle (docs/database.md § Lifecycle rules) and diff vs the previous state. Pure: takes the
 * stored offers and this run's observations, returns the next stored state. Only called for runs that
 * passed validation and guards; failed/refused runs never reach this.
 */
import type { StoredOffer } from '../db/offers.ts';

export const REMOVE_AFTER_MISSES = 2;

/** One accepted observation of this run (validated, not quarantined). */
export interface Observation {
  localId: string;
  /** Fields that change with the observation (data, hashes, domains, curated, adapter state). */
  next: Pick<
    StoredOffer,
    'id' | 'data' | 'dataHash' | 'contentHash' | 'inputHash' | 'scrapedDomains' | 'curated' | 'adapterState'
  >;
}

export interface LifecycleInput {
  platformId: string;
  stored: ReadonlyMap<string, StoredOffer>;
  observed: readonly Observation[];
  /** localId → reason; offers the adapter saw but quarantined. Existing rows count as seen, not published. */
  quarantined: ReadonlyMap<string, string>;
  partial: boolean;
  at: string;
}

export interface LifecycleDiff {
  added: string[];
  removed: string[];
  changed: string[];
  /** Active but not observed in this run (missed_runs incremented). */
  missed: string[];
}

export interface LifecycleResult {
  offers: Map<string, StoredOffer>;
  diff: LifecycleDiff;
}

const isPublished = (offer: StoredOffer | undefined): boolean =>
  !!offer && offer.state === 'active' && offer.quarantined === null;

export function applyLifecycle(input: LifecycleInput): LifecycleResult {
  const offers = new Map<string, StoredOffer>();
  for (const [localId, offer] of input.stored) offers.set(localId, { ...offer });
  const seen = new Set<string>();

  for (const observation of input.observed) {
    seen.add(observation.localId);
    const previous = offers.get(observation.localId);
    if (previous) {
      offers.set(observation.localId, {
        ...previous,
        ...observation.next,
        quarantined: null,
        lastSeenAt: input.at,
        missedRuns: 0,
        state: 'active',
        removedAt: null,
      });
    } else {
      offers.set(observation.localId, {
        platformId: input.platformId,
        localId: observation.localId,
        ...observation.next,
        aiInputHash: null,
        aiDomains: [],
        quarantined: null,
        firstSeenAt: input.at,
        lastSeenAt: input.at,
        missedRuns: 0,
        state: 'active',
        removedAt: null,
      });
    }
  }

  for (const [localId, reason] of input.quarantined) {
    if (seen.has(localId)) continue;
    const previous = offers.get(localId);
    if (!previous) continue;
    seen.add(localId);
    offers.set(localId, { ...previous, quarantined: reason, lastSeenAt: input.at, missedRuns: 0 });
  }

  const missed: string[] = [];
  if (!input.partial) {
    for (const [localId, offer] of offers) {
      if (seen.has(localId) || offer.state !== 'active') continue;
      const missedRuns = offer.missedRuns + 1;
      missed.push(localId);
      offers.set(
        localId,
        missedRuns >= REMOVE_AFTER_MISSES
          ? { ...offer, missedRuns, state: 'removed', removedAt: input.at }
          : { ...offer, missedRuns },
      );
    }
  }

  const diff: LifecycleDiff = { added: [], removed: [], changed: [], missed: missed.sort() };
  for (const [localId, offer] of offers) {
    const before = input.stored.get(localId);
    const wasPublished = isPublished(before);
    const nowPublished = isPublished(offer);
    if (!wasPublished && nowPublished) diff.added.push(localId);
    else if (wasPublished && !nowPublished) diff.removed.push(localId);
    else if (wasPublished && nowPublished && before?.dataHash !== offer.dataHash) diff.changed.push(localId);
  }
  diff.added.sort();
  diff.removed.sort();
  diff.changed.sort();
  return { offers, diff };
}

/** Offers that go into the feed. */
export function publishedOffers(offers: ReadonlyMap<string, StoredOffer>): StoredOffer[] {
  return [...offers.values()].filter(isPublished).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}
