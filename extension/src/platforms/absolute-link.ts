import { safeHttpsUrl } from '@benefits-scanner/schema';
import { type ClientAdapter, type LinkResult, NO_LINK } from './types.ts';

export const absoluteLinkAdapter: ClientAdapter = {
  id: 'absolute-link@1',
  buildUrl(descriptor, link): LinkResult {
    if (descriptor.link.kind !== 'absolute' || link.kind !== 'absolute') return NO_LINK;
    if (descriptor.link.allowedOrigins.length === 0) return NO_LINK;
    const url = safeHttpsUrl(link.url, descriptor.link.allowedOrigins);
    return url ? { url, needsSettings: false } : NO_LINK;
  },
  allows(descriptor, url): boolean {
    if (descriptor.link.kind !== 'absolute' || descriptor.link.allowedOrigins.length === 0) return false;
    return safeHttpsUrl(url, descriptor.link.allowedOrigins) === url;
  },
};
