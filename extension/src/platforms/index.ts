/**
 * Client adapters compiled into this build. The remote index may only reference these ids; offer links are
 * built exclusively here so every URL passes the platform's link policy.
 */
import type { AdapterId, Offer, PlatformDescriptor } from '@benefits-scanner/schema';
import { absoluteLinkAdapter } from './absolute-link.ts';
import { TENANT_PATTERN, tenantPathAdapter } from './tenant-path.ts';
import { type ClientAdapter, type LinkResult, NO_LINK, type PlatformSettingsValues } from './types.ts';

export { TENANT_PATTERN, tenantOriginFor } from './tenant-path.ts';
export type { ClientAdapter, LinkResult, PlatformSettingsValues } from './types.ts';

const ADAPTERS: ReadonlyMap<string, ClientAdapter> = new Map<string, ClientAdapter>([
  [tenantPathAdapter.id, tenantPathAdapter],
  [absoluteLinkAdapter.id, absoluteLinkAdapter],
]);

export const SUPPORTED_ADAPTERS: readonly AdapterId[] = Object.freeze([...ADAPTERS.keys()] as AdapterId[]);

export function isSupportedAdapter(id: unknown): id is AdapterId {
  return typeof id === 'string' && ADAPTERS.has(id);
}

export function adapterFor(descriptor: PlatformDescriptor): ClientAdapter | null {
  return ADAPTERS.get(descriptor.adapter) ?? null;
}

export function buildOfferUrl(
  descriptor: PlatformDescriptor,
  offer: Pick<Offer, 'link'>,
  platformSettings: PlatformSettingsValues,
): LinkResult {
  const adapter = adapterFor(descriptor);
  return adapter ? adapter.buildUrl(descriptor, offer.link, platformSettings) : NO_LINK;
}

export function linkAllowed(
  descriptor: PlatformDescriptor,
  url: string,
  platformSettings: PlatformSettingsValues,
): boolean {
  const adapter = adapterFor(descriptor);
  return adapter ? adapter.allows(descriptor, url, platformSettings) : false;
}

/** True when a required setting of the platform is missing or invalid. */
export function missingSettings(
  descriptor: PlatformDescriptor,
  platformSettings: PlatformSettingsValues,
): boolean {
  return descriptor.settings.some((setting) => {
    const value = platformSettings?.[setting.key];
    if (value === undefined || value === '') return setting.required;
    return !settingValueValid(setting, value);
  });
}

export function settingValueValid(setting: PlatformDescriptor['settings'][number], value: string): boolean {
  if (typeof value !== 'string' || value.length === 0 || value.length > setting.maxLength) return false;
  let pattern: RegExp;
  try {
    pattern = new RegExp(setting.pattern);
  } catch {
    return false;
  }
  if (!pattern.test(value)) return false;
  return setting.type !== 'subdomain' || TENANT_PATTERN.test(value);
}
