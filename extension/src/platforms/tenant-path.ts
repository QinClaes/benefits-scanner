import { safeHttpsUrl, safeRelativePath, tenantOrigin } from '@benefits-scanner/schema';
import { type ClientAdapter, type LinkResult, NO_LINK, type PlatformSettingsValues } from './types.ts';

/** Hard upper bound regardless of the descriptor pattern: one DNS label. */
export const TENANT_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;

type Descriptor = Parameters<ClientAdapter['buildUrl']>[0];

/** Origin for the user's tenant, or null when the setting is missing/invalid. */
export function tenantOriginFor(descriptor: Descriptor, settings: PlatformSettingsValues): string | null {
  if (descriptor.link.kind !== 'tenant-path') return null;
  const setting = descriptor.settings.find((s) => s.key === 'tenant');
  const tenant = settings?.tenant;
  if (!setting || typeof tenant !== 'string' || !TENANT_PATTERN.test(tenant)) return null;
  return tenantOrigin(descriptor.link.hostTemplate, tenant, setting.pattern, setting.maxLength);
}

export const tenantPathAdapter: ClientAdapter = {
  id: 'tenant-path@1',
  buildUrl(descriptor, link, settings): LinkResult {
    if (descriptor.link.kind !== 'tenant-path' || link.kind !== 'tenant-path') return NO_LINK;
    const path = safeRelativePath(link.path);
    if (!path) return NO_LINK;
    const origin = tenantOriginFor(descriptor, settings);
    if (!origin) return { url: null, needsSettings: true };
    let url: URL;
    try {
      url = new URL(path, `${origin}/`);
    } catch {
      return NO_LINK;
    }
    if (url.origin !== origin) return NO_LINK;
    const safe = safeHttpsUrl(url.href, [origin]);
    return safe ? { url: safe, needsSettings: false } : NO_LINK;
  },
  allows(descriptor, url, settings): boolean {
    const origin = tenantOriginFor(descriptor, settings);
    return origin !== null && safeHttpsUrl(url, [origin]) === url;
  },
};
