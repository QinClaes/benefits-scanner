import type { MessageMap, MessageType, OfferView } from '../shared/messages.ts';

/** Same signature as `send()` from shared/messages.ts; injected so views can be tested with a fake. */
export type SendFn = <T extends MessageType>(
  type: T,
  payload: MessageMap[T]['req'],
) => Promise<MessageMap[T]['res']>;

export interface DisplayText {
  title: string;
  benefit: string | null;
  summary: string | null;
}

/** Text to show for an offer; `showOriginal` swaps in the Dutch source when the offer was translated. */
export function offerText(offer: OfferView, showOriginal: boolean): DisplayText {
  if (showOriginal && offer.translated && offer.original) return offer.original;
  return { title: offer.title, benefit: offer.benefit, summary: offer.summary };
}

/** i18n key for the availability line, or null for `listed` (no availability claim at all). */
export function availabilityKey(state: OfferView['availabilityState']): string | null {
  return state === 'listed' ? null : `availability.${state}`;
}

/** Headline under the merchant name: the short benefit, else the title (skipping exact duplicates). */
export function offerHeadline(text: DisplayText, merchantName: string): string {
  const headline = text.benefit?.trim() || text.title.trim();
  return headline === merchantName.trim() ? text.title : headline;
}
