/**
 * Builds the publishable Offer for a stored/observed offer and the derived hashes (content, data, AI input).
 */
import { normalizeHostname } from '@benefits-scanner/matching';
import { type Offer, type OfferContext, translatableContent, validateOffer } from '@benefits-scanner/schema';
import type { TranslatableItem, VerifiedDomain } from '../ai-contract.ts';
import type { DomainCandidate, ScrapedOffer, ScrapedOfferData } from '../contract.ts';
import { sha256Hex, stableStringify } from './hash.ts';
import { mergeMatching } from './merge.ts';

export const LOCAL_ID = /^[a-zA-Z0-9._:-]+$/;

export const publicId = (platformId: string, localId: string): string => `${platformId}:${localId}`;

export function contentHashOf(data: ScrapedOfferData): string {
  return sha256Hex(translatableContent(data));
}

export function dataHashOf(data: ScrapedOfferData): string {
  return sha256Hex(stableStringify(data));
}

const hostList = (domains: readonly DomainCandidate[]): string[] =>
  [
    ...new Set(domains.map((domain) => normalizeHostname(domain.hostname)).filter((h): h is string => !!h)),
  ].sort();

/** Hostnames already known for the offer (scraped + curated add); given to the AI as context. */
export function knownDomains(offer: {
  scrapedDomains: readonly DomainCandidate[];
  curated?: ScrapedOffer['curated'] | null;
}): string[] {
  const curated = offer.curated?.mode === 'add' ? offer.curated.domains : [];
  return hostList([...offer.scrapedDomains, ...curated]);
}

/** Hash of AI-relevant inputs; enrichment reruns only when it changes (or the AI version changes). */
export function inputHashOf(
  platformId: string,
  offer: {
    data: ScrapedOfferData;
    scrapedDomains: readonly DomainCandidate[];
    curated?: ScrapedOffer['curated'] | null;
    aiHints?: readonly string[] | undefined;
  },
  aiVersion: number,
): string {
  return sha256Hex(
    stableStringify({
      v: aiVersion,
      platformId,
      merchant: offer.data.merchant.name,
      title: offer.data.title,
      benefit: offer.data.benefit ?? null,
      categories: [...offer.data.categories].sort(),
      known: knownDomains(offer),
      hints: [...new Set(offer.aiHints ?? [])].sort(),
    }),
  );
}

export interface AssembleInput {
  platformId: string;
  localId: string;
  data: ScrapedOfferData;
  scrapedDomains: readonly DomainCandidate[];
  curated: ScrapedOffer['curated'] | null;
  aiDomains: readonly VerifiedDomain[];
  firstSeenAt: string;
  platformHosts: readonly string[];
}

/** Unvalidated publishable offer (field order = feed order). */
export function assembleOffer(input: AssembleInput): Offer {
  const { data } = input;
  const offer: Offer = {
    id: publicId(input.platformId, input.localId),
    merchant: data.merchant,
    title: data.title,
    benefit: data.benefit,
    summary: data.summary,
    type: data.type,
    categories: data.categories,
    link: data.link,
    matching: mergeMatching({
      merchantName: data.merchant?.name ?? '',
      scraped: input.scrapedDomains,
      curated: input.curated,
      ai: input.aiDomains,
      platformHosts: input.platformHosts,
    }),
    firstSeenAt: input.firstSeenAt,
    contentHash: contentHashOf(data),
  };
  if (data.redemption) offer.redemption = data.redemption;
  if (data.ordering) offer.ordering = data.ordering;
  if (data.availability) offer.availability = data.availability;
  if (data.eligibility) offer.eligibility = data.eligibility;
  if (data.practical) offer.practical = data.practical;
  if (data.sources) offer.sources = data.sources;
  return offer;
}

/** Offer → adapter-owned data (strips runner-owned fields). */
export function dataOf(offer: Offer): ScrapedOfferData {
  const { id: _id, matching: _matching, firstSeenAt: _first, contentHash: _hash, ...data } = offer;
  return data;
}

/**
 * Validates the assembled offer; returns the schema-normalised offer (trimmed strings, canonical
 * instants) with its contentHash recomputed from the normalised text.
 */
export function validateAssembled(offer: Offer, context: OfferContext): Offer {
  const validated = validateOffer(offer, offer.id, context);
  validated.contentHash = contentHashOf(dataOf(validated));
  return validated;
}

export function translatableItem(offer: Offer): TranslatableItem {
  return {
    contentHash: offer.contentHash,
    title: offer.title,
    benefit: offer.benefit,
    summary: offer.summary,
    restrictions: offer.redemption?.restrictions ?? [],
    steps: offer.redemption?.steps ?? [],
    eligibility: offer.eligibility ?? [],
    practical: (offer.practical ?? []).map((entry) => entry.text),
  };
}
