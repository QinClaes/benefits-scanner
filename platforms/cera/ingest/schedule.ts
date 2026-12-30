import type { PlanContext } from '@benefits-scanner/backend/contract';
import { OFFER_TIME_ZONE, parseInstant } from '@benefits-scanner/schema';
import { MAGAZINES, type MagazineFamily } from './urls.ts';

export const SOURCE_KEYS = Object.freeze(['webshop', 'sitemap', ...MAGAZINES] as const);
export type SourceKey = (typeof SOURCE_KEYS)[number];

export const WEBSHOP_INTERVAL_DAYS = 7;
/** Publication slots (month, day) per magazine family, as calendar dates in Europe/Brussels. */
export const MAGAZINE_SLOTS: Readonly<Record<MagazineFamily, readonly (readonly [number, number])[]>> =
  Object.freeze({
    CeraSelect: [
      [3, 31],
      [9, 30],
    ],
    Enjoy: [[5, 31]],
  });

interface Wall {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const formatter = new Intl.DateTimeFormat('en-GB', {
  timeZone: OFFER_TIME_ZONE,
  hourCycle: 'h23',
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
  hour: 'numeric',
  minute: 'numeric',
  second: 'numeric',
});

/** Wall-clock fields of an instant in Europe/Brussels. */
export function brusselsWall(ms: number): Wall {
  const parts = formatter.formatToParts(new Date(ms));
  const get = (type: string) => Number(parts.find((part) => part.type === type)?.value ?? Number.NaN);
  return {
    year: get('year'),
    month: get('month'),
    day: get('day'),
    hour: get('hour'),
    minute: get('minute'),
    second: get('second'),
  };
}

const offsetAt = (ms: number): number => {
  const w = brusselsWall(ms);
  return Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second) - (ms - (ms % 1000));
};

/** Instant of a Brussels wall-clock time (earlier occurrence on DST overlaps). */
export function brusselsInstant(
  year: number,
  month: number,
  day: number,
  hour = 0,
  minute = 0,
  second = 0,
): number {
  const local = Date.UTC(year, month - 1, day, hour, minute, second);
  const first = local - offsetAt(local);
  return local - offsetAt(first);
}

/** Start (00:00 Brussels) of the latest publication slot on or before `nowMs`. */
export function latestSlot(family: MagazineFamily, nowMs: number): number {
  const { year } = brusselsWall(nowMs);
  const slots = [year - 1, year]
    .flatMap((y) => MAGAZINE_SLOTS[family].map(([month, day]) => brusselsInstant(y, month, day)))
    .filter((slot) => slot <= nowMs)
    .sort((a, b) => a - b);
  return slots.at(-1) as number;
}

/** `YYYY-MM` of the latest slot; an edition older than this cannot fulfil the slot. */
export function latestSlotMonth(family: MagazineFamily, nowMs: number): string {
  const w = brusselsWall(latestSlot(family, nowMs));
  return `${w.year}-${String(w.month).padStart(2, '0')}`;
}

/** Last success + 7 calendar days at the same Brussels wall-clock time. */
export function webshopNextDue(lastSuccessMs: number): number {
  const w = brusselsWall(lastSuccessMs);
  return brusselsInstant(w.year, w.month, w.day + WEBSHOP_INTERVAL_DAYS, w.hour, w.minute, w.second);
}

const lastSuccess = (ctx: PlanContext, key: SourceKey): number | null =>
  parseInstant(ctx.schedule.get(key)?.lastSuccessAt ?? null);

/**
 * Due sources: webshop weekly (sitemap rides along), CeraSelect on 31 March + 30 September, ENJOY on
 * 31 May. A missed slot stays due until a success after it. `force` makes everything due.
 */
export function dueSources(ctx: PlanContext): SourceKey[] {
  if (ctx.force) return [...SOURCE_KEYS];
  const now = ctx.now().getTime();
  const due: SourceKey[] = [];
  const webshop = lastSuccess(ctx, 'webshop');
  if (webshop === null || now >= webshopNextDue(webshop)) due.push('webshop', 'sitemap');
  for (const family of MAGAZINES) {
    const last = lastSuccess(ctx, family);
    if (last === null || last < latestSlot(family, now)) due.push(family);
  }
  return due;
}
