/**
 * Tab evaluation: hostname → matches → badge (+ toast according to `toastMode`).
 * Per-tab state lives in chrome.storage.session; the "daily" mode uses `toastSeen.v1` (local).
 */
import { brusselsDate, type UiLanguage } from '@benefits-scanner/schema';
import { getToastMessages } from '../i18n/index.ts';
import type { PlatformGroup, ToastPayload } from '../shared/messages.ts';
import { type Ctx, DAY_MS } from './env.ts';
import { type Catalog, getCatalog, lookupUrl } from './host-index.ts';
import { uiLanguage } from './language.ts';
import {
  markToastSeen,
  readSaved,
  readTabState,
  readToastSeen,
  type TabState,
  writeTabState,
} from './store.ts';
import { groupViews, type ViewContext } from './views.ts';

export const BADGE_COLOR = '#5f6368';
export const BADGE_TEXT_COLOR = '#ffffff';
export const TOAST_MAX_PER_GROUP = 5;
export const ALL_SITES = ['https://*/*', 'http://*/*'];

export type EvaluationReason = 'complete' | 'url' | 'activated' | 'refresh';

export interface EvaluationResult {
  hostname: string | null;
  count: number;
  toast: boolean;
}

export async function viewContext(ctx: Ctx, catalog: Catalog): Promise<ViewContext> {
  return { settings: catalog.settings, saved: new Set(await readSaved(ctx)), now: ctx.now() };
}

export async function tabGroups(
  ctx: Ctx,
  url: string | undefined,
): Promise<{ hostname: string | null; groups: PlatformGroup[]; catalog: Catalog }> {
  const catalog = await getCatalog(ctx);
  const { hostname, matches } = lookupUrl(catalog, url);
  if (!matches.length) return { hostname, groups: [], catalog };
  return { hostname, groups: groupViews(catalog, matches, await viewContext(ctx, catalog)), catalog };
}

function originPattern(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    return `${parsed.protocol}//${parsed.hostname}/*`;
  } catch {
    return null;
  }
}

export async function hasHostPermission(ctx: Ctx, url: string): Promise<boolean> {
  const origin = originPattern(url);
  if (!origin) return false;
  try {
    return await ctx.chrome.permissions.contains({ origins: [origin] });
  } catch {
    return false;
  }
}

export async function setBadge(ctx: Ctx, tabId: number, count: number): Promise<void> {
  const action = ctx.chrome.action;
  try {
    await action.setBadgeText({ tabId, text: count > 0 ? (count > 99 ? '99+' : String(count)) : '' });
    if (count > 0) {
      await action.setBadgeBackgroundColor({ tabId, color: BADGE_COLOR });
      await action.setBadgeTextColor?.({ tabId, color: BADGE_TEXT_COLOR });
    }
  } catch {
    // The tab may have closed meanwhile.
  }
}

export function toastPayload(
  catalog: Catalog,
  hostname: string,
  groups: readonly PlatformGroup[],
  lang: UiLanguage,
): ToastPayload {
  return {
    language: lang,
    messages: getToastMessages(lang),
    hostname,
    groups: groups.map((group) => {
      const descriptor = catalog.platforms.get(group.platformId)?.descriptor;
      return {
        platformId: group.platformId,
        platformName: descriptor?.name[lang] ?? group.platformId,
        accentColor: descriptor?.accentColor ?? BADGE_COLOR,
        offers: group.offers.slice(0, TOAST_MAX_PER_GROUP),
        more: Math.max(0, group.offers.length - TOAST_MAX_PER_GROUP),
      };
    }),
  };
}

export async function injectToast(ctx: Ctx, tabId: number, payload: ToastPayload): Promise<boolean> {
  try {
    await ctx.chrome.scripting.executeScript({ target: { tabId }, files: ['content/toast.js'] });
    await ctx.chrome.scripting.executeScript({
      target: { tabId },
      func: (p: ToastPayload) => {
        (globalThis as { __benefitsScannerToast?: (payload: ToastPayload) => void }).__benefitsScannerToast?.(
          p,
        );
      },
      args: [payload],
    });
    return true;
  } catch {
    // Restricted pages (stores, PDF viewers, about:) or a navigation in between.
    return false;
  }
}

