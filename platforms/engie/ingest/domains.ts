/** Deal fields → merchant domain candidates (basis "scraped" in the runner). Pure, no I/O. */
import type { DomainCandidate } from '@benefits-scanner/backend/contract';
import { normalizeHostname, relationshipFor, within } from '@benefits-scanner/matching';

/** Engie itself, its Edenred voucher platform and asset hosts: never the merchant. */
export const EXCLUDED_HOSTS: readonly string[] = Object.freeze([
  'engie.be',
  'engie.com',
  'myengie.com',
  'edenred.be',
  'edenred.com',
  'ekivita.eu',
  'ekivita.be',
  'cloudinary.com',
  // affiliate redirectors (Partnerize): the click goes through them, they are not the shop
  'prf.hn',
]);

/** Service hosts (support desks, terms services, asset hosts) that are not where users shop. */
export const EXCLUDED_PREFIXES: readonly string[] = Object.freeze([
  'support.',
  'help.',
  'status.',
  'cdn.',
  'static.',
  'api.',
  'img.',
  'images.',
  'assets.',
  'agreementservice.',
]);

/**
 * Resellers that sell many brands' products (e.g. home-use.eu for Kaspersky/McAfee/Norton/Office
 * licences): the deal is real there, but the host is not the brand. Kept as AI hints only.
 */
export const RESELLER_HOSTS: readonly string[] = Object.freeze(['home-use.eu']);

const TLD = '(?:be|com|nl|eu|fr|net|org|app|tv|shop|io|de|lu|uk|store|online|info|travel)';
/** Host-looking text: `www.x.be`, `https://x.com/…` or a bare `x.be` (not inside e-mail addresses). */
const HOST_TEXT = new RegExp(
  `(?<![@\\w./-])((?:https?://)?(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\\.)+${TLD})(?![\\w-])`,
  'gi',
);

export function isExcludedHost(host: string): boolean {
  return (
    EXCLUDED_HOSTS.some((domain) => within(host, domain)) ||
    EXCLUDED_PREFIXES.some((prefix) => host.startsWith(prefix))
  );
}

const compact = (value: string): string =>
  value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');

const tokens = (value: string): string[] =>
  value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length >= 3);

/**
 * A host is only trusted on its own when one of its labels carries the deal's brand: the full compacted
 * name (`theblender.be` for "Blender") or a distinctive name token (≥ 5 letters) at the start of a
 * label part (`kalyora.com` for "Kaly Ora" via the full name, `factormeals.be` for "Factor").
 */
export function brandHost(host: string, names: readonly string[]): boolean {
  const labels = host.split('.').slice(0, -1);
  const compacted = labels.map(compact);
  const parts = labels.flatMap((label) => label.split('-')).map(compact);
  return names.some((name) => {
    const full = compact(name);
    if (
      full.length >= 3 &&
      compacted.some((label) => label.length >= 3 && (label.includes(full) || full === label))
    ) {
      return true;
    }
    return tokens(name).some((token) => token.length >= 5 && parts.some((part) => part.startsWith(token)));
  });
}

/** Evidence URL without query/fragment (affiliate links carry click ids). */
export function evidenceOf(raw: string): string | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    return `${url.protocol}//${url.host}${url.pathname}`.slice(0, 500);
  } catch {
    return null;
  }
}

/** Absolute http(s) URL of an href, or null (relative, mailto:, tel:, javascript: …). */
function absolute(href: string): string | null {
  const value = href.trim();
  if (!/^https?:\/\//i.test(value)) return null;
  try {
    return new URL(value).href;
  } catch {
    return null;
  }
}

export interface DomainInput {
  /** Merchant name (derived) plus the raw deal name; used for brand checks and intermediaries. */
  names: readonly string[];
  /** The deal's own outbound CTA (only for `linkType: "external"`). */
  cta: string | null;
  /**
   * The stored external URL of a deal whose button goes elsewhere (`linkType` ekivita/download). Engie
   * leaves stale values there (Dockx Rental → tickets-for-parks.be), so it only counts when the host
   * carries the deal's brand (AEG → aeg.be); anything else is dropped.
   */
  staleCta?: string | null;
  /** hrefs found in the deal HTML (description, conditions, steps). */
  links: readonly string[];
  /** Plain text of the deal (description, conditions, steps, titles, name). */
  text: string;
}

export interface DomainExtraction {
  domains: DomainCandidate[];
  /** Resellers, intermediaries and unbranded text mentions (context for the AI step). */
  aiHints: string[];
  /** Hosts seen in the text that were dropped as service/platform hosts. */
  excluded: string[];
}

/** Host-like mentions in plain text: `explicit` when written with `www.` or a scheme. */
export function textHosts(text: string): { host: string; explicit: boolean }[] {
  const out: { host: string; explicit: boolean }[] = [];
  for (const match of text.matchAll(HOST_TEXT)) {
    const raw = match[1] as string;
    const explicit = /^(?:https?:\/\/|www\.)/i.test(raw);
    // "aankopen.De vouchers…" is a missing space, not a host: bare mentions need a lowercase TLD.
    const tld = raw.slice(raw.lastIndexOf('.') + 1);
    if (!explicit && tld !== tld.toLowerCase()) continue;
    const host = normalizeHostname(raw);
    if (!host) continue;
    out.push({ host, explicit });
  }
  return out;
}

export function extractDomains(input: DomainInput): DomainExtraction {
  const merchant = input.names[0] ?? '';
  const domains = new Map<string, DomainCandidate>();
  const hints = new Set<string>();
  const excluded = new Set<string>();
  const consider = (host: string | null, evidence: string | null, trusted: boolean) => {
    if (!host || domains.has(host)) return;
    if (isExcludedHost(host)) {
      excluded.add(host);
      return;
    }
    if (RESELLER_HOSTS.some((domain) => within(host, domain))) {
      hints.add(host);
      return;
    }
    const relationship = relationshipFor(host, merchant);
    if (relationship === null || !trusted) {
      hints.add(host);
      return;
    }
    const candidate: DomainCandidate = { hostname: host, includeSubdomains: false, relationship };
    if (evidence) candidate.evidenceUrl = evidence;
    domains.set(host, candidate);
  };
  const urls = [input.cta, ...input.links].map((value) => (value ? absolute(value) : null));
  for (const url of urls) if (url) consider(normalizeHostname(url), evidenceOf(url), true);
  for (const { host, explicit } of textHosts(input.text)) {
    consider(host, null, explicit || brandHost(host, input.names));
  }
  const stale = input.staleCta ? absolute(input.staleCta) : null;
  const staleHost = stale ? normalizeHostname(stale) : null;
  if (stale && staleHost && brandHost(staleHost, input.names)) consider(staleHost, evidenceOf(stale), true);
  for (const host of domains.keys()) hints.delete(host);
  return { domains: [...domains.values()], aiHints: [...hints].sort(), excluded: [...excluded].sort() };
}
