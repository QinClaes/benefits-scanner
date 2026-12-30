import type { Offer } from './types.ts';

/** Canonical translatable content of an offer; `contentHash` = sha256 of this JSON string. */
export function translatableContent(
  offer: Pick<Offer, 'title' | 'benefit' | 'summary' | 'redemption' | 'eligibility' | 'practical'>,
): string {
  return JSON.stringify({
    title: offer.title,
    benefit: offer.benefit ?? null,
    summary: offer.summary ?? null,
    restrictions: offer.redemption?.restrictions ?? [],
    steps: offer.redemption?.steps ?? [],
    eligibility: offer.eligibility ?? [],
    practical: (offer.practical ?? []).map((entry) => entry.text),
  });
}
