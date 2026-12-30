/** Curated domain overrides (platforms/benefitsatwork/overrides.json): shape check + lookup. */
import { normalizeHostname } from '@benefits-scanner/matching';

export interface OverrideEntry {
  offerId: string;
  name: string;
  /** Normalised hostnames; `[]` suppresses matching for the offer. */
  domains: string[];
  evidence: string[];
}

/** Throws on malformed input so a broken overrides.json fails the run instead of silently dropping entries. */
export function loadOverrides(raw: unknown): Map<string, OverrideEntry> {
  const fail = (msg: string): never => {
    throw new Error(`benefitsatwork overrides.json: ${msg}`);
  };
  if (typeof raw !== 'object' || raw === null || !Array.isArray((raw as { offers?: unknown }).offers)) {
    fail('expected { offers: [] }');
  }
  const out = new Map<string, OverrideEntry>();
  for (const [index, item] of ((raw as { offers: unknown[] }).offers ?? []).entries()) {
    const at = `offers[${index}]`;
    if (typeof item !== 'object' || item === null) fail(`${at}: expected an object`);
    const entry = item as Record<string, unknown>;
    const offerId = String(entry.offerId ?? '');
    if (!/^\d{1,12}$/.test(offerId)) fail(`${at}.offerId: expected a numeric id`);
    if (typeof entry.name !== 'string' || !entry.name.trim()) fail(`${at}.name: required`);
    if (!Array.isArray(entry.domains)) fail(`${at}.domains: expected an array`);
    const domains: string[] = [];
    for (const value of entry.domains as unknown[]) {
      const host = normalizeHostname(value);
      if (!host || host !== value) fail(`${at}.domains: "${String(value)}" is not a normalised hostname`);
      if (host && !domains.includes(host)) domains.push(host);
    }
    const evidence = Array.isArray(entry.evidence)
      ? (entry.evidence as unknown[]).filter(
          (u): u is string => typeof u === 'string' && u.startsWith('https://'),
        )
      : [];
    if (out.has(offerId)) fail(`${at}.offerId: duplicate ${offerId}`);
    out.set(offerId, { offerId, name: (entry.name as string).trim(), domains, evidence });
  }
  return out;
}

export function sameName(a: string, b: string): boolean {
  const norm = (s: string) => s.normalize('NFKC').toLocaleLowerCase('nl').replace(/\s+/g, ' ').trim();
  return norm(a) === norm(b);
}
