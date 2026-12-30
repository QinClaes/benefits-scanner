/**
 * Sanity `extrasItem` → offer data. Pure, no I/O.
 *
 * Promo codes and voucher files from the login-gated part of a deal (`hiddenTreasures`) are never
 * published: the offer only says that a code or voucher is available after logging in.
 */
import type { DomainCandidate, ScrapedOfferData } from '@benefits-scanner/backend/contract';
import { type Channel, isPlainDate, LIMITS, type OfferType, type Practical } from '@benefits-scanner/schema';
import { extractDomains, mentionedHosts } from './domains.ts';
import { cleanLine, type PortableContent, portableContent } from './portable.ts';
import { dealUrl, EXTRAS_SHOP_HOST, OVERVIEW_URL, SLUG } from './urls.ts';

export const TEXT = Object.freeze({
  availabilityReason:
    'Gelezen op de publieke Luminus Extras-pagina. Bestellen en verzilveren kan alleen na inloggen op My Luminus; beschikbaarheid is niet bevestigd.',
  eligibility:
    'Voor alle residentiële, professionele en KMO-klanten van Luminus met een My Luminus-account, zolang ze klant zijn.',
  login: 'Log in op My Luminus en open deze deal op de Luminus-website.',
  code: 'Na het inloggen staat de kortingscode op de dealpagina.',
  file: 'Na het inloggen download je de voucher op de dealpagina.',
  webshop: 'Na het inloggen ga je via de dealpagina naar de Luminus Extras-webshop.',
  merchantShop: (name: string) => `Na het inloggen ga je via de dealpagina naar de website van ${name}.`,
  permanent: 'Permanent voordeel',
  temporary: 'Tijdelijk voordeel',
});

/** Cut at a word boundary, marking the cut with an ellipsis. */
export function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > max * 0.8 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

type Rec = Record<string, unknown>;
const isRecord = (value: unknown): value is Rec =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const str = (value: unknown): string => (typeof value === 'string' ? cleanLine(value) : '');

/** Platform-local id: the Sanity slug as used in the deal URL (case-preserved, e.g. `AEG`, `pizza_hut`). */
export const localIdFor = (slug: string): string => slug;

const TITLE_PREFIX = /^je luminus extras(?:\s+korting)?\s*:\s*/i;
const capitalise = (value: string): string => value.charAt(0).toLocaleUpperCase('nl') + value.slice(1);

