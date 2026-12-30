/**
 * Typed access to chrome.storage (versioned keys, see docs/extension.md § Storage) + migrations.
 * Only the background writes these keys.
 */
import {
  type FeedIndex,
  type PlatformFeed,
  type TranslationLanguage,
  type TranslationOverlay,
  UI_LANGUAGES,
} from '@benefits-scanner/schema';
import { DEFAULT_SETTINGS, type Settings, type SyncErrorCode, type ToastMode } from '../shared/messages.ts';
import type { Ctx } from './env.ts';
import { bundledIds } from './registry.ts';

export const KEYS = Object.freeze({
  meta: 'meta.v1',
  settings: 'settings.v1',
  index: 'index.v1',
  saved: 'saved.v1',
  syncStatus: 'syncStatus.v1',
  toastSeen: 'toastSeen.v1',
  feed: (platformId: string) => `feed.v1.${platformId}`,
  overlay: (platformId: string, lang: string) => `overlay.v1.${platformId}.${lang}`,
});

export const SESSION_KEYS = Object.freeze({
  /** `{ [tabId]: { hostname, toasted, dismissed } }` */
  tabs: 'tabs.v1',
});

export const STORAGE_VERSION = 1;
export const TOAST_MODES: readonly ToastMode[] = Object.freeze(['every_visit', 'daily', 'badge_only']);
const MAX_SAVED = 5000;
const OFFER_ID = /^[a-z0-9][a-zA-Z0-9._:-]{2,159}$/;
const ETAG = /^(?:W\/)?"[\x21\x23-\x7e]*"$/;

export interface CachedIndex {
  index: FeedIndex;
  etag: string | null;
  receivedAt: string;
}

export interface CachedFeed {
  feed: PlatformFeed;
  etag: string | null;
  sha256: string;
  receivedAt: string;
}

export interface CachedOverlay {
  overlay: TranslationOverlay;
  etag: string | null;
  sha256: string;
  receivedAt: string;
}

export interface PlatformSyncStatus {
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  error: SyncErrorCode | null;
}

export type SyncStatusMap = Record<string, PlatformSyncStatus>;

export interface TabState {
  hostname: string | null;
  toasted: boolean;
  dismissed: boolean;
}

type Area = chrome.storage.StorageArea;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

export function validEtag(value: unknown): string | null {
  return typeof value === 'string' && value.length <= 300 && ETAG.test(value) ? value : null;
}

async function getOne(area: Area, key: string): Promise<unknown> {
  const result = await area.get(key);
  return result[key];
}

// ---------------------------------------------------------------------------------------------
// Settings

/** Coerce anything stored or received into valid Settings (unknown platform ids are kept; see router). */
export function normalizeSettings(raw: unknown): Settings {
  const input = isRecord(raw) ? raw : {};
  const enabled = Array.isArray(input.enabledPlatforms)
    ? [
        ...new Set(
          input.enabledPlatforms.filter(
            (id): id is string => typeof id === 'string' && /^[a-z][a-z0-9-]{1,40}$/.test(id),
          ),
        ),
      ]
    : [];
  const platformSettings: Record<string, Record<string, string>> = {};
  if (isRecord(input.platformSettings)) {
    for (const [id, values] of Object.entries(input.platformSettings)) {
      if (!/^[a-z][a-z0-9-]{1,40}$/.test(id) || !isRecord(values)) continue;
      const clean: Record<string, string> = {};
      for (const [key, value] of Object.entries(values)) {
        if (/^[a-z][a-zA-Z0-9]{0,39}$/.test(key) && typeof value === 'string' && value.length <= 253) {
          clean[key] = value;
        }
      }
      platformSettings[id] = clean;
    }
  }
  const uiLanguage =
    input.uiLanguage === 'auto' || (UI_LANGUAGES as readonly unknown[]).includes(input.uiLanguage)
      ? (input.uiLanguage as Settings['uiLanguage'])
      : DEFAULT_SETTINGS.uiLanguage;
  const toastMode = (TOAST_MODES as readonly unknown[]).includes(input.toastMode)
    ? (input.toastMode as ToastMode)
    : DEFAULT_SETTINGS.toastMode;
  return {
    enabledPlatforms: enabled,
    platformSettings,
    uiLanguage,
    toastMode,
    translateOffers: typeof input.translateOffers === 'boolean' ? input.translateOffers : false,
    onboardingDone: typeof input.onboardingDone === 'boolean' ? input.onboardingDone : false,
  };
}

