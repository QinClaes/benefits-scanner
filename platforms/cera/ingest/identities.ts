import { createHash } from 'node:crypto';
import type { DomainCandidate, ScrapedOfferData } from '@benefits-scanner/backend/contract';
import { isIntermediary, validHostname } from '@benefits-scanner/matching';
import type { Relationship } from '@benefits-scanner/schema';
import registry from '../identities.json' with { type: 'json' };
import { promotionUrl, publicSourceUrl } from './urls.ts';

export const MAX_RULES = 20;
const FIELDS = new Set([
  'terms_and_conditions',
  'delivery_description',
  'location_description',
  'dates_description',
  'dates_summary',
  'delivery_summary',
  'location_summary',
]);

export interface ProductBinding {
  sku: string;
  localId: string;
  url: string;
  title: string;
  requiredRestriction?: string;
}

export interface ReferenceBinding {
  localId: string;
  url: string;
  source: { type: 'magazine' | 'sitemap'; url: string; page?: number };
}

export interface Identity {
  name: string;
  hosts: string[];
  relationship: Relationship;
  evidence: { url: string; excerpt: string; reviewedOn: string };
  products: ProductBinding[];
  references: ReferenceBinding[];
}

export interface DirectLink {
  sku: string;
  field: string;
  hostname: string;
}

export interface Registry {
  version: number;
  identities: Identity[];
  directLinks: DirectLink[];
}

export const hash32 = (value: string): string =>
  createHash('sha256').update(value).digest('hex').slice(0, 32);
export const skuLocalId = (sku: string): string => `sku:${hash32(sku)}`;
export const urlLocalId = (url: string): string => `url:${hash32(url)}`;

const fail = (message: string): never => {
  throw new TypeError(`identities.json: ${message}`);
};

/** Structural + evidence checks; the registry is Git-reviewed data, but never trusted blindly. */
export function validateRegistry(input: unknown): Registry {
  const value = input as Partial<Registry>;
  if (!value || !Array.isArray(value.identities) || !Array.isArray(value.directLinks)) fail('invalid shape');
  if (!Number.isInteger(value.version)) fail('missing version');
  for (const entry of value.identities as Identity[]) {
    if (typeof entry.name !== 'string' || !entry.name.trim() || entry.name.length > 200) fail('invalid name');
    if (!Array.isArray(entry.hosts) || !entry.hosts.length || entry.hosts.length > MAX_RULES)
      fail(`${entry.name}: hosts`);
    if (entry.relationship !== 'merchant' && entry.relationship !== 'direct_platform_benefit')
      fail(`${entry.name}: relationship`);
    for (const host of entry.hosts) {
      if (!validHostname(host)) fail(`${entry.name}: invalid host ${host}`);
      if (isIntermediary(host) && entry.relationship !== 'direct_platform_benefit')
        fail(`${entry.name}: intermediary ${host} must be direct_platform_benefit`);
    }
    if (
      !entry.evidence?.url?.startsWith('https://') ||
      !/^\d{4}-\d{2}-\d{2}$/.test(entry.evidence.reviewedOn ?? '')
    )
      fail(`${entry.name}: evidence`);
    if (!Array.isArray(entry.products) || !Array.isArray(entry.references)) fail(`${entry.name}: bindings`);
    if (!entry.products.length && !entry.references.length) fail(`${entry.name}: no bindings`);
    for (const p of entry.products) {
      if (p.localId !== skuLocalId(p.sku)) fail(`${entry.name}: product id does not match SKU ${p.sku}`);
      if (promotionUrl(p.url) !== p.url) fail(`${entry.name}: product URL ${p.url}`);
      if (typeof p.title !== 'string' || !p.title) fail(`${entry.name}: product title`);
    }
    for (const r of entry.references) {
      if (r.localId !== urlLocalId(r.url)) fail(`${entry.name}: reference id does not match ${r.url}`);
      if (promotionUrl(r.url) !== r.url) fail(`${entry.name}: reference URL ${r.url}`);
      if ((r.source.type !== 'magazine' && r.source.type !== 'sitemap') || !publicSourceUrl(r.source.url))
        fail(`${entry.name}: reference source`);
    }
  }
  for (const rule of value.directLinks as DirectLink[]) {
    if (!validHostname(rule.hostname) || isIntermediary(rule.hostname) || !FIELDS.has(rule.field))
      fail(`direct link ${rule.sku}`);
  }
  return value as Registry;
}

export const REGISTRY: Registry = validateRegistry(registry);

/** SKU for a pinned product id (used when a previous offer lacks adapter state). */
export function skuForLocalId(localId: string, source: Registry = REGISTRY): string | null {
  for (const entry of source.identities) {
    for (const p of entry.products) if (p.localId === localId) return p.sku;
  }
  return null;
}

export interface BindingInput {
  localId: string;
  sku: string | null;
  url: string;
  data: Pick<ScrapedOfferData, 'title' | 'redemption' | 'sources'>;
  /** Hostnames of links per product field (from the public product attributes). */
  linkHosts: Readonly<Record<string, readonly string[]>>;
}

/**
 * Reviewed host bindings for one record. Products bind by pinned id + exact title + exact Cera URL
 * (+ restriction wording) and need a catalogue observation; references bind by pinned id + URL + exact
 * source type/url/page and must not be products. Identity only, never availability.
 */
export function reviewedDomains(input: BindingInput, source: Registry = REGISTRY): DomainCandidate[] {
  const sources = input.data.sources ?? [];
  const restrictions = input.data.redemption?.restrictions ?? [];
  const catalogued = sources.some((s) => s.type === 'catalogue' && s.url === input.url);
  const rules = new Map<string, DomainCandidate>();
  const add = (candidate: DomainCandidate) => {
    if (!rules.has(candidate.hostname) && rules.size < MAX_RULES) rules.set(candidate.hostname, candidate);
  };
  for (const entry of source.identities) {
    const product =
      input.sku !== null &&
      catalogued &&
      entry.products.some(
        (p) =>
          p.localId === input.localId &&
          p.sku === input.sku &&
          p.url === input.url &&
          p.title === input.data.title &&
          (!p.requiredRestriction ||
            restrictions.some((text) => text.includes(p.requiredRestriction as string))),
      );
    let evidenceUrl: string | undefined = product ? input.url : undefined;
    if (!product && input.sku === null && !catalogued) {
      for (const r of entry.references) {
        if (r.localId !== input.localId || r.url !== input.url) continue;
        const hit = sources.find(
          (s) =>
            s.type === r.source.type &&
            s.url === r.source.url &&
            (s.page ?? null) === (r.source.page ?? null),
        );
        if (hit) evidenceUrl = hit.url;
      }
    }
    if (!evidenceUrl) continue;
    for (const hostname of entry.hosts) {
      add({ hostname, includeSubdomains: false, relationship: entry.relationship, evidenceUrl });
    }
  }
  // Plain direct links last: a reviewed identity (e.g. a direct platform benefit) decides the relationship.
  if (input.sku) {
    for (const rule of source.directLinks) {
      if (rule.sku === input.sku && input.linkHosts[rule.field]?.includes(rule.hostname)) {
        add({
          hostname: rule.hostname,
          includeSubdomains: false,
          relationship: 'merchant',
          evidenceUrl: input.url,
        });
      }
    }
  }
  return [...rules.values()];
}