/** "Tot 30% korting bij AEG + gratis levering" → "AEG" (last "bij"/"van" phrase, ≤ 5 words). */
function nameFromTitle(title: string): string | null {
  const match = /^.*\b(?:bij|van)\s+(.+?)\s*(?:[+!?:(]|$)/i.exec(title);
  const name = match?.[1]?.trim() ?? '';
  if (!name || name.length > 60 || name.split(/\s+/).length > 5) return null;
  if (/^(?:je|jouw|de|het|een)\b/i.test(name)) return null;
  return name;
}

/**
 * Merchant name: the "bij X"/"van X" phrase of the short title, else the logo alt text ("Logo X";
 * "Logo Luminus" only for Luminus' own deals), else the slug as written in the deal text, else the slug.
 */
export function merchantNameFor(slug: string, shortTitle: string, logoAlt: string, content: string): string {
  const fromTitle = nameFromTitle(shortTitle);
  if (fromTitle) return fromTitle;
  const logo = /^logo\s+(.+)$/i.exec(logoAlt)?.[1]?.trim() ?? '';
  if (logo && (!/^luminus$/i.test(logo) || /luminus/i.test(slug))) return logo;
  const word = slug.replace(/[_-]+/g, ' ');
  if (word.length >= 4) {
    const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const written = new RegExp(`(?<![\\p{L}\\d])${escaped}(?![\\p{L}\\d])`, 'iu').exec(content)?.[0];
    if (written) return written;
  }
  return capitalise(word);
}

const BENEFIT = /(?:tot\s+)?(?:\d{1,3}(?:[.,]\d{1,2})?\s?%|€\s?\d{1,5}(?:[.,]\d{1,2})?)(?:\s+korting)?/i;

export function benefitFor(shortTitle: string): string | null {
  const match = BENEFIT.exec(shortTitle)?.[0];
  return match ? capitalise(match.replace(/\s+/g, ' ')) : null;
}

export function typeFor(shortTitle: string): OfferType {
  if (/\b(?:waardebon\w*|cadeaubon\w*|cadeaukaart\w*|voucher\w*)\b/i.test(shortTitle)) return 'voucher';
  if (/\btickets?\b|toegangsticket/i.test(shortTitle)) return 'ticket';
  return 'discount';
}

/** "Permanent voordeel" / "Tijdelijk voordeel" + "Online" / "In de winkel" / "In de winkel & online". */
export function shortDescription(value: unknown): { channels: Channel[]; duration: string | null } {
  const lines = portableContent(value)
    .text.split('\n')
    .map((line) => line.replace(/^•\s*/, '').trim());
  const channels = new Set<Channel>();
  let duration: string | null = null;
  for (const line of lines) {
    const lower = line.toLowerCase();
    if (lower === 'permanent voordeel') duration = TEXT.permanent;
    else if (lower === 'tijdelijk voordeel') duration = TEXT.temporary;
    if (/\bonline\b/.test(lower)) channels.add('online');
    if (/\bin de winkel\b/.test(lower)) channels.add('in_store');
  }
  return {
    channels: channels.size
      ? (['online', 'in_store'] as Channel[]).filter((c) => channels.has(c))
      : ['unknown'],
    duration,
  };
}

/** Plain date minus one day (`YYYY-MM-DD`). */
function previousDay(date: string): string {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d - 1)).toISOString().slice(0, 10);
}

/**
 * Sanity `endDate` is exclusive: deals "geldig tot 31/12/2026" carry `2027-01-01` and the Autosalon
 * ("geldig tot 7/01/2027") carries `2027-01-08`. The published end date is the last valid day.
 */
export function orderingWindow(
  startDate: unknown,
  endDate: unknown,
): { startDate: string | null; endDate: string | null } {
  return {
    startDate: isPlainDate(startDate) ? startDate : null,
    endDate: isPlainDate(endDate) ? previousDay(endDate) : null,
  };
}

const MONTHS = [
  'januari',
  'februari',
  'maart',
  'april',
  'mei',
  'juni',
  'juli',
  'augustus',
  'september',
  'oktober',
  'november',
  'december',
];
const VALIDITY_WORD = /\b(?:geldig\w*|aanbod|aanbieding|actie|korting\w*)\b/i;
const UNTIL_DATE = new RegExp(
  `(?:\\btot(?:\\s+en\\s+met)?|\\bt\\.e\\.m\\.)\\s+(\\d{1,2})(?:\\/(\\d{1,2})\\/(\\d{4}|\\d{2})(?!\\d)|\\s+(${MONTHS.join('|')})\\s+(\\d{4}))`,
  'gi',
);

function plainDate(y: number, m: number, d: number): string | null {
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return null;
  return date.toISOString().slice(0, 10);
}

/**
 * Last valid day stated in the deal text ("Aanbod geldig tot 31/12/2026", "geldig van 1 januari tot en
 * met 31 december 2026", "geldig tot 31/12/26"): the earliest such date in a sentence about validity.
 */
export function statedEndDate(text: string): string | null {
  let earliest: string | null = null;
  for (const sentence of text.split(/(?<=[.!?])\s+(?=\p{Lu})|\n/u)) {
    if (!VALIDITY_WORD.test(sentence)) continue;
    for (const match of sentence.matchAll(UNTIL_DATE)) {
      const day = Number(match[1]);
      const month = match[2] ? Number(match[2]) : MONTHS.indexOf((match[4] as string).toLowerCase()) + 1;
      const rawYear = match[3] ?? (match[5] as string);
      const year = rawYear.length === 2 ? 2000 + Number(rawYear) : Number(rawYear);
      const date = plainDate(year, month, day);
      if (date && (!earliest || date < earliest)) earliest = date;
    }
  }
  return earliest;
}

