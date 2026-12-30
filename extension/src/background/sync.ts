/**
 * Index + per-platform feed + overlay sync (docs/extension.md § Sync).
 *
 * Guarantees: only the pinned origin and relative paths from a validated index are fetched; bodies are
 * size-capped while streaming, sha256-checked against the index, schema-validated and rollback-guarded
 * before one atomic storage write. Any failure keeps the last good cache and records a status code.
 */
import {
  LIMITS,
  type LinkPolicy,
  parseFeed,
  parseIndex,
  parseInstant,
  parseOverlay,
  type TranslationLanguage,
} from '@benefits-scanner/schema';
import type { SyncErrorCode } from '../shared/messages.ts';
import { type Ctx, DAY_MS, isoNow } from './env.ts';
import { invalidateCatalog } from './host-index.ts';
import { overlayLanguage } from './language.ts';
import { buildRegistry, bundledDescriptors, type Registry } from './registry.ts';
import {
  type CachedIndex,
  deleteOverlays,
  readFeed,
  readIndex,
  readOverlay,
  readSettings,
  updateSyncStatus,
  validEtag,
  writeFeed,
  writeIndex,
  writeOverlay,
} from './store.ts';

export class SyncError extends Error {
  readonly code: SyncErrorCode;
  constructor(code: SyncErrorCode, message?: string) {
    super(message ?? code);
    this.name = 'SyncError';
    this.code = code;
  }
}

const toCode = (error: unknown): SyncErrorCode => (error instanceof SyncError ? error.code : 'network');

// ---------------------------------------------------------------------------------------------
// Locks + coalescing

/** Run `task` under a Web Lock (or an in-memory mutex when unavailable). */
async function withLock<T>(ctx: Ctx, name: string, task: () => Promise<T>): Promise<T> {
  if (ctx.locks) return ctx.locks.request(name, { mode: 'exclusive' }, task) as Promise<T>;
  const key = `lock:${name}`;
  const previous = (ctx.state.inflight.get(key) ?? Promise.resolve()) as Promise<unknown>;
  const run = previous.catch(() => undefined).then(task);
  ctx.state.inflight.set(
    key,
    run.catch(() => undefined),
  );
  return run;
}

/** Concurrent callers for the same key share one in-flight run. */
function coalesce<T>(ctx: Ctx, key: string, task: () => Promise<T>): Promise<T> {
  const existing = ctx.state.inflight.get(key) as Promise<T> | undefined;
  if (existing) return existing;
  const run = task().finally(() => {
    if (ctx.state.inflight.get(key) === run) ctx.state.inflight.delete(key);
  });
  ctx.state.inflight.set(key, run);
  return run;
}

// ---------------------------------------------------------------------------------------------
// Fetching

interface Fetched {
  status: 200 | 304;
  bytes: Uint8Array | null;
  etag: string | null;
}

function feedUrl(ctx: Ctx, path: string): string {
  // Paths come from the validated index (safeRelativePath + fixed prefixes); never from messages or pages.
  const url = new URL(path, `${ctx.feedOrigin}/`);
  if (url.origin !== ctx.feedOrigin || url.search || url.hash)
    throw new SyncError('invalid', 'Path escapes origin');
  return url.href;
}

async function readCapped(response: Response, maxBytes: number): Promise<Uint8Array> {
  const declared = response.headers.get('content-length');
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > maxBytes)) {
    await response.body?.cancel().catch(() => undefined);
    throw new SyncError('too_large');
  }
  if (!response.body) throw new SyncError('http', 'Missing body');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new SyncError('too_large');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function fetchDocument(
  ctx: Ctx,
  path: string,
  etag: string | null,
  maxBytes: number,
): Promise<Fetched> {
  const url = feedUrl(ctx, path);
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (etag) headers['If-None-Match'] = etag;
  let response: Response;
  try {
    response = await ctx.fetch(url, {
      method: 'GET',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      redirect: 'error',
      cache: 'no-cache',
      mode: 'cors',
      headers,
      signal: AbortSignal.timeout(ctx.fetchTimeoutMs),
    });
  } catch {
    throw new SyncError('network');
  }
  if (response.redirected || (response.url && response.url !== url)) {
    await response.body?.cancel().catch(() => undefined);
    throw new SyncError('http', 'Redirected');
  }
  if (response.status === 304) {
    await response.body?.cancel().catch(() => undefined);
    if (!etag) throw new SyncError('http', 'Unexpected 304');
    return { status: 304, bytes: null, etag };
  }
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => undefined);
    throw new SyncError('http');
  }
  const type = response.headers.get('content-type') ?? '';
  if (!/^application\/json(?:\s*;|$)/i.test(type)) {
    await response.body?.cancel().catch(() => undefined);
    throw new SyncError('invalid', 'Unexpected content type');
  }
  let bytes: Uint8Array;
  try {
    bytes = await readCapped(response, maxBytes);
  } catch (error) {
    if (error instanceof SyncError) throw error;
    throw new SyncError('network');
  }
  return { status: 200, bytes, etag: validEtag(response.headers.get('etag')) };
}

