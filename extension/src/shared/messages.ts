/**
 * Runtime message contract between extension pages / toast and the background.
 * The background router (background/router.ts) validates every payload against these shapes.
 */
import type { Availability, Offer, UiLanguage } from '@benefits-scanner/schema';

export type ToastMode = 'every_visit' | 'daily' | 'badge_only';
export type UiLanguageSetting = 'auto' | UiLanguage;

export interface Settings {
  enabledPlatforms: string[];
  platformSettings: Record<string, Record<string, string>>;
  uiLanguage: UiLanguageSetting;
  toastMode: ToastMode;
  translateOffers: boolean;
  onboardingDone: boolean;
}

export const DEFAULT_SETTINGS: Settings = Object.freeze({
  enabledPlatforms: [],
  platformSettings: {},
  uiLanguage: 'auto',
  toastMode: 'every_visit',
  translateOffers: false,
  onboardingDone: false,
}) as Settings;

/** An offer prepared for display (translation overlay already applied when enabled). */
export interface OfferView {
  id: string;
  platformId: string;
  merchantName: string;
  logoUrl: string | null;
  title: string;
  benefit: string | null;
  summary: string | null;
  categories: string[];
  type: Offer['type'];
  /** Final https URL, or null when the platform needs settings (e.g. B@W tenant missing). */
  url: string | null;
  needsSettings: boolean;
  availability: Availability | null;
  /** Derived, honest wording key (see i18n `availability.*`). */
  availabilityState: 'orderable' | 'sold_out' | 'closed' | 'not_yet_open' | 'unconfirmed' | 'listed';
  ordering: Offer['ordering'] | null;
  redemption: Offer['redemption'] | null;
  eligibility: string[];
  practical: string[];
  /** True when shown text comes from a machine translation overlay. */
  translated: boolean;
  /** Dutch originals when `translated` (for "show original"). */
  original: { title: string; benefit: string | null; summary: string | null } | null;
  saved: boolean;
}

export interface PlatformGroup {
  platformId: string;
  offers: OfferView[];
}

export type SyncErrorCode =
  'network' | 'http' | 'too_large' | 'integrity' | 'invalid' | 'rollback' | 'unsupported' | 'not_in_index';

export interface PlatformStatus {
  platformId: string;
  enabled: boolean;
  /** From the remote index; null when the platform isn't published yet. */
  health: 'healthy' | 'degraded' | 'stale' | 'empty' | null;
  offerCount: number;
  updatedAt: string | null;
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  error: SyncErrorCode | null;
  missingSettings: boolean;
}

export interface StatusResponse {
  version: string;
  platforms: PlatformStatus[];
  hostPermission: boolean;
  indexReceivedAt: string | null;
}

export interface MessageMap {
  getTabMatches: { req: { tabId?: number }; res: { hostname: string | null; groups: PlatformGroup[] } };
  search: {
    req: { query: string; platformIds?: string[]; limit?: number };
    res: { groups: PlatformGroup[]; total: number };
  };
  getSaved: { req: Record<string, never>; res: { groups: PlatformGroup[] } };
  setSaved: { req: { offerId: string; saved: boolean }; res: { saved: boolean } };
  syncNow: { req: { force?: boolean }; res: StatusResponse };
  getStatus: { req: Record<string, never>; res: StatusResponse };
  getSettings: { req: Record<string, never>; res: Settings };
  setSettings: { req: { patch: Partial<Settings> }; res: Settings };
  dismissToast: { req: Record<string, never>; res: { ok: true } };
  openOffer: { req: { offerId: string }; res: { ok: boolean; reason?: 'needs_settings' | 'unknown_offer' } };
  resetAll: { req: Record<string, never>; res: Settings };
}

export type MessageType = keyof MessageMap;

export interface Envelope<T extends MessageType = MessageType> {
  type: T;
  payload: MessageMap[T]['req'];
}

export type Reply<T extends MessageType> =
  { ok: true; data: MessageMap[T]['res'] } | { ok: false; error: string };

export const MESSAGE_TYPES: readonly MessageType[] = Object.freeze([
  'getTabMatches',
  'search',
  'getSaved',
  'setSaved',
  'syncNow',
  'getStatus',
  'getSettings',
  'setSettings',
  'dismissToast',
  'openOffer',
  'resetAll',
]);

/** Messages the injected toast may send (checked against the sender tab's current matches). */
export const TOAST_MESSAGES: readonly MessageType[] = Object.freeze([
  'dismissToast',
  'openOffer',
  'setSaved',
]);

/** Typed client used by popup/options/toast. */
export async function send<T extends MessageType>(
  type: T,
  payload: MessageMap[T]['req'],
): Promise<MessageMap[T]['res']> {
  const reply = (await chrome.runtime.sendMessage({ type, payload } satisfies Envelope<T>)) as
    | Reply<T>
    | undefined;
  if (!reply) throw new Error('No response from background');
  if (!reply.ok) throw new Error(reply.error);
  return reply.data;
}

/** Data pushed into the toast when injected (via scripting.executeScript args). */
export interface ToastPayload {
  language: UiLanguage;
  messages: Record<string, string>;
  hostname: string;
  groups: Array<{
    platformId: string;
    platformName: string;
    accentColor: string;
    offers: OfferView[];
    more: number;
  }>;
}