const RESTRICTION =
  /\b(?:niet|geen|enkel|alleen|uitsluitend|max(?:imum|imale)?\.?|min(?:imum|imale)?\.?|voorbehoud|zolang|geldig\w*|cumuleerbaar|combineerbaar)\b/i;

/** Bullet items of the deal text that state a condition. */
export function restrictionsOf(text: string): string[] {
  return text
    .split('\n')
    .filter((line) => line.startsWith('• '))
    .map((line) => line.slice(2).trim())
    .filter((line) => RESTRICTION.test(line))
    .map((line) => clip(line, LIMITS.text.listItem))
    .slice(0, LIMITS.listItems);
}

const CODE_HINT = /\b(?:kortingscode|promocode|toegangscode|actiecode|code)\b/i;

export interface NormalizeContext {
  checkedAt: string;
  /** Today in Europe/Brussels (`YYYY-MM-DD`). */
  today: string;
  /** `https://cdn.sanity.io/images/<project>/<dataset>/` for logo URLs, or null (no logo). */
  imageBase: string | null;
}

export interface NormalizedDeal {
  slug: string;
  localId: string;
  data: ScrapedOfferData;
  scrapedDomains: DomainCandidate[];
  aiHints: string[];
  sanity: { id: string | null; rev: string | null; updatedAt: string | null };
  /** The deal text states an earlier end date than the Sanity `endDate` (that one is published). */
  textEndsEarlier: boolean;
  /** Dutch reason when the deal cannot be published (missing title, invalid dates). */
  quarantined?: string;
}

export type ItemOutcome =
  | { kind: 'deal'; deal: NormalizedDeal }
  | { kind: 'expired'; slug: string }
  | { kind: 'malformed'; reason: string };

function logoUrl(logo: Rec | null, base: string | null): string | null {
  const ref = isRecord(logo?.asset) ? (logo.asset as Rec)._ref : null;
  if (!base || typeof ref !== 'string') return null;
  const match = /^image-([a-f0-9]{20,64})-(\d{1,5}x\d{1,5})-(png|jpg|jpeg|webp|svg)$/.exec(ref);
  return match ? `${base}${match[1]}-${match[2]}.${match[3]}` : null;
}

function steps(
  hidden: PortableContent,
  merchantName: string,
  merchantLinked: boolean,
  webshop: boolean,
): string[] {
  const out: string[] = [TEXT.login];
  if (CODE_HINT.test(hidden.text)) out.push(TEXT.code);
  if (hidden.fileButton) out.push(TEXT.file);
  if (merchantLinked) out.push(TEXT.merchantShop(merchantName));
  else if (webshop) out.push(TEXT.webshop);
  return out;
}