export async function sha256Hex(ctx: Pick<Ctx, 'subtle'>, bytes: Uint8Array): Promise<string> {
  const digest = await ctx.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function decode(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    throw new SyncError('invalid', 'Not UTF-8');
  }
}

function validated<T>(parse: () => T): T {
  try {
    return parse();
  } catch {
    throw new SyncError('invalid');
  }
}

const olderThan = (a: string, b: string): boolean => (parseInstant(a) ?? 0) < (parseInstant(b) ?? 0);

// ---------------------------------------------------------------------------------------------
// Index

/** Fetch the index unless the cached one is younger than 24 h (or `force`). Returns the usable index. */
export function syncIndex(ctx: Ctx, options: { force?: boolean } = {}): Promise<CachedIndex | null> {
  return coalesce(ctx, 'index', () =>
    withLock(ctx, 'benefits-scanner-sync-index', async () => {
      const cached = await readIndex(ctx);
      const age = cached ? ctx.now() - (Date.parse(cached.receivedAt) || 0) : Number.POSITIVE_INFINITY;
      if (cached && !options.force && age >= 0 && age < DAY_MS) return cached;
      const fetched = await fetchDocument(ctx, '/v2/index.json', cached?.etag ?? null, LIMITS.indexBytes);
      const receivedAt = isoNow(ctx);
      if (fetched.status === 304 && cached) {
        const renewed = { ...cached, receivedAt };
        await writeIndex(ctx, renewed);
        return renewed;
      }
      const index = validated(() => parseIndex(decode(fetched.bytes as Uint8Array)));
      if (cached && olderThan(index.generatedAt, cached.index.generatedAt)) throw new SyncError('rollback');
      const next: CachedIndex = { index, etag: fetched.etag, receivedAt };
      await writeIndex(ctx, next);
      invalidateCatalog(ctx);
      return next;
    }),
  );
}

// ---------------------------------------------------------------------------------------------
// Platform feeds + overlays

export interface PlatformSyncResult {
  platformId: string;
  changed: boolean;
  error: SyncErrorCode | null;
}

async function syncFeedDocument(ctx: Ctx, platformId: string, registry: Registry): Promise<boolean> {
  const entry = registry.entries.get(platformId);
  if (!entry) throw new SyncError('unsupported');
  const ref = entry.index;
  if (!ref) {
    const ignored = registry.ignored.some((i) => i.id === platformId);
    throw new SyncError(ignored ? 'unsupported' : 'not_in_index');
  }
  const cached = await readFeed(ctx, platformId);
  if (cached && cached.sha256 === ref.sha256) return false;
  const fetched = await fetchDocument(ctx, ref.feed, cached?.etag ?? null, LIMITS.feedBytes);
  // A 304 here means the server still has our cached copy while the index names another: inconsistent.
  if (fetched.status === 304) throw new SyncError('integrity', 'Feed not modified but index changed');
  const bytes = fetched.bytes as Uint8Array;
  if ((await sha256Hex(ctx, bytes)) !== ref.sha256) throw new SyncError('integrity');
  const link: LinkPolicy = entry.descriptor.link;
  const feed = validated(() => parseFeed(decode(bytes), link));
  if (feed.platformId !== platformId) throw new SyncError('invalid', 'Platform mismatch');
  if (cached) {
    if (olderThan(feed.generatedAt, cached.feed.generatedAt)) throw new SyncError('rollback');
    if (feed.snapshotId === cached.feed.snapshotId) throw new SyncError('rollback', 'Snapshot reused');
  }
  await writeFeed(ctx, platformId, { feed, etag: fetched.etag, sha256: ref.sha256, receivedAt: isoNow(ctx) });
  return true;
}

