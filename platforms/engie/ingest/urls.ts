export const ORIGIN = 'https://www.engie.be';
/** Public, signed-out overview page; it embeds the full deal list as JSON (`jsAppConfig[…].content`). */
export const OVERVIEW_URL = `${ORIGIN}/nl/voordelen/`;

const SEGMENT = /^[A-Za-z0-9._-]{1,120}$/;

/** Deep link of a deal: the SPA route `/nl/voordelen/detail/:category/:alias` (alias = deal `url`). */
export function detailUrl(categoryUrl: string | null, slug: string): string {
  if (!categoryUrl || !SEGMENT.test(categoryUrl) || !SEGMENT.test(slug)) return OVERVIEW_URL;
  return `${ORIGIN}/nl/voordelen/detail/${categoryUrl}/${slug}`;
}
