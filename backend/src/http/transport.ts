/**
 * The only network access adapters get (contract.ts `Transport`). Enforces the origin allowlist, never
 * follows redirects, spaces and limits requests per origin, applies run budgets, retries politely,
 * detects bot challenges (never bypassed), serves conditional 304s from http_cache, archives raw bodies
 * and can replay an archived run without touching the network. See docs/scraping.md § Transport.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import type { Budgets, HttpRequest, HttpResponse, Logger, Transport } from '../contract.ts';
import { TransportError } from '../contract.ts';
import { type RawArchive, readRawBody } from './archive.ts';
import type { ReplaySource } from './replay.ts';

export const DEFAULT_MAX_BYTES = 4 * 1024 * 1024;
export const DEFAULT_TIMEOUT_MS = 25_000;
export const MAX_RETRIES = 3;
export const RETRY_BASE_MS = 1_000;
export const RETRY_MAX_BACKOFF_MS = 30_000;
export const RETRY_AFTER_CAP_MS = 120_000;
export const CONTACT_URL = 'https://github.com/QinClaes/benefits-scanner';

function readRootVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')) as {
      version?: unknown;
    };
    return typeof pkg.version === 'string' ? pkg.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

export const VERSION: string = readRootVersion();
export const DEFAULT_USER_AGENT = `BenefitsScanner/${VERSION} (+${CONTACT_URL})`;

// ---------------------------------------------------------------------------------------------
// http_cache abstraction (implemented by backend/src/db on the `http_cache` table)

export interface HttpCacheEntry {
  etag: string | null;
  lastModified: string | null;
  /** Status of the cached full response (default 200). */
  status?: number | null;
  /** Cached body, if the store keeps bodies. Otherwise `rawPath` is read. */
  body?: string | null;
  /** Path of the gzip body in the raw archive (may have been pruned). */
  rawPath?: string | null;
}

export interface HttpCachePut {
  url: string;
  platformId: string;
  etag: string | null;
  lastModified: string | null;
  status: number;
  bytes: number;
  sha256: string;
  fetchedAt: string;
  /** Archive path of the body in this run, null when not archived. */
  rawPath: string | null;
  /** Response body; stores may ignore it when they rely on `rawPath`. */
  body: string;
}

export interface HttpCacheStore {
  get(url: string): HttpCacheEntry | null | Promise<HttpCacheEntry | null>;
  put(entry: HttpCachePut): void | Promise<void>;
}

// ---------------------------------------------------------------------------------------------

export interface TransportOptions {
  platformId: string;
  runUuid: string;
  /** Exact https origins the transport may contact. */
  origins: readonly string[];
  budgets: Budgets;
  /** Defaults to DEFAULT_USER_AGENT. A request's own `user-agent` header wins. */
  userAgent?: string;
  signal?: AbortSignal;
  log: Logger;
  cache?: HttpCacheStore;
  archive?: RawArchive;
  /** When set, every request is answered from this archive; the network is never used. */
  replay?: ReplaySource;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => number;
  /** [0, 1), used for backoff jitter. */
  random?: () => number;
  /** Allows http:// origins (local test servers only). Never set in production code. */
  allowInsecureForTests?: boolean;
}

const CHALLENGE_MARKERS = ['Just a moment', 'Attention Required', 'cf-chl'];

export function isChallenge(status: number, headers: Record<string, string>, body: string): boolean {
  if (headers['cf-mitigated'] !== undefined) return true;
  if (status !== 403 && status !== 503) return false;
  return CHALLENGE_MARKERS.some((m) => body.includes(m));
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

/** Parses Retry-After (delta seconds or HTTP date) into ms, capped; null when absent/invalid. */
export function parseRetryAfter(value: string | undefined, nowMs: number): number | null {
  if (value === undefined) return null;
  const trimmed = value.trim();
  let ms: number;
  if (/^\d+$/.test(trimmed)) ms = Number(trimmed) * 1000;
  else {
    const at = Date.parse(trimmed);
    if (Number.isNaN(at)) return null;
    ms = at - nowMs;
  }
  return Math.min(Math.max(0, ms), RETRY_AFTER_CAP_MS);
}

export function backoffMs(retry: number, random: () => number): number {
  const ceiling = Math.min(RETRY_MAX_BACKOFF_MS, RETRY_BASE_MS * 2 ** retry);
  return Math.floor(random() * ceiling);
}

function sha256Hex(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function normaliseHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, name) => {
    if (name.toLowerCase() !== 'set-cookie') out[name.toLowerCase()] = value;
  });
  const cookies = headers.getSetCookie();
  if (cookies.length > 0) out['set-cookie'] = cookies.join('\n');
  return out;
}

