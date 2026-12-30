/** Minimal fake `chrome` + `fetch` for background tests. */
import { createHash } from 'node:crypto';
import { type Ctx, createContext } from '../src/background/env.ts';
import { KEYS } from '../src/background/store.ts';
import { DEFAULT_SETTINGS, type Settings } from '../src/shared/messages.ts';

export {
  bawFeed,
  bawOffer,
  ceraFeed,
  ceraOffer,
  indexPlatform,
  sha,
} from '../../packages/schema/test/helpers.ts';

export const ORIGIN = 'https://feeds.qinclaes.dev';
export const EXT_BASE = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop/';
export const NOW = Date.parse('2026-12-28T10:00:00Z');

type Json = Record<string, unknown>;

function area() {
  let data: Record<string, unknown> = {};
  return {
    get data() {
      return data;
    },
    async get(keys?: string | string[] | null) {
      if (keys === null || keys === undefined) return structuredClone(data);
      const list = Array.isArray(keys) ? keys : [keys];
      const out: Record<string, unknown> = {};
      for (const key of list) if (key in data) out[key] = structuredClone(data[key]);
      return out;
    },
    async set(items: Record<string, unknown>) {
      for (const [key, value] of Object.entries(items)) data[key] = structuredClone(value);
    },
    async remove(keys: string | string[]) {
      for (const key of Array.isArray(keys) ? keys : [keys]) delete data[key];
    },
    async clear() {
      data = {};
    },
  };
}

const event = () => {
  const listeners: Array<(...args: unknown[]) => unknown> = [];
  return { listeners, addListener: (fn: (...args: unknown[]) => unknown) => listeners.push(fn) };
};

export interface FakeTab {
  id: number;
  url?: string;
  active?: boolean;
}

export function fakeChrome(options: { granted?: boolean | ((origins: string[]) => boolean) } = {}) {
  const tabs = new Map<number, FakeTab>();
  const scripts: Array<{ tabId: number; files?: string[]; args?: unknown[] }> = [];
  const badges = new Map<number, string>();
  const created: string[] = [];
  const alarms = new Map<string, { name: string; periodInMinutes?: number }>();
  let optionsOpened = 0;
  let granted = options.granted ?? true;
  const chromeFake = {
    runtime: {
      id: 'abcdefghijklmnopabcdefghijklmnop',
      getURL: (path: string) => `${EXT_BASE}${path}`,
      getManifest: () => ({ version: '0.1.0' }),
      openOptionsPage: async () => {
        optionsOpened += 1;
      },
      onInstalled: event(),
      onStartup: event(),
      onMessage: event(),
    },
    storage: { local: area(), session: area(), onChanged: event() },
    alarms: {
      get: async (name: string) => alarms.get(name),
      create: async (name: string, info: { periodInMinutes?: number }) => {
        alarms.set(name, { name, ...info });
      },
      onAlarm: event(),
    },
    tabs: {
      get: async (id: number) => {
        const tab = tabs.get(id);
        if (!tab) throw new Error('No tab');
        return tab;
      },
      query: async () => [...tabs.values()],
      create: async ({ url }: { url: string }) => {
        created.push(url);
        return { id: 999, url };
      },
      onUpdated: event(),
      onActivated: event(),
      onRemoved: event(),
    },
    scripting: {
      executeScript: async (injection: { target: { tabId: number }; files?: string[]; args?: unknown[] }) => {
        scripts.push({
          tabId: injection.target.tabId,
          ...(injection.files ? { files: injection.files } : {}),
          ...(injection.args ? { args: injection.args } : {}),
        });
        return [];
      },
    },
    permissions: {
      contains: async ({ origins }: { origins: string[] }) =>
        typeof granted === 'function' ? granted(origins) : granted,
    },
    action: {
      setBadgeText: async ({ tabId, text }: { tabId: number; text: string }) => {
        badges.set(tabId, text);
      },
      setBadgeBackgroundColor: async () => undefined,
      setBadgeTextColor: async () => undefined,
    },
  };
  return {
    chrome: chromeFake as unknown as typeof chrome,
    raw: chromeFake,
    tabs,
    scripts,
    badges,
    created,
    alarms,
    get optionsOpened() {
      return optionsOpened;
    },
    setGranted(value: boolean | ((origins: string[]) => boolean)) {
      granted = value;
    },
  };
}

