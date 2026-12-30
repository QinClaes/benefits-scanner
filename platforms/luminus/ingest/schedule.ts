import type { PlanContext } from '@benefits-scanner/backend/contract';
import { OFFER_TIME_ZONE, parseInstant } from '@benefits-scanner/schema';

export const SOURCE_KEY = 'overview';
export const SOURCE_KEYS = Object.freeze([SOURCE_KEY] as const);

/** Daily task: due again 20 h after the last success (absorbs a late or retried previous run). */
export const DUE_AFTER_MS = 20 * 60 * 60 * 1000;

/** `overview` when never succeeded, ≥ 20 h since the last success, or forced; else nothing. */
export function dueSources(ctx: PlanContext): string[] {
  if (ctx.force) return [SOURCE_KEY];
  const last = parseInstant(ctx.schedule.get(SOURCE_KEY)?.lastSuccessAt ?? null);
  if (last === null) return [SOURCE_KEY];
  return ctx.now().getTime() - last >= DUE_AFTER_MS ? [SOURCE_KEY] : [];
}

const formatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: OFFER_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/** Calendar date (`YYYY-MM-DD`) of an instant in Europe/Brussels. */
export function brusselsDate(date: Date): string {
  return formatter.format(date);
}
