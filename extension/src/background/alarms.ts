/** 24 h sync alarm, startup sync when the index is stale, onboarding on install, housekeeping. */
import { type Ctx, DAY_MS } from './env.ts';
import { readIndex, readSettings, readTabStates, writeTabState } from './store.ts';
import { syncAll } from './sync.ts';
import { refreshAllTabs } from './tabs.ts';

export const SYNC_ALARM = 'benefits-scanner-sync';
export const SYNC_PERIOD_MINUTES = 24 * 60;

export async function ensureAlarm(ctx: Ctx): Promise<void> {
  const existing = await ctx.chrome.alarms.get(SYNC_ALARM);
  if (existing?.periodInMinutes === SYNC_PERIOD_MINUTES) return;
  await ctx.chrome.alarms.create(SYNC_ALARM, {
    delayInMinutes: SYNC_PERIOD_MINUTES,
    periodInMinutes: SYNC_PERIOD_MINUTES,
  });
}

export async function indexIsStale(ctx: Ctx): Promise<boolean> {
  const cached = await readIndex(ctx);
  if (!cached) return true;
  const age = ctx.now() - (Date.parse(cached.receivedAt) || 0);
  return age < 0 || age >= DAY_MS;
}

/** Sync when enabled platforms exist and the index is older than 24 h. */
export async function syncIfStale(ctx: Ctx): Promise<boolean> {
  const settings = await readSettings(ctx);
  if (settings.enabledPlatforms.length === 0 || !(await indexIsStale(ctx))) return false;
  await syncAll(ctx);
  await refreshAllTabs(ctx);
  return true;
}

export async function onAlarm(ctx: Ctx, alarm: chrome.alarms.Alarm): Promise<void> {
  if (alarm.name !== SYNC_ALARM) return;
  const settings = await readSettings(ctx);
  if (settings.enabledPlatforms.length) {
    await syncAll(ctx, { force: true });
    await refreshAllTabs(ctx);
  }
  await pruneTabStates(ctx);
}

/** Drop per-tab session state of tabs that no longer exist. */
export async function pruneTabStates(ctx: Ctx): Promise<void> {
  const states = await readTabStates(ctx);
  const ids = Object.keys(states);
  if (!ids.length) return;
  const open = new Set((await ctx.chrome.tabs.query({})).map((tab) => String(tab.id)));
  for (const id of ids) if (!open.has(id)) await writeTabState(ctx, Number(id), null);
}

export async function onInstalled(ctx: Ctx, details: chrome.runtime.InstalledDetails): Promise<void> {
  await ensureAlarm(ctx);
  if (details.reason === 'install') {
    const settings = await readSettings(ctx);
    if (!settings.onboardingDone) await ctx.chrome.runtime.openOptionsPage();
  } else {
    await syncIfStale(ctx);
  }
}
