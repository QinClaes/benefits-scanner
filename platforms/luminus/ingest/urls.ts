/** Luminus URLs. Only the public Dutch residential Extras overview is fetched (docs/platforms/luminus.md). */
export const ORIGIN = 'https://www.luminus.be';
export const OVERVIEW_PATH = '/nl/prive/extras/';
export const OVERVIEW_URL = `${ORIGIN}${OVERVIEW_PATH}`;
export const ROBOTS_URL = `${ORIGIN}/robots.txt`;

/** Sanity slugs as used in the deal URLs (case-sensitive, e.g. `AEG`, `pizza_hut`). */
export const SLUG = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;

/** Absolute Luminus deal page for a slug, or null when the slug is not URL-safe. */
export function dealUrl(slug: unknown): string | null {
  if (typeof slug !== 'string' || !SLUG.test(slug)) return null;
  return `${ORIGIN}${OVERVIEW_PATH}${slug}/`;
}

/** Hosts of Luminus itself (site, login-gated Extras webshop, simulators): never a merchant domain. */
export const LUMINUS_DOMAIN = 'luminus.be';

/** Login-gated Luminus Extras partner webshop (never fetched; 302 to the My Luminus login). */
export const EXTRAS_SHOP_HOST = 'extras.luminus.be';
