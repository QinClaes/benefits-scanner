/** Outbound URL → merchant domain candidates for Benefits@Work detail pages. Pure, no I/O. */
import type { DomainCandidate } from '@benefits-scanner/backend/contract';
import { normalizeHostname, relationshipFor } from '@benefits-scanner/matching';

/** Platform, app-store, analytics and social hosts that are never the merchant (+ subdomains). */
export const EXCLUDED_HOSTS: readonly string[] = Object.freeze([
  'benefitsatwork.be',
  'play.google.com',
  'itunes.apple.com',
  'apps.apple.com',
  'cdn.mitarbeiterangebote.de',
  'text.mitarbeiterangebote.de',
  'vouchers-at-work.com',
  'wt-safetag.com',
  'wbtrk.net',
  'newrelic.com',
  'nr-data.net',
  'jsctool.com',
  'here.com',
  'facebook.com',
  'twitter.com',
  'instagram.com',
  'linkedin.com',
  'youtube.com',
  'tiktok.com',
]);

/** Service hosts (support desks, status pages, asset hosts) that are not where users shop. */
export const EXCLUDED_PREFIXES: readonly string[] = Object.freeze([
  'support.',
  'help.',
  'status.',
  'cdn.',
  'static.',
  'api.',
  'img.',
  'images.',
]);

/** Hosts that look like tracking/affiliate redirects: kept as hints for the AI step. */
const TRACKING_PREFIXES = [
  'go.',
  'click.',
  'clk.',
  'track.',
  'tracking.',
  'link.',
  'links.',
  'redirect.',
  'r.',
];

const within = (host: string, domain: string): boolean => host === domain || host.endsWith(`.${domain}`);

export function isExcludedHost(host: string): boolean {
  return (
    EXCLUDED_HOSTS.some((domain) => within(host, domain)) ||
    EXCLUDED_PREFIXES.some((prefix) => host.startsWith(prefix))
  );
}

export interface DomainExtraction {
  domains: DomainCandidate[];
  /** Tracking/affiliate/intermediary hostnames seen (context for the AI step). */
  aiHints: string[];
}

/** Evidence URL without query/fragment (CTA queries can carry per-user tokens). */
function evidenceOf(raw: string): string | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    return `${url.protocol}//${url.host}${url.pathname}`.slice(0, 500);
  } catch {
    return null;
  }
}

function collect(urls: readonly string[], merchantName: string, hints: Set<string>): DomainCandidate[] {
  const out = new Map<string, DomainCandidate>();
  for (const raw of urls) {
    const host = normalizeHostname(raw);
    if (!host || isExcludedHost(host) || out.has(host)) continue;
    const relationship = relationshipFor(host, merchantName);
    if (relationship === null) {
      hints.add(host);
      continue;
    }
    if (TRACKING_PREFIXES.some((prefix) => host.startsWith(prefix))) hints.add(host);
    const candidate: DomainCandidate = { hostname: host, includeSubdomains: false, relationship };
    const evidence = evidenceOf(raw);
    if (evidence) candidate.evidenceUrl = evidence;
    out.set(host, candidate);
  }
  return [...out.values()];
}

/**
 * Shop CTAs (`data-href`) win; other absolute links in the offer content are only used when no CTA
 * survives filtering (e.g. a CTA into the platform's own voucher shop, or an in-store-only offer).
 */
export function extractDomains(
  ctaUrls: readonly string[],
  linkUrls: readonly string[],
  merchantName: string,
): DomainExtraction {
  const hints = new Set<string>();
  let domains = collect(ctaUrls, merchantName, hints);
  if (domains.length === 0) domains = collect(linkUrls, merchantName, hints);
  else collect(linkUrls, merchantName, hints);
  return { domains, aiHints: [...hints].sort() };
}
