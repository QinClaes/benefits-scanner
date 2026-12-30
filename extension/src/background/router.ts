/**
 * Runtime message router: strict allowlist, per-message payload validation, sender checks.
 * Extension pages may send everything; the injected toast only `dismissToast`, `openOffer`, `setSaved`
 * for offers currently matched on its own tab.
 */
import { UI_LANGUAGES } from '@benefits-scanner/schema';
import { linkAllowed, missingSettings, settingValueValid } from '../platforms/index.ts';
import {
  type MessageMap,
  type MessageType,
  type PlatformStatus,
  type Reply,
  type Settings,
  type StatusResponse,
  TOAST_MESSAGES,
} from '../shared/messages.ts';
import type { Ctx } from './env.ts';
import { getCatalog, invalidateCatalog, lookupUrl } from './host-index.ts';
import { buildRegistry, bundledDescriptors, descriptorFor } from './registry.ts';
import {
  deletePlatformData,
  readIndex,
  readSaved,
  readSettings,
  readSyncStatus,
  resetAll,
  setSaved,
  TOAST_MODES,
  writeSettings,
} from './store.ts';
import { syncAll } from './sync.ts';
import { ALL_SITES, dismissTab, refreshAllTabs, tabGroups, viewContext } from './tabs.ts';
import { groupViews, SEARCH_MAX_LIMIT, search } from './views.ts';

export class MessageError extends Error {}

type Obj = Record<string, unknown>;
const isObj = (value: unknown): value is Obj => !!value && typeof value === 'object' && !Array.isArray(value);
const OFFER_ID = /^[a-z0-9][a-zA-Z0-9._:-]{2,159}$/;
const PLATFORM_ID = /^[a-z][a-z0-9-]{1,40}$/;
const MAX_QUERY = 200;

function keysOnly(payload: Obj, allowed: readonly string[]): void {
  for (const key of Object.keys(payload)) {
    if (!allowed.includes(key)) throw new MessageError(`Unexpected field ${key}`);
  }
}

const empty = (p: Obj) => {
  keysOnly(p, []);
  return {} as Record<string, never>;
};

function offerId(value: unknown): string {
  if (typeof value !== 'string' || !OFFER_ID.test(value)) throw new MessageError('Invalid offerId');
  return value;
}

/** Payload validators: return a clean copy or throw. */
const VALIDATORS: { [T in MessageType]: (payload: Obj) => MessageMap[T]['req'] } = {
  getTabMatches: (p) => {
    keysOnly(p, ['tabId']);
    if (p.tabId === undefined) return {};
    if (typeof p.tabId !== 'number' || !Number.isInteger(p.tabId) || p.tabId < 0)
      throw new MessageError('Invalid tabId');
    return { tabId: p.tabId };
  },
  search: (p) => {
    keysOnly(p, ['query', 'platformIds', 'limit']);
    if (typeof p.query !== 'string' || p.query.length > MAX_QUERY) throw new MessageError('Invalid query');
    const out: MessageMap['search']['req'] = { query: p.query };
    if (p.platformIds !== undefined) {
      if (!Array.isArray(p.platformIds) || p.platformIds.length > 20)
        throw new MessageError('Invalid platformIds');
      out.platformIds = p.platformIds.map((id) => {
        if (typeof id !== 'string' || !PLATFORM_ID.test(id)) throw new MessageError('Invalid platformIds');
        return id;
      });
    }
    if (p.limit !== undefined) {
      if (
        typeof p.limit !== 'number' ||
        !Number.isInteger(p.limit) ||
        p.limit < 1 ||
        p.limit > SEARCH_MAX_LIMIT
      ) {
        throw new MessageError('Invalid limit');
      }
      out.limit = p.limit;
    }
    return out;
  },
  getSaved: empty,
  setSaved: (p) => {
    keysOnly(p, ['offerId', 'saved']);
    if (typeof p.saved !== 'boolean') throw new MessageError('Invalid saved');
    return { offerId: offerId(p.offerId), saved: p.saved };
  },
  syncNow: (p) => {
    keysOnly(p, ['force']);
    if (p.force !== undefined && typeof p.force !== 'boolean') throw new MessageError('Invalid force');
    return p.force === undefined ? {} : { force: p.force };
  },
  getStatus: empty,
  getSettings: empty,
  setSettings: (p) => {
    keysOnly(p, ['patch']);
    if (!isObj(p.patch)) throw new MessageError('Invalid patch');
    return { patch: validatePatch(p.patch) };
  },
  dismissToast: empty,
  openOffer: (p) => {
    keysOnly(p, ['offerId']);
    return { offerId: offerId(p.offerId) };
  },
  resetAll: empty,
};