/** One raw overview item → a deal, an expired deal (skipped) or a malformed entry (skipped). */
export function normalizeItem(item: unknown, ctx: NormalizeContext): ItemOutcome {
  if (!isRecord(item) || item._type !== 'extrasItem')
    return { kind: 'malformed', reason: 'not an extrasItem' };
  const slug = typeof item.slug === 'string' ? item.slug : '';
  if (!SLUG.test(slug)) return { kind: 'malformed', reason: 'missing or invalid slug' };
  const url = dealUrl(slug) as string;
  const ordering = orderingWindow(item.startDate, item.endDate);
  if (ordering.endDate && ordering.endDate < ctx.today) return { kind: 'expired', slug };

  const shortTitle = str(item.shortTitle) || str(item.title).replace(TITLE_PREFIX, '');
  const logo = isRecord(item.companyLogo) ? item.companyLogo : null;
  const content = portableContent(item.content);
  const hidden = portableContent(item.hiddenTreasures);
  const merchantName = clip(
    merchantNameFor(slug, shortTitle, str(logo?.alt), content.text),
    LIMITS.text.name,
  );
  const title = clip(capitalise(shortTitle), LIMITS.text.title);
  const { channels, duration } = shortDescription(item.shortDescription);
  // An earlier end date in the deal text wins, unless it already passed while Luminus still lists the
  // deal with a later Sanity end date (then the text is stale, e.g. not updated after a renewal).
  const stated = statedEndDate(content.text);
  const endDate =
    stated && stated >= ctx.today && (!ordering.endDate || stated < ordering.endDate)
      ? stated
      : ordering.endDate;
  const categories = (Array.isArray(item.categories) ? item.categories : [])
    .map((category) => (isRecord(category) ? str(category.title) : ''))
    .filter((name, i, all) => name && all.indexOf(name) === i)
    .map((name) => clip(name, LIMITS.text.category))
    .slice(0, LIMITS.categoriesPerOffer);

  const extraction = extractDomains(
    [...hidden.links, ...content.links],
    merchantName,
    mentionedHosts(content.text),
  );
  const webshop = hidden.links.some(
    (link) => link.kind === 'button' && hostOf(link.url) === EXTRAS_SHOP_HOST,
  );
  const merchantLinked = hidden.links.some(
    (link) => link.kind === 'button' && extraction.domains.some((d) => d.hostname === hostKey(link.url)),
  );
  const practical: Practical[] = [];
  if (duration) practical.push({ kind: 'dates', text: duration, variant: 'summary' });

  const data: ScrapedOfferData = {
    merchant: { name: merchantName, logoUrl: logoUrl(logo, ctx.imageBase) },
    title,
    benefit: benefitFor(shortTitle),
    summary: content.text ? clip(content.text, LIMITS.text.summary) : null,
    type: typeFor(shortTitle),
    categories,
    link: { kind: 'absolute', url },
    redemption: {
      channels,
      countries: [],
      steps: steps(hidden, merchantName, merchantLinked, webshop),
      restrictions: restrictionsOf(content.text),
      expiresOn: null,
    },
    ordering: { startDate: ordering.startDate, endDate, timeZone: 'Europe/Brussels' },
    availability: {
      ordering: 'unknown',
      stock: 'unknown',
      verification: 'unconfirmed',
      checkedAt: ctx.checkedAt,
      reason: TEXT.availabilityReason,
    },
    eligibility: [TEXT.eligibility],
    practical,
    sources: [{ type: 'portal', url: OVERVIEW_URL, checkedAt: ctx.checkedAt }],
  };
  const deal: NormalizedDeal = {
    slug,
    localId: localIdFor(slug),
    data,
    scrapedDomains: extraction.domains,
    aiHints: extraction.aiHints,
    textEndsEarlier: endDate !== ordering.endDate,
    sanity: {
      id: typeof item._id === 'string' ? item._id.slice(0, 100) : null,
      rev: typeof item._rev === 'string' ? item._rev.slice(0, 100) : null,
      updatedAt: typeof item._updatedAt === 'string' ? item._updatedAt.slice(0, 40) : null,
    },
  };
  if (!shortTitle) deal.quarantined = 'Deal zonder titel op de Luminus Extras-pagina.';
  else if (shortTitle.length > LIMITS.text.title) deal.quarantined = 'Dealtitel is langer dan toegestaan.';
  else if (item.endDate != null && !ordering.endDate)
    deal.quarantined = 'Ongeldige einddatum in de brongegevens.';
  else if (ordering.startDate && ordering.endDate && ordering.startDate > ordering.endDate)
    deal.quarantined = 'Begindatum ligt na de einddatum in de brongegevens.';
  return { kind: 'deal', deal };
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

const hostKey = (url: string): string => hostOf(url).replace(/^www\./, '');