/** Stored settings; ids of platforms this build no longer bundles (e.g. a removed platform) are dropped. */
export async function readSettings(ctx: Ctx): Promise<Settings> {
  const settings = normalizeSettings(await getOne(ctx.chrome.storage.local, KEYS.settings));
  const bundled = new Set(bundledIds());
  settings.enabledPlatforms = settings.enabledPlatforms.filter((id) => bundled.has(id));
  return settings;
}

export async function writeSettings(ctx: Ctx, settings: Settings): Promise<void> {
  await ctx.chrome.storage.local.set({ [KEYS.settings]: settings });
}

// ---------------------------------------------------------------------------------------------
// Index / feeds / overlays

function looksLikeIndex(value: unknown): value is CachedIndex {
  return (
    isRecord(value) &&
    isRecord(value.index) &&
    value.index.schemaVersion === 2 &&
    Array.isArray(value.index.platforms) &&
    typeof value.receivedAt === 'string'
  );
}

function looksLikeFeed(value: unknown, platformId: string): value is CachedFeed {
  return (
    isRecord(value) &&
    isRecord(value.feed) &&
    value.feed.schemaVersion === 2 &&
    value.feed.platformId === platformId &&
    Array.isArray(value.feed.offers) &&
    typeof value.sha256 === 'string' &&
    typeof value.receivedAt === 'string'
  );
}

function looksLikeOverlay(value: unknown, platformId: string, lang: string): value is CachedOverlay {
  return (
    isRecord(value) &&
    isRecord(value.overlay) &&
    value.overlay.schemaVersion === 1 &&
    value.overlay.platformId === platformId &&
    value.overlay.language === lang &&
    isRecord(value.overlay.offers) &&
    typeof value.sha256 === 'string'
  );
}

export async function readIndex(ctx: Ctx): Promise<CachedIndex | null> {
  const value = await getOne(ctx.chrome.storage.local, KEYS.index);
  return looksLikeIndex(value) ? value : null;
}

export async function writeIndex(ctx: Ctx, value: CachedIndex): Promise<void> {
  await ctx.chrome.storage.local.set({ [KEYS.index]: value });
}

export async function readFeed(ctx: Ctx, platformId: string): Promise<CachedFeed | null> {
  const value = await getOne(ctx.chrome.storage.local, KEYS.feed(platformId));
  return looksLikeFeed(value, platformId) ? value : null;
}

export async function readFeeds(ctx: Ctx, platformIds: readonly string[]): Promise<Map<string, CachedFeed>> {
  const keys = platformIds.map((id) => KEYS.feed(id));
  const result = keys.length ? await ctx.chrome.storage.local.get(keys) : {};
  const feeds = new Map<string, CachedFeed>();
  for (const id of platformIds) {
    const value = result[KEYS.feed(id)];
    if (looksLikeFeed(value, id)) feeds.set(id, value);
  }
  return feeds;
}

export async function writeFeed(ctx: Ctx, platformId: string, value: CachedFeed): Promise<void> {
  await ctx.chrome.storage.local.set({ [KEYS.feed(platformId)]: value });
}

export async function readOverlay(ctx: Ctx, platformId: string, lang: string): Promise<CachedOverlay | null> {
  const value = await getOne(ctx.chrome.storage.local, KEYS.overlay(platformId, lang));
  return looksLikeOverlay(value, platformId, lang) ? value : null;
}