export interface Route {
  status?: number;
  body?: string | Uint8Array;
  headers?: Record<string, string>;
  /** Throw a network error instead of responding. */
  fail?: boolean;
}

export function fakeFetch(routes: Record<string, Route | ((init: RequestInit) => Route)> = {}) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fn = async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    calls.push({ url, init });
    const route = routes[url];
    const resolved = typeof route === 'function' ? route(init) : route;
    if (!resolved || resolved.fail) throw new TypeError('Failed to fetch');
    const status = resolved.status ?? 200;
    const headers = { 'content-type': 'application/json; charset=utf-8', ...resolved.headers };
    const body = status === 304 ? null : (resolved.body ?? '');
    return new Response(body as BodyInit | null, { status, headers });
  };
  return { fetch: fn as typeof fetch, calls, routes };
}

export interface Harness {
  ctx: Ctx;
  fake: ReturnType<typeof fakeChrome>;
  net: ReturnType<typeof fakeFetch>;
  clock: { now: number };
  languages: string[];
}

export function harness(
  options: {
    granted?: boolean;
    routes?: Record<string, Route | ((init: RequestInit) => Route)>;
    languages?: string[];
  } = {},
): Harness {
  const fake = fakeChrome(options.granted === undefined ? {} : { granted: options.granted });
  const net = fakeFetch(options.routes);
  const clock = { now: NOW };
  const languages = options.languages ?? ['en-GB'];
  const ctx = createContext({
    chrome: fake.chrome,
    fetch: net.fetch,
    now: () => clock.now,
    locks: null,
    subtle: globalThis.crypto.subtle,
    feedOrigin: ORIGIN,
    version: '0.1.0',
    languages: () => languages,
    fetchTimeoutMs: 1000,
  });
  return { ctx, fake, net, clock, languages };
}

export const sha256 = (body: string | Uint8Array) => createHash('sha256').update(body).digest('hex');

export async function setSettings(h: Harness, patch: Partial<Settings>): Promise<void> {
  await h.fake.chrome.storage.local.set({ [KEYS.settings]: { ...DEFAULT_SETTINGS, ...patch } });
}

/** Build a published index + feed (+ optional overlays) and register their routes. */
export function publish(
  h: Harness,
  feeds: Array<{ platformId: string; adapter: string; feed: Json; overlays?: Record<string, Json> }>,
  indexOverrides: Json = {},
): { index: Json; bodies: Record<string, string> } {
  const bodies: Record<string, string> = {};
  const platforms = feeds.map(({ platformId, adapter, feed, overlays }) => {
    const body = JSON.stringify(feed);
    bodies[platformId] = body;
    h.net.routes[`${ORIGIN}/v2/platforms/${platformId}.json`] = {
      body,
      headers: { etag: `"${sha256(body).slice(0, 8)}"` },
    };
    const translations: Json = {};
    for (const [lang, overlay] of Object.entries(overlays ?? {})) {
      const overlayBody = JSON.stringify(overlay);
      const path = `/v2/translations/${platformId}.${lang}.json`;
      h.net.routes[`${ORIGIN}${path}`] = { body: overlayBody };
      translations[lang] = { path, sha256: sha256(overlayBody), bytes: Buffer.byteLength(overlayBody) };
    }
    return {
      id: platformId,
      adapter,
      feed: `/v2/platforms/${platformId}.json`,
      feedSchemaVersion: 2,
      sha256: sha256(body),
      bytes: Buffer.byteLength(body),
      offerCount: (feed.offers as unknown[]).length,
      updatedAt: feed.generatedAt,
      sourceCheckedAt: null,
      health: 'healthy',
      translations,
      minExtensionVersion: '0.1.0',
    };
  });
  const index = { schemaVersion: 2, generatedAt: '2026-12-28T04:00:00Z', platforms, ...indexOverrides };
  h.net.routes[`${ORIGIN}/v2/index.json`] = { body: JSON.stringify(index), headers: { etag: '"idx1"' } };
  return { index, bodies };
}

export const extensionSender = (path = 'popup/popup.html'): chrome.runtime.MessageSender => ({
  id: 'abcdefghijklmnopabcdefghijklmnop',
  url: `${EXT_BASE}${path}`,
});

export const tabSender = (tabId: number, url: string): chrome.runtime.MessageSender => ({
  id: 'abcdefghijklmnopabcdefghijklmnop',
  url,
  frameId: 0,
  tab: { id: tabId, url } as chrome.tabs.Tab,
});
