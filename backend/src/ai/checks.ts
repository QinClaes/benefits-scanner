/**
 * Automatic live checks for an AI-suggested hostname (docs/ai.md § Automatic checks): DNS, HTTPS
 * reachability (manual redirects, ≤ 3 hops), parked/for-sale heuristics, brand evidence, challenges.
 * Never throws: every problem ends up in the result.
 */
import { Resolver } from 'node:dns/promises';
import { normalizeHostname, within } from '@benefits-scanner/matching';

export const CHECK_USER_AGENT =
  'BenefitsScanner-DomainCheck/1.0 (+https://github.com/QinClaes/benefits-scanner)';
const MAX_BYTES = 1024 * 1024;
const MAX_HTML_SCAN = 200 * 1024;
const MAX_REDIRECTS = 3;
const FETCH_TIMEOUT_MS = 15_000;
const DNS_TIMEOUT_MS = 8_000;
const EXCERPT_CHARS = 1500;

export interface PageEvidence {
  finalUrl: string;
  title: string;
  description: string;
  siteName: string;
  /** First ~1500 chars of visible text. */
  text: string;
}

export interface DomainCheckResult {
  hostname: string;
  brandKey: string;
  dns: boolean;
  /** Reachable over HTTPS and the final host stays on the candidate's site. */
  https: boolean;
  status: number | null;
  finalUrl: string | null;
  /** Final host when the candidate redirects to a different registrable domain (e.g. rebrand). */
  redirectHost: string | null;
  parked: boolean;
  /** Bot protection / blocked response: content is not evidence. */
  challenge: boolean;
  /** Brand tokens found on the page; null = unknown (no usable page). */
  brand: boolean | null;
  page: PageEvidence | null;
  /** Short machine reason when a check failed (dns, timeout, network, status, redirect, insecure, …). */
  error: string | null;
  checkedAt: string;
}

export interface DnsResolver {
  resolve4(hostname: string): Promise<string[]>;
  resolve6(hostname: string): Promise<string[]>;
  resolveCname(hostname: string): Promise<string[]>;
  resolveNs?(hostname: string): Promise<string[]>;
}

export interface DomainChecker {
  check(hostname: string, merchantName: string, opts?: { signal?: AbortSignal }): Promise<DomainCheckResult>;
}

export interface CheckerDeps {
  resolver?: DnsResolver;
  fetch?: typeof fetch;
  now?: () => Date;
  fetchTimeoutMs?: number;
}

// ---------------------------------------------------------------------------------------------
// Text helpers

const GENERIC_WORDS = new Set([
  'shop',
  'store',
  'online',
  'webshop',
  'belgium',
  'belgie',
  'belgique',
  'benelux',
  'europe',
  'international',
  'the',
  'and',
  'les',
  'des',
  'het',
  'van',
  'voor',
  'een',
  'nv',
  'bv',
  'bvba',
  'srl',
  'sprl',
  'sa',
  'vzw',
  'asbl',
  'gmbh',
  'ltd',
  'inc',
  'group',
  'groep',
  'company',
  'official',
  'gift',
  'giftcard',
  'giftcards',
  'card',
  'cards',
  'cadeaukaart',
  'cadeaubon',
  'voucher',
  'vouchers',
  'korting',
  'kortingen',
  'deal',
  'deals',
  'sale',
  'promo',
  'actie',
  'black',
  'friday',
  'weeks',
  'week',
  'cyber',
  'monday',
  'com',
  'www',
]);

export const foldText = (value: string): string =>
  value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();

/** Normalised, non-generic merchant name tokens (≥ 3 chars) used as brand evidence. */
export function brandTokens(merchantName: string): string[] {
  const tokens = foldText(merchantName)
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length >= 3 && !GENERIC_WORDS.has(token));
  return [...new Set(tokens)];
}

/** Cache key for domain_checks: the merchant's brand tokens (brand evidence depends on them). */
export function brandKeyFor(merchantName: string): string {
  return brandTokens(merchantName).join(' ').slice(0, 200) || '-';
}

/** Brand evidence: first significant token as a word, or the compact full name inside the haystack. */
export function hasBrandEvidence(merchantName: string, haystackParts: string[]): boolean {
  const tokens = brandTokens(merchantName);
  if (tokens.length === 0) return false;
  const words = ` ${foldText(haystackParts.join(' ')).replace(/[^a-z0-9]+/g, ' ')} `;
  if (words.includes(` ${tokens[0]} `)) return true;
  const compactName = tokens.join('');
  const compactHaystack = words.replace(/ /g, '');
  if (compactName.length >= 4 && compactHaystack.includes(compactName)) return true;
  // multi-token names: at least half of the tokens as words
  if (tokens.length >= 2) {
    const found = tokens.filter((token) => words.includes(` ${token} `)).length;
    return found >= Math.ceil(tokens.length / 2) && found >= 2;
  }
  return false;
}

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  eacute: 'é',
  egrave: 'è',
  euml: 'ë',
  iuml: 'ï',
  ouml: 'ö',
  uuml: 'ü',
  auml: 'ä',
  agrave: 'à',
  ccedil: 'ç',
  copy: '©',
  reg: '®',
  trade: '™',
};

