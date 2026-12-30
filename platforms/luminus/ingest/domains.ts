/** Deal links → merchant domain candidates. Pure, no I/O. */
import type { DomainCandidate } from '@benefits-scanner/backend/contract';
import { isIntermediary, normalizeHostname, relationshipFor, within } from '@benefits-scanner/matching';
import type { Relationship } from '@benefits-scanner/schema';
import type { PortableLink } from './portable.ts';
import { LUMINUS_DOMAIN } from './urls.ts';

/** Two-level public suffixes seen for Belgian/European merchants (eTLD+1 needs one more label). */
const SECOND_LEVEL = new Set(['co.uk', 'org.uk', 'com.be', 'co.be', 'com.fr', 'com.de', 'co.nl', 'com.au']);

/** Approximate registrable domain (eTLD+1). */
export function registrableDomain(host: string): string {
  const labels = host.split('.');
  const lastTwo = labels.slice(-2).join('.');
  return labels.length >= 3 && SECOND_LEVEL.has(lastTwo) ? labels.slice(-3).join('.') : lastTwo;
}

const compact = (value: string): string =>
  value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '');

/** The registrable label names the merchant ("H&M" ↔ hm.com, "Samsung" ↔ samsung.com). */
function brandOwns(registrable: string, merchantName: string): boolean {
  const label = compact(registrable.split('.')[0] ?? '');
  const name = compact(merchantName);
  if (label.length < 2 || !name) return false;
  if (label === name) return true;
  return label.length >= 4 && (name.includes(label) || label.includes(name));
}

/** Hosts of Luminus itself (www, the login-gated Extras webshop, cloud simulators). */
export const isLuminusHost = (host: string): boolean => within(host, LUMINUS_DOMAIN);

/** Evidence URL without query/fragment (links can carry campaign or per-user parameters). */
function evidenceOf(raw: string): string | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    return `${url.protocol}//${url.host}${url.pathname}`.slice(0, 500);
  } catch {
    return null;
  }
}

export interface DomainExtraction {
  domains: DomainCandidate[];
  /** Hosts that are not a merchant (intermediaries) or only mentioned in text: AI context. */
  aiHints: string[];
}

/**
 * Deal button links win; inline links in the deal text are used when no button points to the merchant
 * (e.g. the button goes to the login-gated Extras webshop). Hostnames only written in the deal text
 * ("bestel op brita.be") count when their registrable label names the merchant. Luminus hosts never
 * count; an intermediary only counts when it is the merchant itself (`direct_platform_benefit`, e.g.
 * bol.com for Bol). The exact host is kept; its registrable domain is added when it names the merchant
 * (like the runner's brand parent, without subdomains; that rule skips labels shorter than 4, e.g. hm.com).
 */
export function extractDomains(
  links: readonly PortableLink[],
  merchantName: string,
  mentionedHosts: readonly string[] = [],
): DomainExtraction {
  const hints = new Set<string>();
  const out = new Map<string, DomainCandidate>();
  const add = (hostname: string, relationship: Relationship, evidence: string | null) => {
    if (out.has(hostname)) return;
    const candidate: DomainCandidate = { hostname, includeSubdomains: false, relationship };
    if (evidence) candidate.evidenceUrl = evidence;
    out.set(hostname, candidate);
  };
  const collect = (urls: readonly string[], requireBrand: boolean): number => {
    const before = out.size;
    for (const raw of urls) {
      const host = normalizeHostname(raw);
      if (!host || isLuminusHost(host)) continue;
      const relationship = relationshipFor(host, merchantName);
      const registrable = registrableDomain(host);
      const named = brandOwns(registrable, merchantName);
      if (relationship === null || (requireBrand && !named)) {
        if (!out.has(host)) hints.add(host);
        continue;
      }
      hints.delete(host);
      const evidence = requireBrand ? null : evidenceOf(raw);
      add(host, relationship, evidence);
      if (registrable !== host && !isIntermediary(registrable) && named)
        add(registrable, relationship, evidence);
    }
    return out.size - before;
  };
  const buttons = links.filter((link) => link.kind === 'button').map((link) => link.url);
  const inline = links.filter((link) => link.kind === 'inline').map((link) => link.url);
  if (collect(buttons, false) === 0) collect(inline, false);
  else
    for (const url of inline) {
      const host = normalizeHostname(url);
      if (host && !isLuminusHost(host) && !out.has(host)) hints.add(host);
    }
  collect(mentionedHosts, true);
  return { domains: [...out.values()], aiHints: [...hints].sort() };
}

const MENTION =
  /\b(?:https?:\/\/)?((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:be|com|nl|fr|de|eu|net|org|lu))\b/gi;

/** Hostnames written in plain text (e.g. "brita.be", "https://www.bol.com/…"), lower-cased, unique. */
export function mentionedHosts(text: string): string[] {
  const hosts = new Set<string>();
  for (const match of text.matchAll(MENTION)) {
    const host = normalizeHostname(match[1] as string);
    if (host) hosts.add(host);
    if (hosts.size >= 20) break;
  }
  return [...hosts].sort();
}
