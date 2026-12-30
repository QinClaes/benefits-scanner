/** Validated deal → contract offer data (Dutch source text, honest dates, deep link). Pure, no I/O. */
import type { DomainCandidate, ScrapedOfferData } from '@benefits-scanner/backend/contract';
import { brusselsDate, LIMITS, OFFER_TIME_ZONE, type OfferType } from '@benefits-scanner/schema';
import { extractDomains } from './domains.ts';
import { type Block, cleanText, fragment } from './html.ts';
import type { Deal } from './parse.ts';
import { detailUrl } from './urls.ts';

const MAX_AI_HINTS = 20;

/** Site-wide condition shown on the overview (upsell text): customers only, not with Basic Online. */
export const ELIGIBILITY = Object.freeze([
  'Voor ENGIE-klanten: bestellen gebeurt na aanmelding met je ENGIE-account. Niet beschikbaar voor klanten met een Basic Online-contract.',
]);

export const clip = (value: string, max: number): string => {
  const text = value.trim();
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1).trimEnd()}…`;
};

const compact = (value: string): string =>
  value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');

const firstToken = (value: string): string =>
  value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .find((token) => token.length >= 3) ?? '';

/** Internal deal-name suffixes (`Rituals-vouchers Flash`, `Samsonite deal 2`, `HelloFresh new`). */
const NAME_SUFFIX = /(?:[\s-]+(?:flash|vouchers?|deal(?:\s*\d+)?|new|winter))+$/i;

/**
 * Merchant name: the brand that starts `titleDetail` ("DreamLand - het kinderparadijs!") when it agrees
 * with the deal name, else the deal name without internal suffixes.
 */
export function merchantName(deal: Pick<Deal, 'name' | 'titleDetail'>): string {
  const name = cleanText(deal.name);
  const fallback = name.replace(NAME_SUFFIX, '').trim() || name;
  const detail = cleanText(deal.titleDetail);
  const separator = /\s*,|\s+[-–—]\s+|:\s/.exec(detail);
  if (!separator || separator.index === 0) return fallback;
  const prefix = detail.slice(0, separator.index).trim();
  const p = compact(prefix);
  const n = compact(name);
  const token = firstToken(name);
  const agrees =
    p.length >= 2 &&
    prefix.length <= 60 &&
    (n.startsWith(p) || p.startsWith(n) || (!!token && p.startsWith(token)));
  return agrees ? prefix : fallback;
}

const amount = (value: string): string => value.replace(/^[-+\s]+/, '').trim();

/** Headline benefit as shown on the deal card ("5% korting", "€250 korting", "Tot -30%"). */
export function benefitOf(
  deal: Pick<Deal, 'promotionType' | 'promotionValue' | 'promotionLabel'>,
): string | null {
  const value = deal.promotionValue ? amount(deal.promotionValue) : '';
  const numeric = /^\d+(?:[.,]\d+)?$/.test(value);
  if (deal.promotionType === 'percent' && numeric) return `${value}% korting`;
  if (deal.promotionType === 'amount' && numeric) return `€${value} korting`;
  const label = cleanText(deal.promotionLabel.join(' '));
  return label ? clip(label, LIMITS.text.benefit) : null;
}

const lowerFirst = (value: string): string => value.charAt(0).toLowerCase() + value.slice(1);

/** Card title: benefit + the deal's "Op …"/"Bij …" phrase ("5% korting op je aankopen"). */
export function titleOf(
  deal: Pick<Deal, 'title' | 'titleDetail'>,
  merchant: string,
  benefit: string | null,
): string {
  const phrase = cleanText(deal.title);
  let title: string;
  if (!benefit) title = phrase || cleanText(deal.titleDetail) || merchant;
  else if (!phrase || compact(phrase) === 'korting')
    title = /korting/i.test(benefit) ? benefit : `${benefit} korting`;
  else if (/^(?:op|bij)\s/i.test(phrase)) title = `${benefit} ${lowerFirst(phrase)}`;
  else title = `${benefit} – ${phrase}`;
  return clip(`${merchant}: ${title}`, LIMITS.text.title);
}

export function offerType(deal: Pick<Deal, 'title' | 'descriptions' | 'description'>): OfferType {
  if (/\btickets?\b/i.test(deal.title)) return 'ticket';
  const text = `${deal.title} ${deal.descriptions.join(' ')}`;
  if (/voucher|cadeaubon|geschenkkaart|cadeaukaart|gift ?card|e-?bon/i.test(text)) return 'voucher';
  return 'discount';
}

const HEADING = /^(?:gebruiks)?voorwaarden\s*:?$|^voorwaarden\s*:/i;

interface Conditions {
  restrictions: string[];
  /** Show-more prose that is not a condition (merchant description). */
  prose: string[];
}

/** `descriptionShowMore`: list items and the lines under a "Voorwaarden" heading are restrictions. */
export function conditionsOf(blocks: readonly Block[]): Conditions {
  const restrictions: string[] = [];
  const prose: string[] = [];
  let underHeading = false;
  for (const block of blocks) {
    if (block.kind === 'li') {
      restrictions.push(block.text);
      continue;
    }
    const heading = HEADING.exec(block.text);
    if (heading) {
      underHeading = true;
      const rest = block.text.slice(heading[0].length).trim();
      if (rest) restrictions.push(...lines(rest));
      continue;
    }
    if (underHeading) restrictions.push(...lines(block.text));
    else prose.push(block.text);
  }
  return {
    restrictions: restrictions.filter(Boolean).map((text) => clip(text, LIMITS.text.listItem)),
    prose,
  };
}

const lines = (text: string): string[] =>
  text
    .split('\n')
    .map((line) => line.replace(/^[-•–]\s*/, '').trim())
    .filter(Boolean);

const ONLINE_ONLY =
  /\b(?:enkel|uitsluitend|alleen) (?:geldig )?online\b|\bniet (?:geldig )?in (?:de )?winkels?\b/i;
const STORE_ONLY =
  /\b(?:enkel|uitsluitend|alleen) (?:geldig )?in (?:de |alle |onze )?(?:\w+ )?(?:winkels?|kassa)\b|\bniet online\b/i;

export function channelsOf(text: string): ('online' | 'in_store' | 'unknown')[] {
  const online = ONLINE_ONLY.test(text);
  const store = STORE_ONLY.test(text);
  if (online && !store) return ['online'];
  if (store && !online) return ['in_store'];
  return ['unknown'];
}

/** Last valid Brussels day; `endDateIncluded` (always true live) keeps the whole end day. */
export function endDay(deal: Pick<Deal, 'endDate' | 'endDateIncluded'>): string | null {
  if (deal.endDate === null) return null;
  return brusselsDate(deal.endDateIncluded ? deal.endDate : deal.endDate - 1);
}

/** The site hides a deal when it is disabled or its end date is invalid or passed. */
export function visibility(deal: Deal, now: number): 'visible' | 'disabled' | 'invalid_end' | 'expired' {
  if (deal.disabled) return 'disabled';
  const end = endDay(deal);
  if (end === null) return 'invalid_end';
  if (deal.endDateIncluded ? brusselsDate(now) > end : now > (deal.endDate as number)) return 'expired';
  return 'visible';
}

export interface Normalized {
  data: ScrapedOfferData;
  scrapedDomains: DomainCandidate[];
  aiHints: string[];
}

function joinWithin(parts: readonly string[], max: number): string | null {
  const out: string[] = [];
  let size = 0;
  for (const part of parts) {
    const next = size + part.length + (out.length ? 2 : 0);
    if (next > max) {
      if (!out.length) out.push(clip(part, max));
      break;
    }
    out.push(part);
    size = next;
  }
  return out.length ? out.join('\n\n') : null;
}

export function normalizeDeal(deal: Deal): Normalized {
  const merchant = clip(merchantName(deal), LIMITS.text.name);
  const benefit = benefitOf(deal);
  const description = fragment(deal.description);
  const more = fragment(deal.descriptionShowMore);
  const stepFragments = deal.descriptions.map((step) => fragment(step));
  const steps = stepFragments
    .map((step) => cleanText(step.blocks.map((block) => block.text).join(' ')))
    .filter(Boolean)
    .slice(0, LIMITS.listItems)
    .map((step) => clip(step, LIMITS.text.listItem));
  const conditions = conditionsOf(more.blocks);
  const intro = description.blocks.map((block) => block.text);
  const summary = joinWithin([...intro, ...conditions.prose], LIMITS.text.summary);
  const allText = [
    ...intro,
    ...more.blocks.map((block) => block.text),
    ...steps,
    cleanText(deal.title),
    cleanText(deal.titleDetail),
    cleanText(deal.name),
  ].join('\n');
  const start = deal.startDate === null ? null : brusselsDate(deal.startDate);
  const end = endDay(deal);
  const extraction = extractDomains({
    names: [merchant, cleanText(deal.name)],
    cta: deal.linkType === 'external' ? deal.linkTypeexternal : null,
    staleCta: deal.linkType === 'external' ? null : deal.linkTypeexternal,
    links: [...description.links, ...more.links, ...stepFragments.flatMap((step) => step.links)],
    text: allText,
  });
  const data: ScrapedOfferData = {
    merchant: { name: merchant, logoUrl: null },
    title: titleOf(deal, merchant, benefit),
    benefit,
    summary,
    type: offerType(deal),
    categories: [clip(deal.category.label, LIMITS.text.category)],
    link: { kind: 'absolute', url: detailUrl(deal.category.url, deal.slug) },
    redemption: {
      channels: channelsOf([...conditions.restrictions, ...steps, ...intro].join('\n')),
      countries: [],
      steps,
      restrictions: conditions.restrictions.slice(0, LIMITS.listItems),
      expiresOn: null,
    },
    ordering: {
      startDate: start && end && start > end ? null : start,
      endDate: end,
      timeZone: OFFER_TIME_ZONE,
    },
    eligibility: [...ELIGIBILITY],
  };
  return {
    data,
    scrapedDomains: extraction.domains,
    aiHints: extraction.aiHints.slice(0, MAX_AI_HINTS),
  };
}