/** Validate a settings patch against the bundled descriptors. */
export function validatePatch(patch: Obj): Partial<Settings> {
  keysOnly(patch, [
    'enabledPlatforms',
    'platformSettings',
    'uiLanguage',
    'toastMode',
    'translateOffers',
    'onboardingDone',
  ]);
  const descriptors = bundledDescriptors();
  const out: Partial<Settings> = {};
  if (patch.enabledPlatforms !== undefined) {
    const ids = patch.enabledPlatforms;
    if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string' || !descriptorFor(id, descriptors))) {
      throw new MessageError('Invalid enabledPlatforms');
    }
    const set = new Set(ids as string[]);
    out.enabledPlatforms = descriptors.map((d) => d.id).filter((id) => set.has(id));
  }
  if (patch.platformSettings !== undefined) {
    if (!isObj(patch.platformSettings)) throw new MessageError('Invalid platformSettings');
    const clean: Record<string, Record<string, string>> = {};
    for (const [id, values] of Object.entries(patch.platformSettings)) {
      const descriptor = descriptorFor(id, descriptors);
      if (!descriptor || !isObj(values)) throw new MessageError('Invalid platformSettings');
      const entry: Record<string, string> = {};
      for (const [key, value] of Object.entries(values)) {
        const setting = descriptor.settings.find((s) => s.key === key);
        if (!setting || typeof value !== 'string') throw new MessageError(`Invalid setting ${id}.${key}`);
        if (value === '') continue;
        if (!settingValueValid(setting, value)) throw new MessageError(`Invalid setting ${id}.${key}`);
        entry[key] = value;
      }
      clean[id] = entry;
    }
    out.platformSettings = clean;
  }
  if (patch.uiLanguage !== undefined) {
    if (patch.uiLanguage !== 'auto' && !(UI_LANGUAGES as readonly unknown[]).includes(patch.uiLanguage)) {
      throw new MessageError('Invalid uiLanguage');
    }
    out.uiLanguage = patch.uiLanguage as Settings['uiLanguage'];
  }
  if (patch.toastMode !== undefined) {
    if (!(TOAST_MODES as readonly unknown[]).includes(patch.toastMode))
      throw new MessageError('Invalid toastMode');
    out.toastMode = patch.toastMode as Settings['toastMode'];
  }
  for (const key of ['translateOffers', 'onboardingDone'] as const) {
    if (patch[key] !== undefined) {
      if (typeof patch[key] !== 'boolean') throw new MessageError(`Invalid ${key}`);
      out[key] = patch[key] as boolean;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Sender checks

export type SenderKind = { kind: 'extension' } | { kind: 'toast'; tabId: number; url: string };

export function classifySender(ctx: Ctx, sender: chrome.runtime.MessageSender): SenderKind | null {
  if (sender.id !== undefined && sender.id !== ctx.chrome.runtime.id) return null;
  const base = ctx.chrome.runtime.getURL('');
  if (typeof sender.url === 'string' && sender.url.startsWith(base) && !sender.tab?.url?.startsWith('http')) {
    // Extension pages (popup/options). A content script's sender.url is the page URL, never ours.
    return { kind: 'extension' };
  }
  const tab = sender.tab;
  if (tab && typeof tab.id === 'number' && typeof tab.url === 'string' && sender.frameId === 0) {
    return { kind: 'toast', tabId: tab.id, url: tab.url };
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Handlers

async function status(ctx: Ctx): Promise<StatusResponse> {
  const [settings, cachedIndex, syncStatus, catalog] = await Promise.all([
    readSettings(ctx),
    readIndex(ctx),
    readSyncStatus(ctx),
    getCatalog(ctx),
  ]);
  const registry = buildRegistry(cachedIndex?.index ?? null, ctx.version);
  const platforms: PlatformStatus[] = [];
  for (const [id, entry] of registry.entries) {
    const enabled = settings.enabledPlatforms.includes(id);
    const s = syncStatus[id];
    platforms.push({
      platformId: id,
      enabled,
      health: entry.index?.health ?? null,
      offerCount: catalog.platforms.get(id)?.offers.length ?? (enabled ? 0 : (entry.index?.offerCount ?? 0)),
      updatedAt: entry.index?.updatedAt ?? null,
      lastAttemptAt: s?.lastAttemptAt ?? null,
      lastSuccessAt: s?.lastSuccessAt ?? null,
      error: s?.error ?? null,
      missingSettings: missingSettings(entry.descriptor, settings.platformSettings[id]),
    });
  }
  let hostPermission = false;
  try {
    hostPermission = await ctx.chrome.permissions.contains({ origins: ALL_SITES });
  } catch {
    hostPermission = false;
  }
  return {
    version: ctx.version,
    platforms,
    hostPermission,
    indexReceivedAt: cachedIndex?.receivedAt ?? null,
  };
}

async function applySettings(ctx: Ctx, patch: Partial<Settings>): Promise<Settings> {
  const previous = await readSettings(ctx);
  const next: Settings = { ...previous, ...patch };
  if (patch.platformSettings)
    next.platformSettings = { ...previous.platformSettings, ...patch.platformSettings };
  await writeSettings(ctx, next);
  const removed = previous.enabledPlatforms.filter((id) => !next.enabledPlatforms.includes(id));
  for (const id of removed) await deletePlatformData(ctx, id);
  invalidateCatalog(ctx);
  const added = next.enabledPlatforms.some((id) => !previous.enabledPlatforms.includes(id));
  const overlaysChanged =
    previous.translateOffers !== next.translateOffers || previous.uiLanguage !== next.uiLanguage;
  if (added || overlaysChanged) {
    void syncAll(ctx)
      .then(() => refreshAllTabs(ctx))
      .catch(() => undefined);
  }
  void refreshAllTabs(ctx).catch(() => undefined);
  return next;
}

async function currentTabMatches(ctx: Ctx, url: string): Promise<Set<string>> {
  const catalog = await getCatalog(ctx);
  return new Set(lookupUrl(catalog, url).matches.map((m) => m.offerId));
}

type Handler<T extends MessageType> = (
  ctx: Ctx,
  payload: MessageMap[T]['req'],
  sender: SenderKind,
) => Promise<MessageMap[T]['res']>;

const HANDLERS: { [T in MessageType]: Handler<T> } = {
  async getTabMatches(ctx, payload) {
    let url: string | undefined;
    try {
      const tab =
        payload.tabId !== undefined
          ? await ctx.chrome.tabs.get(payload.tabId)
          : (await ctx.chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0];
      url = tab?.url;
    } catch {
      url = undefined;
    }
    const { hostname, groups } = await tabGroups(ctx, url);
    return { hostname, groups };
  },
  async search(ctx, payload) {
    const catalog = await getCatalog(ctx);
    const options: { platformIds?: string[]; limit?: number } = {};
    if (payload.platformIds) options.platformIds = payload.platformIds;
    if (payload.limit) options.limit = payload.limit;
    return search(catalog, payload.query, await viewContext(ctx, catalog), options);
  },
  async getSaved(ctx) {
    const catalog = await getCatalog(ctx);
    const refs = (await readSaved(ctx)).flatMap((id) => {
      const found = catalog.offers.get(id);
      return found ? [{ platformId: found.platformId, offerId: id }] : [];
    });
    return { groups: groupViews(catalog, refs, await viewContext(ctx, catalog)) };
  },
  async setSaved(ctx, payload, sender) {
    if (sender.kind === 'toast' && !(await currentTabMatches(ctx, sender.url)).has(payload.offerId)) {
      throw new MessageError('Offer not matched on this tab');
    }
    return { saved: await setSaved(ctx, payload.offerId, payload.saved) };
  },
  async syncNow(ctx, payload) {
    await syncAll(ctx, payload.force ? { force: true } : {});
    void refreshAllTabs(ctx).catch(() => undefined);
    return status(ctx);
  },
  getStatus: (ctx) => status(ctx),
  getSettings: (ctx) => readSettings(ctx),
  setSettings: (ctx, payload) => applySettings(ctx, payload.patch),
  async dismissToast(ctx, _payload, sender) {
    if (sender.kind !== 'toast') throw new MessageError('Only the toast can dismiss itself');
    await dismissTab(ctx, sender.tabId);
    return { ok: true };
  },
  async openOffer(ctx, payload, sender) {
    const catalog = await getCatalog(ctx);
    if (sender.kind === 'toast' && !(await currentTabMatches(ctx, sender.url)).has(payload.offerId)) {
      throw new MessageError('Offer not matched on this tab');
    }
    const found = catalog.offers.get(payload.offerId);
    const platform = found ? catalog.platforms.get(found.platformId) : undefined;
    if (!found || !platform) return { ok: false, reason: 'unknown_offer' };
    const view = groupViews(catalog, [{ platformId: found.platformId, offerId: found.offer.id }], {
      settings: catalog.settings,
      saved: new Set(),
      now: ctx.now(),
    })[0]?.offers[0];
    if (!view?.url) {
      if (view?.needsSettings && sender.kind === 'toast')
        void ctx.chrome.runtime.openOptionsPage().catch(() => undefined);
      return view?.needsSettings
        ? { ok: false, reason: 'needs_settings' }
        : { ok: false, reason: 'unknown_offer' };
    }
    const settings = catalog.settings.platformSettings[found.platformId];
    if (!linkAllowed(platform.descriptor, view.url, settings)) return { ok: false, reason: 'unknown_offer' };
    // A new tab has no opener (no noopener needed) and no referrer from the extension.
    await ctx.chrome.tabs.create({ url: view.url, active: true });
    return { ok: true };
  },
  resetAll: async (ctx) => {
    const settings = await resetAll(ctx);
    invalidateCatalog(ctx);
    void refreshAllTabs(ctx).catch(() => undefined);
    return settings;
  },
};

/** Validate + dispatch one message. Always resolves to a Reply (never throws). */
export async function handleMessage(
  ctx: Ctx,
  message: unknown,
  sender: chrome.runtime.MessageSender,
): Promise<Reply<MessageType>> {
  try {
    if (!isObj(message)) throw new MessageError('Invalid message');
    keysOnly(message, ['type', 'payload']);
    const type = message.type;
    if (typeof type !== 'string' || !Object.hasOwn(VALIDATORS, type))
      throw new MessageError('Unknown message type');
    const kind = classifySender(ctx, sender);
    if (!kind) throw new MessageError('Unauthorised sender');
    if (kind.kind === 'toast' && !TOAST_MESSAGES.includes(type as MessageType)) {
      throw new MessageError('Unauthorised sender');
    }
    const rawPayload = message.payload === undefined ? {} : message.payload;
    if (!isObj(rawPayload)) throw new MessageError('Invalid payload');
    const validator = VALIDATORS[type as MessageType] as (p: Obj) => unknown;
    const payload = validator(rawPayload);
    const handler = HANDLERS[type as MessageType] as (
      ctx: Ctx,
      p: unknown,
      s: SenderKind,
    ) => Promise<unknown>;
    const data = await handler(ctx, payload, kind);
    return { ok: true, data } as Reply<MessageType>;
  } catch (error) {
    // Only our own short messages are returned; never echo payloads or internal errors verbatim.
    const text = error instanceof MessageError ? error.message : 'Internal error';
    return { ok: false, error: text };
  }
}