async function syncOverlayDocument(
  ctx: Ctx,
  platformId: string,
  registry: Registry,
  lang: TranslationLanguage | null,
): Promise<boolean> {
  if (!lang) {
    await deleteOverlays(ctx, platformId);
    return false;
  }
  await deleteOverlays(ctx, platformId, lang);
  const ref = registry.entries.get(platformId)?.index?.translations[lang];
  if (!ref) return false;
  const cached = await readOverlay(ctx, platformId, lang);
  if (cached && cached.sha256 === ref.sha256) return false;
  const fetched = await fetchDocument(ctx, ref.path, cached?.etag ?? null, LIMITS.overlayBytes);
  if (fetched.status === 304) throw new SyncError('integrity');
  const bytes = fetched.bytes as Uint8Array;
  if ((await sha256Hex(ctx, bytes)) !== ref.sha256) throw new SyncError('integrity');
  const overlay = validated(() => parseOverlay(decode(bytes)));
  if (overlay.platformId !== platformId || overlay.language !== lang) throw new SyncError('invalid');
  if (cached && olderThan(overlay.generatedAt, cached.overlay.generatedAt)) throw new SyncError('rollback');
  await writeOverlay(ctx, platformId, lang, {
    overlay,
    etag: fetched.etag,
    sha256: ref.sha256,
    receivedAt: isoNow(ctx),
  });
  return true;
}

/** Sync one platform (feed, then overlay). Never throws; records status. */
export function syncPlatform(
  ctx: Ctx,
  platformId: string,
  registry: Registry,
  overlayLang: TranslationLanguage | null,
): Promise<PlatformSyncResult> {
  return coalesce(ctx, `platform:${platformId}`, () =>
    withLock(ctx, `benefits-scanner-sync-${platformId}`, async () => {
      const attemptAt = isoNow(ctx);
      let changed = false;
      try {
        changed = await syncFeedDocument(ctx, platformId, registry);
      } catch (error) {
        const code = toCode(error);
        await updateSyncStatus(ctx, platformId, { lastAttemptAt: attemptAt, error: code });
        return { platformId, changed: false, error: code };
      }
      await updateSyncStatus(ctx, platformId, {
        lastAttemptAt: attemptAt,
        lastSuccessAt: attemptAt,
        error: null,
      });
      try {
        if (await syncOverlayDocument(ctx, platformId, registry, overlayLang)) changed = true;
      } catch {
        // Overlays are optional: the last good overlay (or the Dutch original) stays in use.
      }
      if (changed) invalidateCatalog(ctx);
      return { platformId, changed, error: null };
    }),
  );
}

export interface SyncSummary {
  index: SyncErrorCode | null;
  platforms: PlatformSyncResult[];
}

/** Sync the index (if stale or forced) and every enabled platform. Platforms are independent. */
export async function syncAll(ctx: Ctx, options: { force?: boolean } = {}): Promise<SyncSummary> {
  const settings = await readSettings(ctx);
  const bundled = new Set(bundledDescriptors().map((d) => d.id));
  const enabled = settings.enabledPlatforms.filter((id) => bundled.has(id));
  let indexError: SyncErrorCode | null = null;
  let cachedIndex: CachedIndex | null;
  try {
    cachedIndex = await syncIndex(ctx, options);
  } catch (error) {
    indexError = toCode(error);
    cachedIndex = await readIndex(ctx);
  }
  if (!cachedIndex) {
    const at = isoNow(ctx);
    const code = indexError ?? 'not_in_index';
    for (const id of enabled) await updateSyncStatus(ctx, id, { lastAttemptAt: at, error: code });
    return { index: code, platforms: [] };
  }
  // With a failed index refresh the last good index is still authoritative for feed hashes.
  const registry = buildRegistry(cachedIndex.index, ctx.version);
  const lang = overlayLanguage(settings, ctx.languages());
  const platforms = await Promise.all(enabled.map((id) => syncPlatform(ctx, id, registry, lang)));
  return { index: indexError, platforms };
}