export function decodeEntities(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, code: string) => {
    if (code[0] === '#') {
      const point =
        code[1] === 'x' || code[1] === 'X' ? Number.parseInt(code.slice(2), 16) : Number(code.slice(1));
      return Number.isFinite(point) && point > 0 && point < 0x110000 ? String.fromCodePoint(point) : ' ';
    }
    return ENTITIES[code.toLowerCase()] ?? match;
  });
}

const squash = (value: string): string => decodeEntities(value).replace(/\s+/g, ' ').trim();

export interface ParsedPage {
  title: string;
  description: string;
  siteName: string;
  ogTitle: string;
  text: string;
  hasScripts: boolean;
}

/** Crude, regex-based extraction (the page is only evidence, never rendered). */
export function parsePage(html: string): ParsedPage {
  const source = html.slice(0, MAX_HTML_SCAN);
  const title = squash(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(source)?.[1] ?? '').slice(0, 300);
  let description = '';
  let siteName = '';
  let ogTitle = '';
  for (const tag of source.match(/<meta\s[^>]*>/gi) ?? []) {
    const attrs: Record<string, string> = {};
    for (const match of tag.matchAll(/([a-zA-Z:_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g)) {
      attrs[(match[1] ?? '').toLowerCase()] = match[2] ?? match[3] ?? match[4] ?? '';
    }
    const key = (attrs.name ?? attrs.property ?? '').toLowerCase();
    const content = squash(attrs.content ?? '').slice(0, 500);
    if (!content) continue;
    if ((key === 'description' || key === 'og:description') && !description) description = content;
    else if (key === 'og:site_name' && !siteName) siteName = content;
    else if (key === 'og:title' && !ogTitle) ogTitle = content;
  }
  const text = squash(
    source
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<(script|style|noscript|template|svg|head|iframe)\b[\s\S]*?<\/\1\s*>/gi, ' ')
      .replace(/<[^>]+>/g, ' '),
  );
  return { title, description, siteName, ogTitle, text, hasScripts: /<script\b/i.test(source) };
}

const PARKING_HOSTS = [
  'sedo.com',
  'sedoparking.com',
  'bodis.com',
  'parkingcrew.net',
  'afternic.com',
  'dan.com',
  'hugedomains.com',
  'above.com',
  'undeveloped.com',
  'parklogic.com',
  'domainmarket.com',
  'uniregistry.com',
  'buydomains.com',
  'sav.com',
  'spaceship.com',
];
const PARKING_NS =
  /sedoparking|bodis|parkingcrew|above\.com|afternic|dan\.com|hugedomains|parklogic|namebrightdns|uniregistrymarket|parkpage|ztomy|undeveloped/i;
const PARKING_MARKUP =
  /sedoparking|parkingcrew|bodis\.com|afternic\.com|dan\.com\/|hugedomains|park\.above\.com|parklogic|parking-lander|parked-content\.godaddy|wsimg\.com\/parking|undeveloped\.com|domainmarket\.com/i;
const PARKING_PHRASES = [
  /\bdomain(?: name)? (?:is |may be |could be )?for sale\b/,
  /\bthis domain (?:has been|is) (?:parked|registered)\b/,
  /\bbuy this domain\b/,
  /\bdomain parking\b/,
  /\bparked (?:free|domain)\b/,
  /\bdit domein is te koop\b/,
  /\bkoop dit domein\b/,
  /\bce (?:nom de )?domaine est a vendre\b/,
  /\bdiese domain (?:steht zum verkauf|kaufen|ist zu verkaufen)\b/,
  /\bthe domain .{1,80} is for sale\b/,
];

export function looksParked(page: ParsedPage, rawHtml: string, finalHost: string | null): boolean {
  if (finalHost && PARKING_HOSTS.some((host) => within(finalHost, host))) return true;
  if (PARKING_MARKUP.test(rawHtml.slice(0, MAX_HTML_SCAN))) return true;
  const haystack = foldText(`${page.title} ${page.description} ${page.text.slice(0, 5000)}`);
  if (PARKING_PHRASES.some((pattern) => pattern.test(haystack))) return true;
  const nearEmpty = page.text.length + page.title.length < 20 && !page.hasScripts;
  return nearEmpty;
}

const CHALLENGE_TITLE =
  /just a moment|attention required|access denied|checking your browser|security check|ddos-guard|are you a robot|verify you are human|pardon our interruption/i;
const CHALLENGE_BODY =
  /cf-chl|_incapsula_|px-captcha|captcha-delivery|geo\.captcha|ddos-guard|perimeterx|datadome/i;

export function looksLikeChallenge(
  status: number,
  headers: Headers,
  page: ParsedPage,
  rawHtml: string,
): boolean {
  if (headers.get('cf-mitigated') === 'challenge') return true;
  if (status === 401 || status === 403 || status === 429 || status === 503) return true;
  if (CHALLENGE_TITLE.test(page.title)) return true;
  return page.text.length < 500 && CHALLENGE_BODY.test(rawHtml.slice(0, 50_000));
}

const SECOND_LEVEL = new Set([
  'co.uk',
  'org.uk',
  'ac.uk',
  'gov.uk',
  'me.uk',
  'com.au',
  'net.au',
  'org.au',
  'co.nz',
  'co.jp',
  'co.kr',
  'co.za',
  'co.in',
  'com.br',
  'com.mx',
  'com.tr',
  'com.cn',
  'com.hk',
  'com.sg',
  'com.tw',
  'com.ar',
  'com.pl',
  'com.es',
  'com.pt',
  'com.be',
  'co.il',
  'co.at',
]);

/** Approximate registrable domain (eTLD+1) using a small list of common two-level suffixes. */
export function registrableDomain(hostname: string): string {
  const labels = hostname.split('.');
  const lastTwo = labels.slice(-2).join('.');
  if (labels.length >= 3 && SECOND_LEVEL.has(lastTwo)) return labels.slice(-3).join('.');
  return lastTwo;
}

export const isRegistrable = (hostname: string): boolean => registrableDomain(hostname) === hostname;

// ---------------------------------------------------------------------------------------------
// Checker

const withTimeout = <T>(promise: Promise<T>, ms: number): Promise<T> =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });

