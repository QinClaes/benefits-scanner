import type { PlanContext } from '@benefits-scanner/backend/contract';
import { brusselsDate, parseInstant } from '@benefits-scanner/schema';

export const SOURCE_KEY = 'overview';
export const SOURCE_KEYS = Object.freeze([SOURCE_KEY] as const);

/**
 * The overview is due once per Brussels calendar day: deals start and end on Brussels midnights, so a
 * daily read keeps validity honest. A failed day stays due (the runner only records success on `ok`).
 */
export function dueSources(ctx: PlanContext): string[] {
  if (ctx.force) return [SOURCE_KEY];
  const last = parseInstant(ctx.schedule.get(SOURCE_KEY)?.lastSuccessAt ?? null);
  if (last === null) return [SOURCE_KEY];
  return brusselsDate(ctx.now().getTime()) > brusselsDate(last) ? [SOURCE_KEY] : [];
}
