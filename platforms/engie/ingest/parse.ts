/**
 * Overview page → embedded deal list. The public, signed-out page `/nl/voordelen/` carries the whole
 * catalogue as a JSON object literal assigned to `jsAppConfig['b2c-benefit-platform-app'].content`
 * (the Vue app renders from it; there is no separate API). Pure: no I/O.
 */
import { AdapterError } from '@benefits-scanner/backend/contract';

const MARKER = "jsAppConfig['b2c-benefit-platform-app'].content";
const MAX_JSON_CHARS = 6 * 1024 * 1024;
export const SLUG = /^[A-Za-z0-9._-]{1,120}$/;

export interface Category {
  key: string;
  label: string;
  url: string;
}

/** One validated deal as published by Engie (field names follow the source). */
export interface Deal {
  slug: string;
  name: string;
  category: Category;
  title: string;
  titleDetail: string;
  description: string;
  descriptionShowMore: string;
  descriptions: string[];
  promotionType: string;
  promotionValue: string | null;
  promotionLabel: string[];
  linkType: string;
  linkTypeexternal: string | null;
  disabled: boolean;
  startDate: number | null;
  endDate: number | null;
  endDateIncluded: boolean;
}

export interface Malformed {
  /** Source slug when it is usable as an id (the entry is then quarantined), else null (skipped). */
  slug: string | null;
  reason: string;
}

export interface Overview {
  categories: Category[];
  deals: Deal[];
  malformed: Malformed[];
  /** Entries whose slug repeats an earlier one (the site opens the first; later ones are skipped). */
  duplicates: string[];
  /** Raw entries in the page. */
  entries: number;
}

/** True when the page carries the embedded deal data at all (cheap check before parsing). */
export const hasContent = (html: string): boolean => html.includes(MARKER);

/** Balanced `{…}` starting at `start`, honouring JSON strings and escapes. */
function objectLiteral(source: string, start: number): string | null {
  let depth = 0;
  let inString = false;
  for (let i = start; i < source.length && i - start <= MAX_JSON_CHARS; i++) {
    const ch = source[i];
    if (inString) {
      if (ch === '\\') i++;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  return null;
}

/** The raw `content` object of the overview page; throws AdapterError when absent or unparseable. */
export function extractContent(html: string): Record<string, unknown> {
  const at = html.indexOf(MARKER);
  if (at < 0) throw new AdapterError('content_missing', 'Embedded deal data not found on the overview page');
  const open = html.indexOf('{', at + MARKER.length);
  const between = open < 0 ? '' : html.slice(at + MARKER.length, open);
  if (open < 0 || !/^\s*=\s*$/.test(between)) {
    throw new AdapterError('content_missing', 'Embedded deal data has an unexpected shape');
  }
  const literal = objectLiteral(html, open);
  if (!literal) throw new AdapterError('content_unparseable', 'Embedded deal data is not terminated');
  let value: unknown;
  try {
    value = JSON.parse(literal);
  } catch (error) {
    throw new AdapterError(
      'content_unparseable',
      `Embedded deal data is not JSON: ${(error as Error).message}`,
    );
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new AdapterError('content_unparseable', 'Embedded deal data is not an object');
  }
  return value as Record<string, unknown>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const str = (value: unknown): string => (typeof value === 'string' ? value : '');
const optionalStr = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() ? value.trim() : null;
const epoch = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && Math.abs(value) < 8.64e15 ? value : null;

function categoriesOf(raw: unknown): Map<string, Category> {
  const map = new Map<string, Category>();
  if (!isRecord(raw)) return map;
  for (const [key, entry] of Object.entries(raw)) {
    if (!isRecord(entry)) continue;
    const label = optionalStr(entry.label);
    const url = optionalStr(entry.url);
    if (label && url && SLUG.test(url)) map.set(key, { key, label, url });
  }
  return map;
}

function deal(raw: unknown, category: Category): Deal | Malformed {
  if (!isRecord(raw)) return { slug: null, reason: 'geen object' };
  const rawSlug = typeof raw.url === 'string' ? raw.url.trim() : '';
  const slug = SLUG.test(rawSlug) ? rawSlug : null;
  if (!slug) return { slug: null, reason: 'ongeldige of ontbrekende url (alias)' };
  const name = optionalStr(raw.name);
  if (!name) return { slug, reason: 'naam ontbreekt' };
  if (raw.descriptions !== undefined && !Array.isArray(raw.descriptions)) {
    return { slug, reason: 'descriptions is geen lijst' };
  }
  for (const key of ['title', 'titleDetail', 'description', 'descriptionShowMore'] as const) {
    if (raw[key] !== undefined && raw[key] !== null && typeof raw[key] !== 'string') {
      return { slug, reason: `${key} is geen tekst` };
    }
  }
  if (raw.promotionLabel !== undefined && !Array.isArray(raw.promotionLabel)) {
    return { slug, reason: 'promotionLabel is geen lijst' };
  }
  return {
    slug,
    name,
    category,
    title: str(raw.title).trim(),
    titleDetail: str(raw.titleDetail).trim(),
    description: str(raw.description),
    descriptionShowMore: str(raw.descriptionShowMore),
    descriptions: ((raw.descriptions as unknown[] | undefined) ?? []).filter(
      (step): step is string => typeof step === 'string',
    ),
    promotionType: str(raw.promotionType).trim(),
    promotionValue:
      typeof raw.promotionValue === 'number' ? String(raw.promotionValue) : optionalStr(raw.promotionValue),
    promotionLabel: ((raw.promotionLabel as unknown[] | undefined) ?? [])
      .map((label) => (isRecord(label) ? str(label.promotionContent).trim() : ''))
      .filter(Boolean),
    linkType: str(raw.linkType).trim(),
    linkTypeexternal: optionalStr(raw.linkTypeexternal),
    disabled: raw.disabled === true,
    startDate: epoch(raw.startDate),
    endDate: epoch(raw.endDate),
    endDateIncluded: raw.endDateIncluded !== false,
  };
}

/** Parse the overview HTML into categories and validated deals (malformed entries reported, not thrown). */
export function parseOverview(html: string): Overview {
  const content = extractContent(html);
  const categories = categoriesOf(content.categories);
  const benefits = content.benefits;
  if (!isRecord(benefits))
    throw new AdapterError('content_unparseable', 'Embedded deal data has no benefits');
  const overview: Overview = {
    categories: [...categories.values()],
    deals: [],
    malformed: [],
    duplicates: [],
    entries: 0,
  };
  const seen = new Set<string>();
  for (const [key, list] of Object.entries(benefits)) {
    if (!Array.isArray(list)) {
      overview.malformed.push({ slug: null, reason: `categorie ${key} is geen lijst` });
      continue;
    }
    const category = categories.get(key);
    for (const raw of list) {
      overview.entries++;
      const parsed: Deal | Malformed = category
        ? deal(raw, category)
        : { slug: null, reason: `onbekende categorie ${key}` };
      const id = parsed.slug?.toLowerCase();
      if (id && seen.has(id)) {
        overview.duplicates.push(parsed.slug as string);
        continue;
      }
      if (id) seen.add(id);
      if ('reason' in parsed) overview.malformed.push(parsed);
      else overview.deals.push(parsed);
    }
  }
  if (overview.entries === 0) throw new AdapterError('no_deals', 'The overview page lists no deals');
  return overview;
}