async function shouldToast(ctx: Ctx, catalog: Catalog, hostname: string, state: TabState): Promise<boolean> {
  if (state.dismissed || state.toasted) return false;
  const mode = catalog.settings.toastMode;
  if (mode === 'badge_only') return false;
  if (mode === 'daily') {
    const seen = await readToastSeen(ctx);
    return seen[hostname] !== brusselsDate(ctx.now());
  }
  return true;
}

async function evaluateNow(
  ctx: Ctx,
  tabId: number,
  url: string | undefined,
  reason: EvaluationReason,
): Promise<EvaluationResult> {
  const { hostname, groups, catalog } = await tabGroups(ctx, url);
  const count = groups.reduce((sum, group) => sum + group.offers.length, 0);
  await setBadge(ctx, tabId, count);

  const previous = await readTabState(ctx, tabId);
  const sameHost = previous !== null && previous.hostname === hostname;
  // Dismissal holds while the tab stays on the same site. `toasted` is reset when a new document starts
  // loading (markLoading) or the site changes, so every_visit shows once per navigation.
  const state: TabState = {
    hostname,
    toasted: sameHost ? previous.toasted : false,
    dismissed: sameHost ? previous.dismissed : false,
  };

  let toast = false;
  if (
    reason === 'complete' &&
    hostname &&
    url &&
    count > 0 &&
    (await shouldToast(ctx, catalog, hostname, state))
  ) {
    if (await hasHostPermission(ctx, url)) {
      const lang = uiLanguage(catalog.settings, ctx.languages());
      toast = await injectToast(ctx, tabId, toastPayload(catalog, hostname, groups, lang));
      if (toast) {
        state.toasted = true;
        if (catalog.settings.toastMode === 'daily') {
          await markToastSeen(ctx, hostname, brusselsDate(ctx.now()), brusselsDate(ctx.now() - 7 * DAY_MS));
        }
      }
    }
  }
  await writeTabState(ctx, tabId, state);
  return { hostname, count, toast };
}

/** Serialise work per tab (onUpdated fires in bursts; loading/complete must stay ordered). */
function enqueue<T>(ctx: Ctx, tabId: number, task: () => Promise<T>): Promise<T> {
  const previous = ctx.state.tabQueues.get(tabId) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(task);
  const tail = run.catch(() => undefined);
  ctx.state.tabQueues.set(tabId, tail);
  void tail.then(() => {
    if (ctx.state.tabQueues.get(tabId) === tail) ctx.state.tabQueues.delete(tabId);
  });
  return run;
}

export function evaluateTab(
  ctx: Ctx,
  tabId: number,
  url: string | undefined,
  reason: EvaluationReason,
): Promise<EvaluationResult> {
  return enqueue(ctx, tabId, () => evaluateNow(ctx, tabId, url, reason));
}

/** A new document started loading in the tab: the previous toast is gone with it. */
export function markLoading(ctx: Ctx, tabId: number): Promise<void> {
  return enqueue(ctx, tabId, async () => {
    const previous = await readTabState(ctx, tabId);
    if (previous?.toasted) await writeTabState(ctx, tabId, { ...previous, toasted: false });
  });
}

export function dismissTab(ctx: Ctx, tabId: number): Promise<void> {
  return enqueue(ctx, tabId, async () => {
    const previous = await readTabState(ctx, tabId);
    await writeTabState(ctx, tabId, {
      hostname: previous?.hostname ?? null,
      toasted: previous?.toasted ?? false,
      dismissed: true,
    });
  });
}

export async function forgetTab(ctx: Ctx, tabId: number): Promise<void> {
  ctx.state.tabQueues.delete(tabId);
  await writeTabState(ctx, tabId, null);
}

/** Refresh badges of all tabs (after settings/feeds changed). Never toasts. */
export async function refreshAllTabs(ctx: Ctx): Promise<void> {
  let tabs: chrome.tabs.Tab[] = [];
  try {
    tabs = await ctx.chrome.tabs.query({});
  } catch {
    return;
  }
  await Promise.all(
    tabs.map((tab) =>
      tab.id === undefined ? undefined : evaluateTab(ctx, tab.id, tab.url, 'refresh').catch(() => undefined),
    ),
  );
}
