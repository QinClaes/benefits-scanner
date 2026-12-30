/**
 * Matching-rule merge (docs/architecture.md § Merge order):
 * curated replace wins (incl. [] = suppress); otherwise scraped → curated add → ai_verified.
 * Then normalise, resolve relationship (intermediaries only as direct_platform_benefit), drop platform-own
 * hosts, dedupe (first source wins) and cap.
 */
import { normalizeHostname, relationshipFor, within } from '@benefits-scanner/matching';
import { LIMITS, type MatchBasis, type MatchRule, type Relationship } from '@benefits-scanner/schema';
import type { VerifiedDomain } from '../ai-contract.ts';
import type { DomainCandidate, ScrapedOffer } from '../contract.ts';

/** Hosts of the benefit platforms themselves: a toast there is meaningless. */
export const PLATFORM_OWN_HOSTS: readonly string[] = Object.freeze([
  'benefitsatwork.be',
  'mitarbeiterangebote.de',
  'cera.coop',
]);

export interface MergeInput {
  merchantName: string;
  scraped: readonly DomainCandidate[];
  curated: ScrapedOffer['curated'] | null | undefined;
  ai: readonly VerifiedDomain[];
  platformHosts: readonly string[];
  maxRules?: number;
}

interface Candidate {
  hostname: string;
  includeSubdomains: boolean;
  relationship?: Relationship | undefined;
  basis: MatchBasis;
}

/** Hostnames of origins (https://a.b.c → a.b.c), normalised; invalid entries are skipped. */
export function platformHostsFor(origins: readonly string[]): string[] {
  const hosts = new Set<string>(PLATFORM_OWN_HOSTS);
  for (const origin of origins) {
    let host: string | null = null;
    try {
      host = new URL(origin).hostname.toLowerCase();
    } catch {
      host = null;
    }
    if (host) hosts.add(host.startsWith('www.') ? host.slice(4) : host);
  }
  return [...hosts].sort();
}

export function isPlatformHost(hostname: string, platformHosts: readonly string[]): boolean {
  return platformHosts.some((host) => within(hostname, host));
}

export function mergeMatching(input: MergeInput): MatchRule[] {
  const candidates: Candidate[] = [];
  const curated = input.curated;
  if (curated?.mode === 'replace') {
    for (const domain of curated.domains) candidates.push({ ...domain, basis: curated.basis });
  } else {
    for (const domain of input.scraped) candidates.push({ ...domain, basis: 'scraped' });
    if (curated?.mode === 'add') {
      for (const domain of curated.domains) candidates.push({ ...domain, basis: curated.basis });
    }
    for (const domain of input.ai) candidates.push({ ...domain, basis: 'ai_verified' });
  }
  const rules: MatchRule[] = [];
  const seen = new Set<string>();
  const max = input.maxRules ?? LIMITS.rulesPerOffer;
  for (const candidate of candidates) {
    if (rules.length >= max) break;
    const hostname = normalizeHostname(candidate.hostname);
    if (!hostname || seen.has(hostname)) continue;
    if (isPlatformHost(hostname, input.platformHosts)) continue;
    const computed = relationshipFor(hostname, input.merchantName);
    const reviewed = candidate.basis === 'manual' || candidate.basis === 'reviewed';
    // A human-reviewed direct_platform_benefit rule survives even when the brand heuristic disagrees.
    const relationship: Relationship | null =
      candidate.relationship === 'direct_platform_benefit' && (reviewed || computed !== null)
        ? 'direct_platform_benefit'
        : computed;
    if (relationship === null) continue;
    seen.add(hostname);
    rules.push({
      hostname,
      includeSubdomains: candidate.includeSubdomains === true,
      relationship,
      basis: candidate.basis,
    });
  }
  return rules;
}
