import { XMLParser, XMLValidator } from 'fast-xml-parser';
import { sourceLink, walkHtml } from './content.ts';
import { editionOf, isEditionUrl, isSitemapUrl, promotionUrl } from './urls.ts';

export interface CandidateSource {
  type: 'sitemap' | 'magazine';
  url: string;
  checkedAt: string;
  edition?: string;
  page?: number;
}

export interface Candidate {
  url: string;
  source: CandidateSource;
}

export const MAX_EDITIONS = 24;
export const MAX_CANDIDATES = 1000;
export const MAX_SITEMAP_URLS = 5000;
export const MAX_SITEMAP_CHILDREN = 20;

const xmlParser = new XMLParser({
  ignoreAttributes: true,
  removeNSPrefix: true,
  parseTagValue: false,
  processEntities: false,
  isArray: (name) => name === 'url' || name === 'sitemap',
});

const locs = (entries: unknown): unknown[] | null =>
  Array.isArray(entries)
    ? entries.map((entry) =>
        entry && typeof entry === 'object' ? (entry as { loc?: unknown }).loc : undefined,
      )
    : null;

export interface SitemapResult {
  candidates: Candidate[];
  children: string[];
  excluded: number;
}

/** Sitemap or sitemap index → promotion candidates / approved child sitemaps. DTDs are refused. */
export function parseSitemap(xml: string, sourceUrl: string, checkedAt: string): SitemapResult {
  if (typeof xml !== 'string' || xml.length > 4 * 1024 * 1024 || /<!\s*(?:DOCTYPE|ENTITY)/i.test(xml)) {
    throw new Error('Unsafe or excessive sitemap XML');
  }
  if (!isSitemapUrl(sourceUrl) || XMLValidator.validate(xml) !== true) throw new Error('Invalid sitemap');
  const doc = xmlParser.parse(xml) as Record<string, { sitemap?: unknown; url?: unknown } | undefined>;
  if (doc.sitemapindex) {
    const entries = locs(doc.sitemapindex.sitemap);
    if (!entries?.length || entries.length > MAX_SITEMAP_CHILDREN) throw new Error('Invalid sitemap index');
    const children = entries.map((loc) => {
      if (typeof loc !== 'string' || !isSitemapUrl(loc.trim())) throw new Error('Unapproved child sitemap');
      return loc.trim();
    });
    return { candidates: [], children, excluded: 0 };
  }
  const entries = locs(doc.urlset?.url);
  if (!entries?.length || entries.length > MAX_SITEMAP_URLS)
    throw new Error('Empty or invalid sitemap URL set');
  const candidates: Candidate[] = [];
  let excluded = 0;
  for (const loc of entries) {
    if (typeof loc !== 'string') throw new Error('Missing sitemap URL');
    const url = promotionUrl(loc.trim());
    if (url) candidates.push({ url, source: { type: 'sitemap', url: sourceUrl, checkedAt } });
    else excluded++;
  }
  return { candidates, children: [], excluded };
}

/** Approved CeraSelect/ENJOY edition links in the magazine index (other magazines are ignored). */
export function discoverEditions(html: string, sourceUrl: string): string[] {
  const urls = new Set<string>();
  walkHtml(html, (node, attrs) => {
    if (node.nodeName !== 'a') return;
    const url = sourceLink(attrs.href, sourceUrl);
    if (url && isEditionUrl(url)) urls.add(url);
  });
  if (!urls.size || urls.size > MAX_EDITIONS) throw new Error('Empty or excessive magazine edition index');
  return [...urls].sort();
}

export interface MagazineResult {
  candidates: Candidate[];
  malformedLinks: number;
}

/** Promotion links in one In5 edition, with page numbers; malformed links are counted, never repaired. */
export function discoverMagazine(html: string, sourceUrl: string, checkedAt: string): MagazineResult {
  if (!isEditionUrl(sourceUrl)) throw new Error('Unapproved magazine edition');
  const edition = editionOf(sourceUrl);
  const candidates: Candidate[] = [];
  const seen = new Set<string>();
  let malformedLinks = 0;
  walkHtml(html, (node, attrs, page) => {
    if (node.nodeName !== 'a') return;
    const resolved = sourceLink(attrs.href, sourceUrl);
    if (!resolved && attrs.href?.includes('voordelen.cera.coop')) malformedLinks++;
    const url = resolved ? promotionUrl(resolved) : null;
    if (!url || seen.has(`${url}:${page}`)) return;
    seen.add(`${url}:${page}`);
    const source: CandidateSource = { type: 'magazine', url: sourceUrl, checkedAt, edition };
    if (page !== null) source.page = page;
    candidates.push({ url, source });
  });
  if (candidates.length > MAX_CANDIDATES) throw new Error('Excessive magazine candidates');
  return { candidates, malformedLinks };
}
