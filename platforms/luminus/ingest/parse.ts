/**
 * Luminus Extras overview page → raw Sanity `extrasItem` documents. Pure, no I/O.
 *
 * The server-rendered page embeds the full Sanity documents of every deal in its Next.js flight data
 * (`self.__next_f.push`). The visible HTML is only used as a cross-check (card links and the
 * "Ontdek hier de <n> Luminus Extras-klantvoordelen" counter).
 */
import { findObject, flightRows, flightStream, resolveFlight } from './rsc.ts';
import { OVERVIEW_PATH } from './urls.ts';

export type RawItem = Record<string, unknown>;

export interface Overview {
  /** `page.items` of the `extrasOverviewPage` document, in page order (entries may be malformed). */
  items: unknown[];
  pageId: string | null;
  /** Number in the visible "Ontdek hier de <n> …" counter, or null when absent. */
  listedCount: number | null;
  /** Deal slugs linked from the visible cards (`/nl/prive/extras/<slug>/`), unique, page order. */
  cardSlugs: string[];
  /** `https://cdn.sanity.io/images/<project>/<dataset>/` seen in the page, for logo URLs; else null. */
  imageBase: string | null;
}

export class OverviewError extends Error {
  readonly reason: string;
  constructor(reason: string, message: string) {
    super(message);
    this.name = 'OverviewError';
    this.reason = reason;
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

const isOverviewPage = (value: Record<string, unknown>): boolean =>
  value._type === 'extrasOverviewPage' && Array.isArray(value.items);

const COUNTER = /data-testid="extras-found"[^>]*>[^<]*?(\d{1,4})[^<]*</;
const CARD = new RegExp(`href="${OVERVIEW_PATH.replace(/\//g, '\\/')}([A-Za-z0-9_-]{1,100})\\/"`, 'g');
const IMAGE_BASE = /https:\/\/cdn\.sanity\.io\/images\/([a-z0-9]{1,32})\/(~?[a-z0-9_-]{1,64})\//;

export function parseOverview(html: string): Overview {
  const stream = flightStream(html);
  if (!stream) throw new OverviewError('no_flight_data', 'Overview page has no Next.js flight data');
  const rows = flightRows(stream);
  const texts = new Map(rows.filter((row) => row.text).map((row) => [row.id, row.payload]));
  let page: Record<string, unknown> | null = null;
  for (const row of rows) {
    if (row.text || !row.payload.includes('extrasOverviewPage')) continue;
    let value: unknown;
    try {
      value = JSON.parse(row.payload);
    } catch {
      continue;
    }
    const found = findObject(value, isOverviewPage);
    if (found) {
      page = resolveFlight(found, texts) as Record<string, unknown>;
      break;
    }
  }
  if (!page) throw new OverviewError('no_overview_page', 'No extrasOverviewPage document in flight data');

  const listed = COUNTER.exec(html)?.[1];
  const cardSlugs = [...new Set([...html.matchAll(CARD)].map((match) => match[1] as string))];
  const image = IMAGE_BASE.exec(html);
  return {
    items: page.items as unknown[],
    pageId: typeof page._id === 'string' ? page._id : null,
    listedCount: listed === undefined ? null : Number(listed),
    cardSlugs,
    imageBase: image ? `https://cdn.sanity.io/images/${image[1]}/${image[2]}/` : null,
  };
}

/** A raw item that at least looks like a Sanity Extras document (shape checks happen in normalize). */
export const isExtrasItem = (value: unknown): value is RawItem =>
  isRecord(value) && value._type === 'extrasItem';