function decode(bytes: Uint8Array, contentType: string | undefined): string {
  const charset = /charset\s*=\s*"?([\w.:-]+)/i.exec(contentType ?? '')?.[1];
  if (charset) {
    try {
      return new TextDecoder(charset).decode(bytes);
    } catch {
      // unknown label → utf-8
    }
  }
  return new TextDecoder('utf-8').decode(bytes);
}

/** Origin + path only: query strings may carry tokens. */
function logUrl(url: URL): string {
  return `${url.origin}${url.pathname}${url.search ? '?…' : ''}`;
}

const defaultSleep = async (ms: number, signal?: AbortSignal): Promise<void> => {
  await delay(ms, undefined, signal ? { signal } : {});
};

interface OriginGate {
  acquire(signal: AbortSignal): Promise<void>;
  release(): void;
  /** Waits until the min interval since the previous request start on this origin has passed. */
  space(signal: AbortSignal): Promise<void>;
}

function createOriginGate(
  concurrency: number,
  minIntervalMs: number,
  now: () => number,
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>,
): OriginGate {
  const limit = Math.max(1, Math.floor(concurrency));
  let active = 0;
  let nextStart = Number.NEGATIVE_INFINITY;
  const waiters: { resolve: () => void; reject: (err: unknown) => void }[] = [];

  return {
    acquire(signal) {
      if (signal.aborted) return Promise.reject(signal.reason);
      if (active < limit) {
        active++;
        return Promise.resolve();
      }
      return new Promise<void>((resolve, reject) => {
        const waiter = {
          resolve: () => {
            signal.removeEventListener('abort', onAbort);
            resolve();
          },
          reject,
        };
        const onAbort = () => {
          const i = waiters.indexOf(waiter);
          if (i >= 0) waiters.splice(i, 1);
          reject(signal.reason);
        };
        signal.addEventListener('abort', onAbort, { once: true });
        waiters.push(waiter);
      });
    },
    release() {
      const next = waiters.shift();
      // The slot is handed over directly so a newcomer cannot overtake the queue.
      if (next) next.resolve();
      else active--;
    },
    async space(signal) {
      const t = now();
      const wait = nextStart - t;
      nextStart = Math.max(t, nextStart) + Math.max(0, minIntervalMs);
      if (wait > 0) await sleep(wait, signal);
    },
  };
}

interface AttemptResult {
  status: number;
  headers: Record<string, string>;
  bytes: Uint8Array;
}

class RetryableError extends Error {
  readonly transport: TransportError;
  constructor(transport: TransportError) {
    super(transport.message);
    this.transport = transport;
  }
}