const defaultResolver = (): DnsResolver => {
  const resolver = new Resolver({ timeout: 4000, tries: 2 });
  return {
    resolve4: (host) => resolver.resolve4(host),
    resolve6: (host) => resolver.resolve6(host),
    resolveCname: (host) => resolver.resolveCname(host),
    resolveNs: (host) => resolver.resolveNs(host),
  };
};

const settle = async (promise: Promise<string[]>): Promise<string[]> => {
  try {
    return await withTimeout(promise, DNS_TIMEOUT_MS);
  } catch {
    return [];
  }
};

async function resolves(resolver: DnsResolver, host: string): Promise<{ ok: boolean; cnames: string[] }> {
  const [v4, v6, cnames] = await Promise.all([
    settle(resolver.resolve4(host)),
    settle(resolver.resolve6(host)),
    settle(resolver.resolveCname(host)),
  ]);
  return { ok: v4.length > 0 || v6.length > 0 || cnames.length > 0, cnames };
}

async function readCapped(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const buffer = new Uint8Array(Math.min(total, maxBytes));
  let offset = 0;
  for (const chunk of chunks) {
    const part = chunk.subarray(0, Math.min(chunk.byteLength, buffer.byteLength - offset));
    buffer.set(part, offset);
    offset += part.byteLength;
    if (offset >= buffer.byteLength) break;
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(buffer);
}

interface FetchOutcome {
  status: number;
  finalUrl: string;
  headers: Headers;
  html: string;
  /** The chain left the candidate's registrable domain; finalUrl is the off-site target (not fetched). */
  offsite: boolean;
}

async function fetchFollowing(
  doFetch: typeof fetch,
  startUrl: string,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<FetchOutcome | { error: string }> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let url = startUrl;
  const startSite = registrableDomain(normalizeHostname(startUrl) ?? '');
  try {
    for (let hop = 0; ; hop++) {
      const response = await doFetch(url, {
        method: 'GET',
        redirect: 'manual',
        signal: combined,
        headers: {
          'user-agent': CHECK_USER_AGENT,
          accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5',
          'accept-language': 'nl-BE,nl;q=0.9,fr-BE;q=0.8,en;q=0.7',
        },
      });
      if (response.status >= 300 && response.status < 400 && response.status !== 304) {
        const location = response.headers.get('location');
        await response.body?.cancel().catch(() => {});
        if (!location) return { error: 'redirect_without_location' };
        if (hop >= MAX_REDIRECTS) return { error: 'too_many_redirects' };
        const next = new URL(location, url);
        const nextHost = normalizeHostname(next.href);
        if (nextHost && registrableDomain(nextHost) !== startSite) {
          return {
            status: response.status,
            finalUrl: next.href,
            headers: response.headers,
            html: '',
            offsite: true,
          };
        }
        if (next.protocol !== 'https:') return { error: 'insecure_redirect' };
        url = next.href;
        continue;
      }
      const html = await readCapped(response, MAX_BYTES);
      return { status: response.status, finalUrl: url, headers: response.headers, html, offsite: false };
    }
  } catch (error) {
    if (signal?.aborted) return { error: 'aborted' };
    if (timeout.aborted) return { error: 'timeout' };
    return { error: `network:${error instanceof Error ? error.message.slice(0, 80) : 'error'}` };
  }
}

export function createDomainChecker(deps: CheckerDeps = {}): DomainChecker {
  const resolver = deps.resolver ?? defaultResolver();
  const doFetch = deps.fetch ?? globalThis.fetch;
  const now = deps.now ?? (() => new Date());
  const fetchTimeoutMs = deps.fetchTimeoutMs ?? FETCH_TIMEOUT_MS;

  return {
    async check(hostname, merchantName, opts = {}) {
      const result: DomainCheckResult = {
        hostname,
        brandKey: brandKeyFor(merchantName),
        dns: false,
        https: false,
        status: null,
        finalUrl: null,
        redirectHost: null,
        parked: false,
        challenge: false,
        brand: null,
        page: null,
        error: null,
        checkedAt: now().toISOString(),
      };
      try {
        const apex = await resolves(resolver, hostname);
        const www = apex.ok ? null : await resolves(resolver, `www.${hostname}`);
        result.dns = apex.ok || (www?.ok ?? false);
        if (!result.dns) {
          result.error = 'dns';
          return result;
        }
        const cnames = [...apex.cnames, ...(www?.cnames ?? [])];
        const ns = resolver.resolveNs ? await settle(resolver.resolveNs(registrableDomain(hostname))) : [];
        if ([...cnames, ...ns].some((name) => PARKING_NS.test(name))) result.parked = true;

        let outcome = apex.ok
          ? await fetchFollowing(doFetch, `https://${hostname}/`, fetchTimeoutMs, opts.signal)
          : null;
        if (!outcome || ('error' in outcome && outcome.error.startsWith('network'))) {
          if (www?.ok !== false) {
            const retry = await fetchFollowing(
              doFetch,
              `https://www.${hostname}/`,
              fetchTimeoutMs,
              opts.signal,
            );
            if (!outcome || !('error' in retry)) outcome = retry;
          }
        }
        if (!outcome || 'error' in outcome) {
          result.error = outcome?.error ?? 'network';
          return result;
        }
        result.status = outcome.status;
        result.finalUrl = outcome.finalUrl;
        const finalHost = normalizeHostname(outcome.finalUrl);
        if (outcome.offsite) {
          if (finalHost && PARKING_HOSTS.some((host) => within(finalHost, host))) result.parked = true;
          result.redirectHost = result.parked ? null : finalHost;
          result.error = 'redirect';
          return result;
        }
        const parsed = parsePage(outcome.html);
        result.challenge = looksLikeChallenge(outcome.status, outcome.headers, parsed, outcome.html);
        if (!result.challenge && (outcome.status < 200 || outcome.status >= 300)) {
          result.error = `status_${outcome.status}`;
          return result;
        }
        if (looksParked(parsed, outcome.html, finalHost) && !result.challenge) result.parked = true;
        if (!finalHost) {
          result.error = 'final_url';
          return result;
        }
        const sameSite =
          within(finalHost, hostname) || registrableDomain(finalHost) === registrableDomain(hostname);
        if (!sameSite) {
          result.redirectHost = result.parked ? null : finalHost;
          result.error = 'redirect';
          return result;
        }
        result.https = true;
        if (!result.challenge) {
          result.page = {
            finalUrl: outcome.finalUrl,
            title: parsed.title,
            description: parsed.description,
            siteName: parsed.siteName,
            text: parsed.text.slice(0, EXCERPT_CHARS),
          };
          result.brand = hasBrandEvidence(merchantName, [
            parsed.title,
            parsed.description,
            parsed.siteName,
            parsed.ogTitle,
            parsed.text,
          ]);
        }
        return result;
      } catch (error) {
        result.error = `internal:${error instanceof Error ? error.message.slice(0, 80) : 'error'}`;
        return result;
      }
    },
  };
}

/** Checks whose failure may be transient are cached for 1 day instead of 30. */
export function checkTtlMs(result: Pick<DomainCheckResult, 'error' | 'challenge'>): number {
  const day = 24 * 60 * 60 * 1000;
  const transient =
    result.challenge ||
    (result.error !== null &&
      /^(dns|timeout|network|status_5|status_429|internal|aborted)/.test(result.error));
  return transient ? day : 30 * day;
}
