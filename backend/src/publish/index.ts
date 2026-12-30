/**
 * Publisher: snapshots in SQLite, atomic local files under `<outDir>/v2/…`, optional upload (feed →
 * overlays → index), and only then the last-good pointer moves. All documents are validated with
 * packages/schema before anything is written. Publishing is serialised by the "publish" lease so the
 * index never references a feed that another process is about to replace.
 */
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  type FeedHealth,
  type Offer,
  type PlatformDescriptor,
  type PlatformFeed,
  parseFeed,
  parseOverlay,
  TRANSLATION_LANGUAGES,
  type TranslatedOffer,
  type TranslationLanguage,
} from '@benefits-scanner/schema';
import type { Logger, SourceCoverage } from '../contract.ts';
import type { Db } from '../db/index.ts';
import { transaction } from '../db/index.ts';
import {
  getSnapshot,
  getSnapshotOverlays,
  insertSnapshot,
  latestSnapshotGeneratedAt,
  type SnapshotOverlayRow,
  type SnapshotRow,
} from '../db/offers.ts';
import { lastRunWithStatus } from '../db/runs.ts';
import { ensurePlatform, getKv, getPlatform, putKv, setLastGoodSnapshot } from '../db/state.ts';
import { loadTranslations } from '../db/stores.ts';
import { loadDescriptors } from '../platforms.ts';
import { acquireLease, releaseLease } from '../runner/lease.ts';
import {
  buildFeed,
  buildIndex,
  buildOverlay,
  type Document,
  FEED_CACHE_CONTROL,
  FEED_CONTENT_TYPE,
  feedKey,
  INDEX_CACHE_CONTROL,
  INDEX_KEY,
  type IndexEntryInput,
  overlayKey,
} from './feed.ts';
import type { ObjectUploader } from './r2.ts';

export const PUBLISH_LEASE_KEY = 'publish';
const PUBLISH_LEASE_TTL_MS = 10 * 60 * 1000;
const INDEX_KV = 'index:lastGeneratedAt';

export interface PublishDeps {
  db: Db;
  /** Local output root; documents go to `<outDir>/v2/…`. */
  outDir: string;
  uploader: ObjectUploader | null;
  log: Logger;
  now: () => Date;
  /** Platform ids that have an adapter (index health: stale detection). */
  adapterIds: ReadonlySet<string>;
  descriptors?: readonly PlatformDescriptor[];
  /** Lease owner (run uuid or a random id). */
  owner: string;
  /** Max time to wait for the publish lease (default 5 min). */
  leaseWaitMs?: number;
}

export interface PublishedRef {
  snapshotId: string;
  sha256: string;
  bytes: number;
  offerCount: number;
  generatedAt: string;
  health: FeedHealth;
  overlays: { language: TranslationLanguage; sha256: string; bytes: number }[];
}

export interface PublishPlatformInput {
  platformId: string;
  runId: number | null;
  offers: readonly Offer[];
  coverage: readonly Pick<SourceCoverage, 'status' | 'note'>[];
  sourceCheckedAt: string | null;
  /** Extra translations (contentHash → text) on top of those stored in the DB. */
  translations?: ReadonlyMap<TranslationLanguage, ReadonlyMap<string, TranslatedOffer>>;
  translationModel?: string;
  /** Runs inside the same transaction that moves the last-good pointer (e.g. offer lifecycle). */
  commit?: (snapshot: PublishedRef) => void;
}

// ---------------------------------------------------------------------------------------------
// output

function writeAtomic(path: string, body: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, body, 'utf8');
  renameSync(tmp, path);
}

async function emit(
  deps: PublishDeps,
  key: string,
  body: string,
  sha256: string,
  cacheControl: string,
): Promise<void> {
  writeAtomic(join(deps.outDir, key), body);
  if (deps.uploader) {
    await deps.uploader.put(key, body, { contentType: FEED_CONTENT_TYPE, cacheControl, sha256 });
  }
}