export async function writeOverlay(
  ctx: Ctx,
  platformId: string,
  lang: TranslationLanguage,
  value: CachedOverlay,
): Promise<void> {
  await ctx.chrome.storage.local.set({ [KEYS.overlay(platformId, lang)]: value });
}

/** Delete cached overlays of a platform; `keep` names a language whose overlay should stay. */
export async function deleteOverlays(ctx: Ctx, platformId: string, keep?: string): Promise<void> {
  const all = await ctx.chrome.storage.local.get(null);
  const prefix = `overlay.v1.${platformId}.`;
  const doomed = Object.keys(all).filter((key) => key.startsWith(prefix) && key !== `${prefix}${keep ?? ''}`);
  if (doomed.length) await ctx.chrome.storage.local.remove(doomed);
}

/** Remove everything cached for a platform (used when the user disables it). */
export async function deletePlatformData(ctx: Ctx, platformId: string): Promise<void> {
  await ctx.chrome.storage.local.remove(KEYS.feed(platformId));
  await deleteOverlays(ctx, platformId);
  const status = await readSyncStatus(ctx);
  if (status[platformId]) {
    delete status[platformId];
    await ctx.chrome.storage.local.set({ [KEYS.syncStatus]: status });
  }
}

// ---------------------------------------------------------------------------------------------
// Sync status

export async function readSyncStatus(ctx: Ctx): Promise<SyncStatusMap> {
  const value = await getOne(ctx.chrome.storage.local, KEYS.syncStatus);
  const out: SyncStatusMap = {};
  if (!isRecord(value)) return out;
  for (const [id, entry] of Object.entries(value)) {
    if (!isRecord(entry)) continue;
    out[id] = {
      lastAttemptAt: typeof entry.lastAttemptAt === 'string' ? entry.lastAttemptAt : null,
      lastSuccessAt: typeof entry.lastSuccessAt === 'string' ? entry.lastSuccessAt : null,
      error: typeof entry.error === 'string' ? (entry.error as SyncErrorCode) : null,
    };
  }
  return out;
}

export async function updateSyncStatus(
  ctx: Ctx,
  platformId: string,
  patch: Partial<PlatformSyncStatus>,
): Promise<void> {
  const all = await readSyncStatus(ctx);
  const previous = all[platformId] ?? { lastAttemptAt: null, lastSuccessAt: null, error: null };
  all[platformId] = { ...previous, ...patch };
  await ctx.chrome.storage.local.set({ [KEYS.syncStatus]: all });
}

// ---------------------------------------------------------------------------------------------
// Saved offers

export async function readSaved(ctx: Ctx): Promise<string[]> {
  const value = await getOne(ctx.chrome.storage.local, KEYS.saved);
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((id): id is string => typeof id === 'string' && OFFER_ID.test(id)))].slice(
    0,
    MAX_SAVED,
  );
}

export async function setSaved(ctx: Ctx, offerId: string, saved: boolean): Promise<boolean> {
  if (!OFFER_ID.test(offerId)) throw new Error('Invalid offer id');
  const ids = new Set(await readSaved(ctx));
  if (saved) {
    if (!ids.has(offerId) && ids.size >= MAX_SAVED) throw new Error('Saved-offer limit reached');
    ids.add(offerId);
  } else ids.delete(offerId);
  await ctx.chrome.storage.local.set({ [KEYS.saved]: [...ids] });
  return saved;
}

// ---------------------------------------------------------------------------------------------
// Toast "daily" bookkeeping

export async function readToastSeen(ctx: Ctx): Promise<Record<string, string>> {
  const value = await getOne(ctx.chrome.storage.local, KEYS.toastSeen);
  const out: Record<string, string> = {};
  if (!isRecord(value)) return out;
  for (const [host, date] of Object.entries(value)) {
    if (typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date)) out[host] = date;
  }
  return out;
}

