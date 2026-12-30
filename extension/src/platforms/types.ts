import type { AdapterId, OfferLink, PlatformDescriptor } from '@benefits-scanner/schema';

export type PlatformSettingsValues = Readonly<Record<string, string>> | undefined;

export interface LinkResult {
  /** Final https URL that passed the platform link policy, or null. */
  url: string | null;
  /** True when the URL cannot be built until the user completes the platform settings. */
  needsSettings: boolean;
}

export interface ClientAdapter {
  readonly id: AdapterId;
  buildUrl(descriptor: PlatformDescriptor, link: OfferLink, settings: PlatformSettingsValues): LinkResult;
  /** Re-check a final URL against the policy (defence in depth before opening a tab). */
  allows(descriptor: PlatformDescriptor, url: string, settings: PlatformSettingsValues): boolean;
}

export const NO_LINK: LinkResult = Object.freeze({ url: null, needsSettings: false });