export function createTransport(options: TransportOptions): Transport {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? Date.now;
  const random = options.random ?? Math.random;
  const log = options.log;
  const runSignal = options.signal ?? new AbortController().signal;
  const budgets = options.budgets;
  const userAgent = options.userAgent ?? DEFAULT_USER_AGENT;
  const startedAt = now();
  const deadline = startedAt + budgets.maxDurationMs;

  const allowed = new Set<string>();
  for (const origin of options.origins) {
    const u = new URL(origin);
    if (u.protocol !== 'https:' && !(options.allowInsecureForTests && u.protocol === 'http:')) {
      throw new Error(`transport: origin must be https: ${origin}`);
    }
    if (u.origin !== origin.replace(/\/$/, '')) throw new Error(`transport: not an exact origin: ${origin}`);
    allowed.add(u.origin);
  }

  const gates = new Map<string, OriginGate>();
  const gateFor = (origin: string): OriginGate => {
    let gate = gates.get(origin);
    if (!gate) {
      gate = createOriginGate(budgets.perOrigin.concurrency, budgets.perOrigin.minIntervalMs, now, sleep);
      gates.set(origin, gate);
    }
    return gate;
  };

  const usage = { requests: 0, bytes: 0 };

  const aborted = (url: string) => new TransportError('aborted', url, 'run aborted');

  function checkUrl(raw: string): URL {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      throw new TransportError('origin', raw, 'invalid URL');
    }
    if (url.username || url.password) throw new TransportError('origin', raw, 'credentials in URL');
    if (url.protocol !== 'https:' && !(options.allowInsecureForTests && url.protocol === 'http:')) {
      throw new TransportError('origin', raw, `scheme not allowed: ${url.protocol}`);
    }
    if (!allowed.has(url.origin))
      throw new TransportError('origin', raw, `origin not allowed: ${url.origin}`);
    return url;
  }

  function checkDuration(url: string): void {
    if (now() > deadline) throw new TransportError('budget', url, 'run duration budget exhausted');
  }

  async function readBody(
    res: Response,
    url: string,
    maxBytes: number,
    signal: AbortSignal,
  ): Promise<Uint8Array> {
    const declared = Number(res.headers.get('content-length') ?? '');
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel().catch(() => undefined);
      throw new TransportError('size', url, `content-length ${declared} exceeds ${maxBytes}`);
    }
    if (!res.body) return new Uint8Array(0);
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    const abortPromise = new Promise<never>((_, reject) => {
      if (signal.aborted) reject(signal.reason);
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
    abortPromise.catch(() => undefined);
    try {
      for (;;) {
        const { done, value } = await Promise.race([reader.read(), abortPromise]);
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) throw new TransportError('size', url, `body exceeds ${maxBytes} bytes`);
        if (usage.bytes + total > budgets.maxBytes) {
          throw new TransportError('budget', url, `byte budget ${budgets.maxBytes} exhausted`);
        }
        chunks.push(value);
      }
    } catch (err) {
      await reader.cancel().catch(() => undefined);
      throw err;
    } finally {
      reader.releaseLock();
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      out.set(c, offset);
      offset += c.byteLength;
    }
    return out;
  }

  async function attempt(
    url: URL,
    init: RequestInit,
    maxBytes: number,
    timeoutMs: number,
  ): Promise<AttemptResult> {
    const remaining = deadline - now();
    const budgetCapped = remaining < timeoutMs;
    const timeoutSignal = AbortSignal.timeout(Math.max(1, Math.min(timeoutMs, remaining)));
    const signal = AbortSignal.any([runSignal, timeoutSignal]);
    const raw = url.href;
    usage.requests++;
    const classify = (err: unknown): Error => {
      if (err instanceof TransportError) return err;
      if (runSignal.aborted) return aborted(raw);
      if (timeoutSignal.aborted) {
        if (budgetCapped) return new TransportError('budget', raw, 'run duration budget exhausted');
        return new RetryableError(new TransportError('timeout', raw, `no response within ${timeoutMs} ms`));
      }
      const msg = err instanceof Error ? err.message : String(err);
      return new RetryableError(new TransportError('network', raw, msg));
    };
    let res: Response;
    try {
      res = await fetchImpl(raw, { ...init, signal });
    } catch (err) {
      throw classify(err);
    }
    try {
      const bytes = init.method === 'HEAD' ? new Uint8Array(0) : await readBody(res, raw, maxBytes, signal);
      return { status: res.status, headers: normaliseHeaders(res.headers), bytes };
    } catch (err) {
      throw classify(err);
    }
  }

  async function fromReplay(req: HttpRequest, url: URL, method: string): Promise<HttpResponse> {
    const replay = options.replay as ReplaySource;
    checkDuration(req.url);
    if (usage.requests >= budgets.maxRequests) {
      throw new TransportError('budget', req.url, `request budget ${budgets.maxRequests} exhausted`);
    }
    const bodySha = req.body !== undefined && req.archive !== false ? sha256Hex(req.body) : null;
    const hit = await replay.take({ method, url: url.href, requestBodySha256: bodySha });
    if (!hit)
      throw new TransportError('replay-miss', req.url, `${method} ${logUrl(url)} not in replay archive`);
    usage.requests++;
    usage.bytes += hit.body.byteLength;
    const headers = { ...hit.entry.headers };
    const body = decode(hit.body, headers['content-type']);
    log.debug('http replay', {
      method,
      url: logUrl(url),
      status: hit.entry.status,
      bytes: hit.body.byteLength,
    });
    return {
      url: req.url,
      status: hit.entry.status,
      headers,
      body,
      bytes: hit.body.byteLength,
      sha256: sha256Hex(hit.body),
      notModified: hit.entry.notModified === true,
      challenge: isChallenge(hit.entry.status, headers, body),
      replayed: true,
    };
  }

  async function loadCached(url: string): Promise<{ entry: HttpCacheEntry; body: Uint8Array } | null> {
    const cache = options.cache;
    if (!cache) return null;
    const entry = await cache.get(url);
    if (!entry || (!entry.etag && !entry.lastModified)) return null;
    if (typeof entry.body === 'string') return { entry, body: new TextEncoder().encode(entry.body) };
    if (entry.rawPath) {
      const body = await readRawBody(entry.rawPath).catch(() => null);
      if (body) return { entry, body };
    }
    return null;
  }

  async function request(req: HttpRequest): Promise<HttpResponse> {
    const url = checkUrl(req.url);
    const method = req.method ?? 'GET';
    if (runSignal.aborted) throw aborted(req.url);
    if (options.replay) return fromReplay(req, url, method);

    const maxBytes = req.maxBytes ?? DEFAULT_MAX_BYTES;
    const timeoutMs = req.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const retry = req.retry !== false;
    const headers = new Headers(req.headers ?? {});
    if (!headers.has('user-agent')) headers.set('user-agent', userAgent);

    const cached = req.conditional && method !== 'POST' ? await loadCached(req.url) : null;
    if (cached) {
      if (cached.entry.etag) headers.set('if-none-match', cached.entry.etag);
      if (cached.entry.lastModified) headers.set('if-modified-since', cached.entry.lastModified);
    }
    const init: RequestInit = { method, headers, redirect: 'manual' };
    if (req.body !== undefined && method !== 'GET' && method !== 'HEAD') init.body = req.body;

    const gate = gateFor(url.origin);
    try {
      await gate.acquire(runSignal);
    } catch {
      throw aborted(req.url);
    }
    let result: AttemptResult | undefined;
    const started = now();
    try {
      for (let retryNo = 0; ; retryNo++) {
        checkDuration(req.url);
        if (usage.requests >= budgets.maxRequests || usage.bytes >= budgets.maxBytes) {
          if (result) break;
          const what =
            usage.bytes >= budgets.maxBytes
              ? `byte budget ${budgets.maxBytes}`
              : `request budget ${budgets.maxRequests}`;
          throw new TransportError('budget', req.url, `${what} exhausted`);
        }
        try {
          await gate.space(runSignal);
        } catch {
          throw aborted(req.url);
        }
        let waitMs: number | null = null;
        let lastError: TransportError | null = null;
        try {
          result = await attempt(url, init, maxBytes, timeoutMs);
          usage.bytes += result.bytes.byteLength;
          if (!isRetryableStatus(result.status)) break;
          if (
            isChallenge(result.status, result.headers, decode(result.bytes, result.headers['content-type']))
          ) {
            break;
          }
          waitMs = parseRetryAfter(result.headers['retry-after'], now()) ?? backoffMs(retryNo, random);
        } catch (err) {
          if (!(err instanceof RetryableError)) throw err;
          lastError = err.transport;
          waitMs = backoffMs(retryNo, random);
        }
        if (!retry || retryNo >= MAX_RETRIES || now() + waitMs > deadline) {
          if (lastError) throw lastError;
          break;
        }
        log.warn('http retry', {
          method,
          url: logUrl(url),
          status: lastError ? null : (result?.status ?? null),
          error: lastError?.kind ?? null,
          retry: retryNo + 1,
          waitMs,
        });
        try {
          await sleep(waitMs, runSignal);
        } catch {
          throw aborted(req.url);
        }
        if (lastError) result = undefined;
      }
    } finally {
      gate.release();
    }
    if (!result) throw new TransportError('network', req.url, 'no response');
    return finish(req, url, method, result, cached, now() - started);
  }

  async function finish(
    req: HttpRequest,
    url: URL,
    method: string,
    result: AttemptResult,
    cached: { entry: HttpCacheEntry; body: Uint8Array } | null,
    ms: number,
  ): Promise<HttpResponse> {
    let status = result.status;
    let bytes = result.bytes;
    let notModified = false;
    const headers = result.headers;
    if (status === 304 && cached) {
      notModified = true;
      status = cached.entry.status ?? 200;
      bytes = cached.body;
    }
    const body = decode(bytes, headers['content-type']);
    const sha256 = sha256Hex(bytes);
    const challenge = isChallenge(status, headers, body);
    const fetchedAt = new Date(now()).toISOString();
    log.info('http', {
      method,
      url: logUrl(url),
      status: result.status,
      ms,
      bytes: result.bytes.byteLength,
      label: req.label ?? null,
      ...(notModified ? { notModified } : {}),
      ...(challenge ? { challenge } : {}),
    });

    let rawPath: string | null = null;
    if (options.archive) {
      const archiveBody = req.archive !== false;
      try {
        rawPath = await options.archive.write(
          {
            url: url.href,
            method,
            status,
            headers,
            sha256,
            fetchedAt,
            label: req.label ?? null,
            requestBodySha256: archiveBody && req.body !== undefined ? sha256Hex(req.body) : null,
            notModified,
          },
          archiveBody ? bytes : null,
          bytes.byteLength,
        );
      } catch (err) {
        log.warn('http archive write failed', {
          url: logUrl(url),
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    if (options.cache && req.conditional && method === 'GET' && status === 200 && !challenge) {
      const etag = headers.etag ?? cached?.entry.etag ?? null;
      const lastModified = headers['last-modified'] ?? cached?.entry.lastModified ?? null;
      if (etag || lastModified) {
        try {
          await options.cache.put({
            url: url.href,
            platformId: options.platformId,
            etag,
            lastModified,
            status,
            bytes: bytes.byteLength,
            sha256,
            fetchedAt,
            rawPath: rawPath ?? (notModified ? (cached?.entry.rawPath ?? null) : null),
            body,
          });
        } catch (err) {
          log.warn('http cache put failed', {
            url: logUrl(url),
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    return {
      url: req.url,
      status,
      headers,
      body,
      bytes: bytes.byteLength,
      sha256,
      notModified,
      challenge,
      replayed: false,
    };
  }

  return {
    request,
    get usage() {
      return { ...usage };
    },
  };
}
