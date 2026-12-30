import { isIntermediary, pageHostname, validHostname } from './hostnames.ts';

export interface IndexableRule {
  hostname: string;
  includeSubdomains: boolean;
  relationship: 'merchant' | 'direct_platform_benefit';
}

export interface IndexableOffer {
  id: string;
  matching: readonly IndexableRule[];
}

export interface HostMatch {
  platformId: string;
  offerId: string;
}

interface Entry {
  platformId: string;
  offerId: string;
  includeSubdomains: boolean;
}

/**
 * Unified host index over all enabled platforms. Lookup is O(labels): the visited hostname and each
 * parent suffix are looked up in one map; subdomain matches only count for rules with includeSubdomains.
 * `www.` is normalised away on both sides.
 */
export class HostIndex {
  readonly #map = new Map<string, Entry[]>();
  #size = 0;

  get size(): number {
    return this.#size;
  }

  add(platformId: string, offers: Iterable<IndexableOffer>): void {
    for (const offer of offers) {
      for (const rule of offer.matching) {
        if (!validHostname(rule.hostname)) continue;
        if (isIntermediary(rule.hostname) && rule.relationship !== 'direct_platform_benefit') continue;
        const host = rule.hostname.startsWith('www.') ? rule.hostname.slice(4) : rule.hostname;
        let list = this.#map.get(host);
        if (!list) {
          list = [];
          this.#map.set(host, list);
        }
        const existing = list.find((entry) => entry.platformId === platformId && entry.offerId === offer.id);
        if (existing) {
          existing.includeSubdomains ||= rule.includeSubdomains;
          continue;
        }
        list.push({ platformId, offerId: offer.id, includeSubdomains: rule.includeSubdomains });
        this.#size += 1;
      }
    }
  }

  /** Matches for a full page URL (http/https only). */
  matchUrl(pageUrl: string): HostMatch[] {
    const host = pageHostname(pageUrl);
    return host ? this.matchHost(host) : [];
  }

  /** Matches for an already normalised hostname. Results are deduplicated, exact matches first. */
  matchHost(hostname: string): HostMatch[] {
    const results: HostMatch[] = [];
    const seen = new Set<string>();
    const labels = hostname.split('.');
    for (let i = 0; i < labels.length - 1; i += 1) {
      const candidate = labels.slice(i).join('.');
      const entries = this.#map.get(candidate);
      if (!entries) continue;
      for (const entry of entries) {
        if (i > 0 && !entry.includeSubdomains) continue;
        const key = `${entry.platformId}\u0000${entry.offerId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        results.push({ platformId: entry.platformId, offerId: entry.offerId });
      }
    }
    return results;
  }
}
