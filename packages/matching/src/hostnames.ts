/**
 * Shared platforms that are never a substitute for the actual merchant
 * (ticketing, booking, marketplaces, payment, social, search, link shorteners, app stores).
 */
export const INTERMEDIARIES: readonly string[] = Object.freeze([
  // ticketing
  'ticketmaster.be',
  'ticketmaster.com',
  'ticketmaster.nl',
  'ticketmaster.fr',
  'ticketmaster.de',
  'tickoweb.be',
  'ticketmatic.com',
  'paylogic.com',
  'eventbrite.com',
  'eventbrite.be',
  'seetickets.com',
  'proxistore.com',
  'feverup.com',
  'tickeasy.com',
  'eventsquare.store',
  'experticket.com',
  'accessoticketing.com',
  // booking / marketplaces / club & reservation software
  'mews.com',
  'elloha.com',
  'pure-informatique.com',
  'clubplanner.be',
  'virtuagym.com',
  'crossuite.com',
  'iclub.be',
  'qweekle.com',
  'optios.net',
  'synxis.com',
  'officialbookings.com',
  'utick.net',
  'beatvenues.be',
  'app.link',
  'zendesk.com',
  'booking.com',
  'expedia.com',
  'hotels.com',
  'bol.com',
  'amazon.com',
  'amazon.de',
  'amazon.fr',
  'amazon.nl',
  'amazon.com.be',
  'ebay.com',
  'ebay.be',
  'simplebooking.it',
  // payment
  'paypal.com',
  'stripe.com',
  'mollie.com',
  'adyen.com',
  'storedvalue.com',
  // social / search / media
  'google.com',
  'google.be',
  'goo.gl',
  'g.co',
  'facebook.com',
  'fb.com',
  'instagram.com',
  'youtube.com',
  'youtu.be',
  'twitter.com',
  'x.com',
  'linkedin.com',
  'tiktok.com',
  'pinterest.com',
  'whatsapp.com',
  // shorteners / tracking / affiliate networks
  'bit.ly',
  't.co',
  'tinyurl.com',
  'awin1.com',
  'tradedoubler.com',
  'tradetracker.net',
  'daisycon.com',
  'webgains.com',
  'linksynergy.com',
  'doubleclick.net',
  'pxf.io',
  '7eer.net',
  'sjv.io',
  'prf.hn',
  'safelinks.protection.outlook.com',
  // app stores
  'apps.apple.com',
  'itunes.apple.com',
  'play.google.com',
]);

export function within(hostname: string, domain: string): boolean {
  return hostname === domain || hostname.endsWith(`.${domain}`);
}

export function isIntermediary(hostname: string): boolean {
  return INTERMEDIARIES.some((domain) => within(hostname, domain));
}

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const RESERVED_SUFFIXES = [
  '.local',
  '.localhost',
  '.internal',
  '.test',
  '.example',
  '.invalid',
  '.lan',
  '.home.arpa',
];

/** A lowercase ASCII (punycode) DNS name with ≥ 2 labels; no IPs, ports, trailing dots or reserved TLDs. */
export function validHostname(value: unknown): value is string {
  if (typeof value !== 'string' || value.length < 3 || value.length > 253) return false;
  if (value !== value.toLowerCase() || !value.includes('.')) return false;
  if (/^[\d.]+$/.test(value) || value.includes(':')) return false;
  if (RESERVED_SUFFIXES.some((suffix) => value.endsWith(suffix)) || value === 'localhost') return false;
  const labels = value.split('.');
  const tld = labels.at(-1) ?? '';
  if (/^\d+$/.test(tld)) return false;
  return labels.every((label) => LABEL.test(label));
}

/**
 * Normalise a URL or hostname to the canonical form used for matching: lowercase punycode,
 * no `www.` prefix, no trailing dot, no port. Returns null if not a valid public hostname.
 */
export function normalizeHostname(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const raw = input.trim();
  if (!raw || raw.length > 2048) return null;
  let host: string;
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    if (url.username || url.password) return null;
    host = url.hostname;
  } catch {
    return null;
  }
  host = host.toLowerCase().replace(/\.+$/, '');
  if (host.startsWith('www.')) host = host.slice(4);
  return validHostname(host) ? host : null;
}

/** Hostname of a page URL the user visits (http/https only), normalised, or null. */
export function pageHostname(pageUrl: string): string | null {
  let url: URL;
  try {
    url = new URL(pageUrl);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (url.username || url.password) return null;
  return normalizeHostname(url.hostname);
}

const brandTokens = (name: string): string[] =>
  name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length >= 3);

/**
 * Some intermediaries are also real merchants offering their own deal (e.g. a bol.com gift card).
 * A rule for such a host is only kept when the merchant itself is that intermediary; it then gets
 * relationship "direct_platform_benefit". Returns null when the host must be dropped.
 */
export function relationshipFor(
  hostname: string,
  merchantName: string,
): 'merchant' | 'direct_platform_benefit' | null {
  if (!isIntermediary(hostname)) return 'merchant';
  const registrable = INTERMEDIARIES.find((domain) => within(hostname, domain)) ?? hostname;
  const label = brandLabel(registrable);
  // "Fever Gift Cards" → feverup.com: a brand token of ≥ 4 chars that starts the label also counts.
  const own = brandTokens(merchantName).some(
    (token) => token === label || (token.length >= 4 && label.startsWith(token)),
  );
  return own ? 'direct_platform_benefit' : null;
}

const GENERIC_SECOND_LEVEL = new Set(['com', 'co', 'net', 'org']);

/** Brand label of a listed domain: "apps.apple.com" → "apple", "amazon.com.be" → "amazon". */
function brandLabel(domain: string): string {
  const labels = domain.split('.');
  const secondLevel = labels.at(-2) ?? '';
  return GENERIC_SECOND_LEVEL.has(secondLevel) && labels.length > 2 ? (labels.at(-3) ?? '') : secondLevel;
}
