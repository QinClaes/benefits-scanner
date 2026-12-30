/**
 * Matching-rule merge (docs/architecture.md § Merge order):
 * curated replace wins (incl. [] = suppress); otherwise scraped → curated add → ai_verified.
 * Then normalise, resolve relationship (intermediaries only as direct_platform_benefit), drop platform-own
 * hosts, dedupe (first source wins) and cap.
 */
import { isIntermediary, normalizeHostname, relationshipFor, within } from '@benefits-scanner/matching';
import { LIMITS, type MatchBasis, type MatchRule, type Relationship } from '@benefits-scanner/schema';
import { registrableDomain } from '../ai/checks.ts';
import type { VerifiedDomain } from '../ai-contract.ts';
import type { DomainCandidate, ScrapedOffer } from '../contract.ts';

/** Hosts of the benefit platforms themselves: a toast there is meaningless. */
export const PLATFORM_OWN_HOSTS: readonly string[] = Object.freeze([
  'benefitsatwork.be',
  'mitarbeiterangebote.de',
  'cera.coop',
  'engie.be',
  'luminus.be',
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

const compact = (value: string): string =>
  value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');

/**
 * Platforms often link a deep subdomain (tickets.gaiazoo.nl, xtg.lampen24.be); users visit the main site.
 * Returns the registrable domain when its brand label clearly is the merchant's (so booking/ticketing
 * software hosts such as brand.qweekle.com never promote their parent), else null.
 */
export function brandParent(hostname: string, merchantName: string): string | null {
  const host = normalizeHostname(hostname);
  if (!host) return null;
  const parent = registrableDomain(host);
  if (parent === host || isIntermediary(parent)) return null;
  const label = compact(parent.split('.')[0] ?? '');
  if (label.length < 4) return null;
  const name = compact(merchantName);
  const tokens = merchantName
    .normalize('NFKD')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length >= 4);
  return name.includes(label) || tokens.some((token) => label.includes(token)) ? parent : null;
}

export function mergeMatching(input: MergeInput): MatchRule[] {
  const candidates: Candidate[] = [];
  const curated = input.curated;
  if (curated?.mode === 'replace') {
    for (const domain of curated.domains) candidates.push({ ...domain, basis: curated.basis });
  } else {
    for (const domain of input.scraped) {
      candidates.push({ ...domain, basis: 'scraped' });
      const parent = brandParent(domain.hostname, input.merchantName);
      if (parent) candidates.push({ hostname: parent, includeSubdomains: false, basis: 'scraped' });
    }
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
