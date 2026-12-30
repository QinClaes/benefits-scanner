/**
 * Runtime environment of the background. Everything browser-specific is injected so the modules can be
 * unit-tested with a fake `chrome` and `fetch`.
 */

declare const __FEED_ORIGIN__: string | undefined;
declare const __EXT_VERSION__: string | undefined;

/** Production origin; the only origin a release build may fetch from. */
export const PINNED_FEED_ORIGIN = 'https://feeds.qinclaes.dev';

/** Origin compiled in by esbuild (`define`), falling back to the pinned origin (tests, unbundled). */
export const FEED_ORIGIN: string = typeof __FEED_ORIGIN__ === 'string' ? __FEED_ORIGIN__ : PINNED_FEED_ORIGIN;
export const BUILD_VERSION: string = typeof __EXT_VERSION__ === 'string' ? __EXT_VERSION__ : '0.0.0';

export const DAY_MS = 24 * 60 * 60 * 1000;
export const FETCH_TIMEOUT_MS = 20_000;

export type Chrome = typeof chrome;

export interface Env {
  chrome: Chrome;
  fetch: typeof fetch;
  now: () => number;
  /** Web Locks (navigator.locks); null falls back to an in-memory mutex. */
  locks: LockManager | null;
  subtle: SubtleCrypto;
  feedOrigin: string;
  version: string;
  languages: () => readonly string[];
  fetchTimeoutMs: number;
}

/** Env plus the in-memory state of one background instance (lost when the worker sleeps). */
export interface Ctx extends Env {
  state: {
    catalog: Promise<unknown> | null;
    catalogGeneration: number;
    inflight: Map<string, Promise<unknown>>;
    tabQueues: Map<number, Promise<unknown>>;
  };
}

export function createContext(env: Env): Ctx {
  return {
    ...env,
    state: { catalog: null, catalogGeneration: 0, inflight: new Map(), tabQueues: new Map() },
  };
}

/** Accept only an https origin, or http://localhost|127.0.0.1 for dev builds. */
export function validFeedOrigin(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.origin !== value || url.username || url.password) return false;
  if (url.protocol === 'https:') return !url.port;
  return url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1');
}

export const isoNow = (ctx: Pick<Env, 'now'>): string => new Date(ctx.now()).toISOString();
