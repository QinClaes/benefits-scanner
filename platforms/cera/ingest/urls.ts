import { safeHttpsUrl } from '@benefits-scanner/schema';

export const CATALOGUE_ENDPOINT = 'https://catalog-service.adobe.io/graphql';
export const SHOP_ORIGIN = 'https://voordelen.cera.coop';
export const CORPORATE_ORIGIN = 'https://www.cera.coop';
export const MAGAZINE_ORIGIN = 'https://magazines.cera.coop';
export const STOREFRONT_URL = `${SHOP_ORIGIN}/alle-voordelen`;
export const SITEMAP_URL = `${SHOP_ORIGIN}/media/sitemap/sitemap_nl.xml`;
export const MAGAZINE_INDEX = `${CORPORATE_ORIGIN}/nl/particulieren/genieten-van-voordelen/magazines`;
export const PUBLIC_SOURCE_ORIGINS: readonly string[] = Object.freeze([
  SHOP_ORIGIN,
  CORPORATE_ORIGIN,
  MAGAZINE_ORIGIN,
]);

export const MAGAZINES = Object.freeze(['CeraSelect', 'Enjoy'] as const);
export type MagazineFamily = (typeof MAGAZINES)[number];

const SYSTEM_PATH =
  /^\/(?:app|lib|pkginfo|report|var|vendor|setup|update|index\.php|checkout|hyva_checkout|multishipping|mollie|customer|auth|sso|sales|wishlist|wishlists|productalert|newsletter|review|sendfriend|downloadable|rss|stores|voucheremail|productoptin|cera_productpickup|styleguide|magewire|catalog|catalogsearch|search|livesearch-product-listing)(?:\/|$)/i;
const PRIVATE_MEDIA = /^\/media\/(?:downloadable|customer|import|tmp|captcha)(?:\/|$)/i;
const SESSION_PARAMS = [
  'SID',
  '___store',
  '___from_store',
  'q',
  'product_list_limit',
  'product_list_order',
  'product_list_dir',
  'product_list_mode',
];
const UTILITY =
  /^(?:alle-voordelen|voordelen-in-de-kijker(?:-fr)?|de-voordelen-in-de-kijker|enjoy|privacy-policy-cookie-restriction-mode|service-unavailable|private-sales|reward-points|cookies?-settings-(?:nl|fr|de))$/i;
const CORPORATE_BENEFIT = /^nl\/particulieren\/genieten-van-voordelen\/voordelen-zoeken\/[^/]+$/;
const TRACKING = /^utm_(?:source|medium|campaign|content|term|id)$/i;
const EDITION_PATH = /^\/(?:CeraSelect|Enjoy)\/NL\/\d{4}\/\d{1,2}\/[a-zA-Z0-9_.-]+\.html$/;
const SITEMAP_PATH = /^\/media\/sitemap\/[a-zA-Z0-9_.-]+\.xml$/;

/** A public, signed-out Cera page: allowlisted origin, no system/account routes, no session parameters. */
export function publicSourceUrl(candidate: unknown): string | null {
  const safe = safeHttpsUrl(candidate, PUBLIC_SOURCE_ORIGINS);
  if (!safe) return null;
  const url = new URL(safe);
  let pathname: string;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    return null;
  }
  if (/%[0-9a-f]{2}/i.test(pathname) || pathname.includes('\\')) return null;
  if (url.origin === SHOP_ORIGIN) {
    if (SYSTEM_PATH.test(pathname) || PRIVATE_MEDIA.test(pathname)) return null;
    if (SESSION_PARAMS.some((key) => url.searchParams.has(key))) return null;
  }
  if (/\/(?:mijn-cera|mon-cera)(?:\/|$)/i.test(pathname)) return null;
  return safe;
}

/**
 * Canonical promotion URL: a single-segment webshop slug or an older first-party benefit page on www.cera.coop.
 * Only tracking parameters are tolerated (and stripped); anything else is not a promotion identity.
 */
export function promotionUrl(candidate: unknown): string | null {
  const safe = publicSourceUrl(candidate);
  if (!safe) return null;
  const url = new URL(safe);
  const slug = decodeURIComponent(url.pathname).replace(/^\/|\/$/g, '');
  const isWebshop =
    url.origin === SHOP_ORIGIN &&
    slug !== '' &&
    !slug.includes('/') &&
    !UTILITY.test(slug) &&
    !/\.(?:xml|txt|html?|pdf)$/i.test(slug);
  // Older magazines link to older first-party benefit pages. Keep these as separate candidates;
  // never guess a new webshop slug or merge by a similar brand name.
  const isCorporate = url.origin === CORPORATE_ORIGIN && CORPORATE_BENEFIT.test(slug);
  if (!isWebshop && !isCorporate) return null;
  for (const key of url.searchParams.keys()) if (!TRACKING.test(key)) return null;
  url.search = '';
  url.hash = '';
  url.pathname = `/${slug}`;
  return url.href;
}

export function magazineFamily(candidate: string): MagazineFamily | null {
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    return null;
  }
  if (url.origin !== MAGAZINE_ORIGIN || url.username || url.password || url.port) return null;
  return MAGAZINES.find((family) => url.pathname.startsWith(`/${family}/NL/`)) ?? null;
}

/** An approved CeraSelect/ENJOY Dutch edition page (no query, no fragment). */
export function isEditionUrl(candidate: string): boolean {
  if (!publicSourceUrl(candidate)) return false;
  const url = new URL(candidate);
  return !url.search && !url.hash && magazineFamily(url.href) !== null && EDITION_PATH.test(url.pathname);
}

export function isSitemapUrl(candidate: string): boolean {
  if (!publicSourceUrl(candidate)) return false;
  const url = new URL(candidate);
  return !url.search && !url.hash && url.origin === SHOP_ORIGIN && SITEMAP_PATH.test(url.pathname);
}

/** `CeraSelect/NL/2026/9` for an edition URL. */
export function editionOf(editionUrl: string): string {
  return new URL(editionUrl).pathname.split('/').slice(1, 5).join('/');
}

/** `2026-09` for an edition URL. */
export function editionPeriod(editionUrl: string): string {
  const [, , , year = '', month = ''] = new URL(editionUrl).pathname.split('/');
  return `${year}-${month.padStart(2, '0')}`;
}