async function withPublishLease<T>(deps: PublishDeps, fn: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + (deps.leaseWaitMs ?? 5 * 60 * 1000);
  for (;;) {
    const lease = acquireLease(deps.db, PUBLISH_LEASE_KEY, deps.owner, deps.now(), PUBLISH_LEASE_TTL_MS);
    if (lease.acquired) break;
    if (Date.now() > deadline) throw new Error(`publish lease held by ${lease.holder ?? 'unknown'}`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  try {
    return await fn();
  } finally {
    releaseLease(deps.db, PUBLISH_LEASE_KEY, deps.owner);
  }
}

// ---------------------------------------------------------------------------------------------
// building blocks

function descriptorsOf(deps: PublishDeps): readonly PlatformDescriptor[] {
  return deps.descriptors ?? loadDescriptors();
}

function requireDescriptor(deps: PublishDeps, platformId: string): PlatformDescriptor {
  const descriptor = descriptorsOf(deps).find((entry) => entry.id === platformId);
  if (!descriptor) throw new Error(`unknown platform ${platformId}`);
  return descriptor;
}

function overlaysFor(
  deps: PublishDeps,
  feed: PlatformFeed,
  extra: PublishPlatformInput['translations'],
  extraModel: string | undefined,
): SnapshotOverlayRow[] {
  const hashes = feed.offers.map((offer) => offer.contentHash);
  const rows: SnapshotOverlayRow[] = [];
  for (const language of TRANSLATION_LANGUAGES) {
    const translations = loadTranslations(deps.db, language, hashes);
    for (const [hash, text] of extra?.get(language) ?? []) {
      translations.set(hash, { model: extraModel ?? translations.get(hash)?.model ?? 'unknown', text });
    }
    const overlay = buildOverlay({ feed, language, translations });
    if (overlay) rows.push({ language, sha256: overlay.sha256, bytes: overlay.bytes, body: overlay.body });
  }
  return rows;
}

function refOf(snapshot: SnapshotRow, overlays: readonly SnapshotOverlayRow[]): PublishedRef {
  return {
    snapshotId: snapshot.id,
    sha256: snapshot.sha256,
    bytes: snapshot.bytes,
    offerCount: snapshot.offerCount,
    generatedAt: snapshot.generatedAt,
    health: snapshot.healthStatus as FeedHealth,
    overlays: overlays.map(({ language, sha256, bytes }) => ({ language, sha256, bytes })),
  };
}

function storeSnapshot(
  deps: PublishDeps,
  descriptor: PlatformDescriptor,
  runId: number | null,
  feed: Document<PlatformFeed>,
  overlays: SnapshotOverlayRow[],
): SnapshotRow {
  const row: SnapshotRow = {
    id: feed.doc.snapshotId,
    platformId: descriptor.id,
    runId,
    generatedAt: feed.doc.generatedAt,
    sha256: feed.sha256,
    bytes: feed.bytes,
    offerCount: feed.doc.offers.length,
    healthStatus: feed.doc.health.status,
    sourceCheckedAt: feed.doc.health.sourceCheckedAt,
    feedJson: feed.body,
    publishedAt: null,
  };
  transaction(deps.db, () => {
    ensurePlatform(deps.db, descriptor.id, deps.now());
    insertSnapshot(deps.db, row, overlays);
  });
  return row;
}

async function emitSnapshot(
  deps: PublishDeps,
  snapshot: SnapshotRow,
  overlays: readonly SnapshotOverlayRow[],
) {
  await emit(deps, feedKey(snapshot.platformId), snapshot.feedJson, snapshot.sha256, FEED_CACHE_CONTROL);
  for (const overlay of overlays) {
    await emit(
      deps,
      overlayKey(snapshot.platformId, overlay.language),
      overlay.body,
      overlay.sha256,
      FEED_CACHE_CONTROL,
    );
  }
}

/** Re-validates stored bytes of a snapshot (and its overlays) before they are republished. */
function revalidate(
  descriptor: PlatformDescriptor,
  snapshot: SnapshotRow,
  overlays: readonly SnapshotOverlayRow[],
) {
  const feed = parseFeed(snapshot.feedJson, descriptor.link);
  if (feed.platformId !== descriptor.id)
    throw new Error(`snapshot ${snapshot.id} belongs to ${feed.platformId}`);
  for (const overlay of overlays) {
    const parsed = parseOverlay(overlay.body);
    if (parsed.platformId !== descriptor.id || parsed.sourceSnapshotId !== snapshot.id) {
      throw new Error(`overlay ${overlay.language} does not belong to snapshot ${snapshot.id}`);
    }
  }
}

function lastGood(
  deps: PublishDeps,
  platformId: string,
): { snapshot: SnapshotRow; overlays: SnapshotOverlayRow[] } | null {
  const pointer = getPlatform(deps.db, platformId)?.lastGoodSnapshotId;
  const snapshot = pointer ? getSnapshot(deps.db, pointer) : null;
  return snapshot ? { snapshot, overlays: getSnapshotOverlays(deps.db, snapshot.id) } : null;
}

/** Builds + stores the empty feed for a platform without any good snapshot (not yet emitted). */
function createEmptySnapshot(deps: PublishDeps, descriptor: PlatformDescriptor) {
  const feed = buildFeed({
    descriptor,
    offers: [],
    coverage: [],
    sourceCheckedAt: null,
    previousGeneratedAt: latestSnapshotGeneratedAt(deps.db, descriptor.id),
    now: deps.now(),
  });
  return { snapshot: storeSnapshot(deps, descriptor, null, feed, []), overlays: [] as SnapshotOverlayRow[] };
}

function indexEntry(
  deps: PublishDeps,
  descriptor: PlatformDescriptor,
  snapshot: SnapshotRow,
  overlays: readonly SnapshotOverlayRow[],
  overrides: { publishedAt?: string; lastSuccessAt?: string } = {},
): IndexEntryInput {
  const hasAdapter = deps.adapterIds.has(descriptor.id);
  const lastSuccess =
    overrides.lastSuccessAt ?? lastRunWithStatus(deps.db, descriptor.id, 'success')?.finishedAt;
  return {
    descriptor,
    sha256: snapshot.sha256,
    bytes: snapshot.bytes,
    offerCount: snapshot.offerCount,
    feedHealth: snapshot.healthStatus as FeedHealth,
    updatedAt: overrides.publishedAt ?? snapshot.publishedAt ?? snapshot.generatedAt,
    sourceCheckedAt: snapshot.sourceCheckedAt,
    lastSuccessAt: lastSuccess ?? null,
    hasAdapter,
    translations: overlays.map(({ language, sha256, bytes }) => ({ language, sha256, bytes })),
  };
}

function markPublished(deps: PublishDeps, platformId: string, snapshotId: string, at: string): void {
  deps.db
    .prepare('UPDATE snapshots SET published_at = ? WHERE id = ? AND published_at IS NULL')
    .run(at, snapshotId);
  setLastGoodSnapshot(deps.db, platformId, snapshotId, deps.now());
}

// ---------------------------------------------------------------------------------------------
// public API

/**
 * Publishes a new generation of one platform (runner step 9), then the index. The last-good pointer
 * and `input.commit` are applied in one transaction only after every upload succeeded.
 */
export async function publishPlatform(deps: PublishDeps, input: PublishPlatformInput): Promise<PublishedRef> {
  const descriptor = requireDescriptor(deps, input.platformId);
  return withPublishLease(deps, async () => {
    const feed = buildFeed({
      descriptor,
      offers: input.offers,
      coverage: input.coverage,
      sourceCheckedAt: input.sourceCheckedAt,
      previousGeneratedAt: latestSnapshotGeneratedAt(deps.db, descriptor.id),
      now: deps.now(),
    });
    const overlays = overlaysFor(deps, feed.doc, input.translations, input.translationModel);
    const snapshot = storeSnapshot(deps, descriptor, input.runId, feed, overlays);
    const publishedAt = deps
      .now()
      .toISOString()
      .replace(/\.\d{3}Z$/, 'Z');
    await emitSnapshot(deps, snapshot, overlays);
    const index = await emitIndex(deps, {
      [descriptor.id]: {
        snapshot,
        overlays,
        overrides: { publishedAt, lastSuccessAt: publishedAt },
      },
    });
    const ref = refOf(snapshot, overlays);
    transaction(deps.db, () => {
      markPublished(deps, descriptor.id, snapshot.id, publishedAt);
      putKv(deps.db, INDEX_KV, index.doc.generatedAt, deps.now());
      input.commit?.(ref);
    });
    deps.log.info('published', {
      platform: descriptor.id,
      snapshotId: snapshot.id,
      offers: snapshot.offerCount,
      bytes: snapshot.bytes,
      overlays: overlays.map((overlay) => overlay.language),
      uploaded: deps.uploader?.name ?? 'none',
    });
    return ref;
  });
}

type IndexOverride = Record<
  string,
  {
    snapshot: SnapshotRow;
    overlays: readonly SnapshotOverlayRow[];
    overrides?: { publishedAt?: string; lastSuccessAt?: string };
  }
>;

/**
 * Builds + emits index.json over ALL bundled platforms. Platforms without a good snapshot get an
 * empty feed first (emitted before the index so every index entry points at an existing document).
 */
async function emitIndex(deps: PublishDeps, override: IndexOverride = {}) {
  const entries: IndexEntryInput[] = [];
  const created: { platformId: string; snapshotId: string }[] = [];
  for (const descriptor of descriptorsOf(deps)) {
    const pending = override[descriptor.id];
    if (pending) {
      entries.push(indexEntry(deps, descriptor, pending.snapshot, pending.overlays, pending.overrides));
      continue;
    }
    let current = lastGood(deps, descriptor.id);
    if (!current) {
      current = createEmptySnapshot(deps, descriptor);
      await emitSnapshot(deps, current.snapshot, current.overlays);
      created.push({ platformId: descriptor.id, snapshotId: current.snapshot.id });
    }
    entries.push(indexEntry(deps, descriptor, current.snapshot, current.overlays));
  }
  const index = buildIndex(entries, deps.now(), getKv<string>(deps.db, INDEX_KV));
  await emit(deps, INDEX_KEY, index.body, index.sha256, INDEX_CACHE_CONTROL);
  if (created.length > 0) {
    transaction(deps.db, () => {
      for (const entry of created)
        markPublished(deps, entry.platformId, entry.snapshotId, index.doc.generatedAt);
    });
  }
  return index;
}

export interface PublishAllResult {
  platforms: { id: string; snapshotId: string; offerCount: number; empty: boolean }[];
  indexSha256: string;
  indexGeneratedAt: string;
}

/**
 * Re-validates every platform's last-good snapshot, republishes its exact bytes (healing partial
 * uploads), creates empty feeds where needed and republishes the index.
 */
export async function publishAll(deps: PublishDeps): Promise<PublishAllResult> {
  return withPublishLease(deps, async () => {
    const platforms: PublishAllResult['platforms'] = [];
    for (const descriptor of descriptorsOf(deps)) {
      const current = lastGood(deps, descriptor.id);
      if (!current) continue;
      try {
        revalidate(descriptor, current.snapshot, current.overlays);
        await emitSnapshot(deps, current.snapshot, current.overlays);
      } catch (err) {
        // One platform's stale snapshot (e.g. after a validator change) must not block the others;
        // its previously published files stay in place until its next good run.
        deps.log.error('republish failed; keeping published files', {
          platform: descriptor.id,
          snapshotId: current.snapshot.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    const index = await emitIndex(deps);
    putKv(deps.db, INDEX_KV, index.doc.generatedAt, deps.now());
    for (const entry of index.doc.platforms) {
      const snapshot = lastGood(deps, entry.id)?.snapshot;
      platforms.push({
        id: entry.id,
        snapshotId: snapshot?.id ?? '',
        offerCount: entry.offerCount,
        empty: entry.offerCount === 0,
      });
    }
    deps.log.info('published all', { platforms: platforms.length, uploaded: deps.uploader?.name ?? 'none' });
    return { platforms, indexSha256: index.sha256, indexGeneratedAt: index.doc.generatedAt };
  });
}

export interface ExportResult {
  outDir: string;
  files: string[];
}

/**
 * Writes the current last-good documents (exact stored bytes) plus a freshly built index to `outDir`
 * without uploading or changing the DB. Platforms without a snapshot get an in-memory empty feed.
 */
export function exportFeeds(deps: Omit<PublishDeps, 'uploader' | 'owner'>): ExportResult {
  const files: string[] = [];
  const write = (key: string, body: string) => {
    writeAtomic(join(deps.outDir, key), body);
    files.push(key);
  };
  const entries: IndexEntryInput[] = [];
  const full: PublishDeps = { ...deps, uploader: null, owner: 'export' };
  for (const descriptor of descriptorsOf(full)) {
    const current = lastGood(full, descriptor.id);
    if (current) {
      revalidate(descriptor, current.snapshot, current.overlays);
      write(feedKey(descriptor.id), current.snapshot.feedJson);
      for (const overlay of current.overlays)
        write(overlayKey(descriptor.id, overlay.language), overlay.body);
      entries.push(indexEntry(full, descriptor, current.snapshot, current.overlays));
      continue;
    }
    const feed = buildFeed({
      descriptor,
      offers: [],
      coverage: [],
      sourceCheckedAt: null,
      previousGeneratedAt: null,
      now: deps.now(),
    });
    write(feedKey(descriptor.id), feed.body);
    const snapshot: SnapshotRow = {
      id: feed.doc.snapshotId,
      platformId: descriptor.id,
      runId: null,
      generatedAt: feed.doc.generatedAt,
      sha256: feed.sha256,
      bytes: feed.bytes,
      offerCount: 0,
      healthStatus: feed.doc.health.status,
      sourceCheckedAt: null,
      feedJson: feed.body,
      publishedAt: null,
    };
    entries.push(indexEntry(full, descriptor, snapshot, []));
  }
  const index = buildIndex(entries, deps.now(), getKv<string>(deps.db, INDEX_KV));
  write(INDEX_KEY, index.body);
  return { outDir: deps.outDir, files };
}

export { buildFeed, buildIndex, buildOverlay } from './feed.ts';
export { createR2Uploader, type ObjectUploader, r2ConfigFromEnv } from './r2.ts';