/** Record `hostname` as seen on `today`; drop entries older than 7 days (dates are YYYY-MM-DD). */
export async function markToastSeen(
  ctx: Ctx,
  hostname: string,
  today: string,
  cutoff: string,
): Promise<void> {
  const seen = await readToastSeen(ctx);
  for (const [host, date] of Object.entries(seen)) if (date < cutoff) delete seen[host];
  seen[hostname] = today;
  await ctx.chrome.storage.local.set({ [KEYS.toastSeen]: seen });
}

// ---------------------------------------------------------------------------------------------
// Session: per-tab state (dismissals, last evaluated host)

export async function readTabStates(ctx: Ctx): Promise<Record<string, TabState>> {
  const value = await getOne(ctx.chrome.storage.session, SESSION_KEYS.tabs);
  const out: Record<string, TabState> = {};
  if (!isRecord(value)) return out;
  for (const [tabId, entry] of Object.entries(value)) {
    if (!isRecord(entry)) continue;
    out[tabId] = {
      hostname: typeof entry.hostname === 'string' ? entry.hostname : null,
      toasted: entry.toasted === true,
      dismissed: entry.dismissed === true,
    };
  }
  return out;
}

export async function readTabState(ctx: Ctx, tabId: number): Promise<TabState | null> {
  return (await readTabStates(ctx))[String(tabId)] ?? null;
}

export async function writeTabState(ctx: Ctx, tabId: number, state: TabState | null): Promise<void> {
  const all = await readTabStates(ctx);
  if (state) all[String(tabId)] = state;
  else delete all[String(tabId)];
  await ctx.chrome.storage.session.set({ [SESSION_KEYS.tabs]: all });
}

// ---------------------------------------------------------------------------------------------
// Reset + migrations

/** Delete every key this extension owns (local + session) and restore default settings. */
export async function resetAll(ctx: Ctx): Promise<Settings> {
  await ctx.chrome.storage.local.clear();
  await ctx.chrome.storage.session.clear();
  const settings = normalizeSettings(DEFAULT_SETTINGS);
  await ctx.chrome.storage.local.set({
    [KEYS.meta]: { storageVersion: STORAGE_VERSION },
    [KEYS.settings]: settings,
  });
  return settings;
}

type Migration = (ctx: Ctx) => Promise<void>;

/**
 * `MIGRATIONS[n]` upgrades storage from version n to n + 1. Add an entry (and bump STORAGE_VERSION)
 * whenever a stored shape changes; never edit an existing step.
 */
export const MIGRATIONS: Readonly<Record<number, Migration>> = Object.freeze({
  // 0 → 1: first install or pre-release data: normalise settings, drop keys of unknown shape.
  0: async (ctx: Ctx) => {
    const all = await ctx.chrome.storage.local.get(null);
    const known =
      /^(?:settings|index|saved|syncStatus|toastSeen|meta)\.v1$|^feed\.v1\.[a-z][a-z0-9-]{1,40}$|^overlay\.v1\.[a-z][a-z0-9-]{1,40}\.(?:fr|en|de)$/;
    const doomed = Object.keys(all).filter((key) => !known.test(key));
    if (doomed.length) await ctx.chrome.storage.local.remove(doomed);
    await ctx.chrome.storage.local.set({ [KEYS.settings]: normalizeSettings(all[KEYS.settings]) });
  },
});

export async function readStorageVersion(ctx: Ctx): Promise<number> {
  const meta = await getOne(ctx.chrome.storage.local, KEYS.meta);
  const version = isRecord(meta) ? meta.storageVersion : undefined;
  return typeof version === 'number' && Number.isInteger(version) && version >= 0 ? version : 0;
}

/** Run pending migrations. Returns the resulting version (a newer, unknown version is left untouched). */
export async function migrate(ctx: Ctx, migrations = MIGRATIONS, target = STORAGE_VERSION): Promise<number> {
  let version = await readStorageVersion(ctx);
  while (version < target) {
    const step = migrations[version];
    if (!step) throw new Error(`Missing storage migration ${version} → ${version + 1}`);
    await step(ctx);
    version += 1;
    await ctx.chrome.storage.local.set({ [KEYS.meta]: { storageVersion: version } });
  }
  return version;
}
