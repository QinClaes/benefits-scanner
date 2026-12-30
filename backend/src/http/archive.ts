/**
 * Raw response archive: gzip bodies under `<dataDir>/raw/<platform>/<runUuid>/<sha256>.gz` plus an
 * `index.jsonl` line per response. Only an allowlist of response headers is kept; cookies,
 * authorization and request bodies are never stored (only the request body's sha256, for replay).
 */
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { appendFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { gunzip, gzip } from 'node:zlib';

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);

export const ARCHIVE_HEADER_ALLOWLIST: readonly string[] = [
  'content-type',
  'etag',
  'last-modified',
  'location',
  'cache-control',
  'retry-after',
  'cf-mitigated',
];

const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
export const ARCHIVE_INDEX_FILE = 'index.jsonl';

export interface ArchiveEntry {
  url: string;
  method: string;
  status: number;
  headers: Record<string, string>;
  sha256: string;
  bytes: number;
  fetchedAt: string;
  label: string | null;
  requestBodySha256?: string;
  /** Present (true) when the body was served from http_cache after a 304. */
  notModified?: boolean;
  /** False when the request opted out of archiving (`archive: false`): metadata only, no body file. */
  bodyStored?: false;
}

export interface ArchiveWriteInput {
  url: string;
  method: string;
  status: number;
  /** Full response headers; filtered through ARCHIVE_HEADER_ALLOWLIST before writing. */
  headers: Record<string, string>;
  sha256: string;
  fetchedAt: string;
  label?: string | null;
  requestBodySha256?: string | null;
  notModified?: boolean;
}

export interface RawArchive {
  readonly platformId: string;
  readonly runUuid: string;
  /** Directory of this run's archive (created lazily on first write). */
  readonly dir: string;
  /**
   * Writes the gzip body (deduplicated by sha256) and appends an index line. Returns the body path.
   * With `body === null` only a metadata line is written (`bodyStored: false`) and null is returned.
   */
  write(input: ArchiveWriteInput, body: Uint8Array | null, bytes?: number): Promise<string | null>;
}

function assertSegment(kind: string, value: string): void {
  if (!SAFE_SEGMENT.test(value)) throw new Error(`invalid ${kind} for raw archive: ${JSON.stringify(value)}`);
}

export function rawPlatformDir(dataDir: string, platformId: string): string {
  assertSegment('platformId', platformId);
  return join(dataDir, 'raw', platformId);
}

export function rawRunDir(dataDir: string, platformId: string, runUuid: string): string {
  assertSegment('runUuid', runUuid);
  return join(rawPlatformDir(dataDir, platformId), runUuid);
}

export function filterArchiveHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of ARCHIVE_HEADER_ALLOWLIST) {
    const value = headers[name];
    if (value !== undefined) out[name] = value;
  }
  return out;
}

export function createRawArchive(dataDir: string, platformId: string, runUuid: string): RawArchive {
  const dir = rawRunDir(dataDir, platformId, runUuid);
  const indexPath = join(dir, ARCHIVE_INDEX_FILE);
  let ready: Promise<unknown> | null = null;
  // Serialise index appends so lines never interleave.
  let chain: Promise<unknown> = Promise.resolve();

  return {
    platformId,
    runUuid,
    dir,
    async write(input, body, bytes) {
      if (!SHA256_HEX.test(input.sha256)) throw new Error('archive: invalid sha256');
      ready ??= mkdir(dir, { recursive: true });
      await ready;
      const bodyPath = body === null ? null : join(dir, `${input.sha256}.gz`);
      if (body !== null && bodyPath !== null && !existsSync(bodyPath)) {
        const tmp = `${bodyPath}.tmp-${randomBytes(6).toString('hex')}`;
        await writeFile(tmp, await gzipAsync(body));
        await rename(tmp, bodyPath);
      }
      const entry: ArchiveEntry = {
        url: input.url,
        method: input.method,
        status: input.status,
        headers: filterArchiveHeaders(input.headers),
        sha256: input.sha256,
        bytes: body?.byteLength ?? bytes ?? 0,
        fetchedAt: input.fetchedAt,
        label: input.label ?? null,
      };
      if (input.requestBodySha256) entry.requestBodySha256 = input.requestBodySha256;
      if (input.notModified) entry.notModified = true;
      if (body === null) entry.bodyStored = false;
      const line = `${JSON.stringify(entry)}\n`;
      const next = chain.then(() => appendFile(indexPath, line));
      chain = next.catch(() => undefined);
      await next;
      return bodyPath;
    },
  };
}

/** Reads and gunzips an archived body; null when the file no longer exists (e.g. pruned). */
export async function readRawBody(path: string): Promise<Buffer | null> {
  try {
    return await gunzipAsync(await readFile(path));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

/** Parses a run's index.jsonl (synchronously). Throws when the run has no archive. */
export function readArchiveIndex(dir: string): ArchiveEntry[] {
  const text = readFileSync(join(dir, ARCHIVE_INDEX_FILE), 'utf8');
  const entries: ArchiveEntry[] = [];
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    entries.push(JSON.parse(line) as ArchiveEntry);
  }
  return entries;
}

export interface PruneOptions {
  /** Run uuids that must never be deleted (e.g. the run currently in progress). */
  protect?: readonly string[];
}

/**
 * Keeps the newest `keep` run directories of a platform (by index.jsonl mtime, falling back to the
 * directory mtime) and deletes the rest. Returns the removed run uuids.
 */
export async function pruneRawArchives(
  dataDir: string,
  platformId: string,
  keep = 5,
  options: PruneOptions = {},
): Promise<string[]> {
  const base = rawPlatformDir(dataDir, platformId);
  let names: string[];
  try {
    const dirents = await readdir(base, { withFileTypes: true });
    names = dirents.filter((d) => d.isDirectory() && SAFE_SEGMENT.test(d.name)).map((d) => d.name);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  const runs: { name: string; time: number }[] = [];
  for (const name of names) {
    const dir = join(base, name);
    let time: number;
    try {
      time = (await stat(join(dir, ARCHIVE_INDEX_FILE))).mtimeMs;
    } catch {
      time = (await stat(dir)).mtimeMs;
    }
    runs.push({ name, time });
  }
  runs.sort((a, b) => b.time - a.time || (a.name < b.name ? 1 : -1));
  const protect = new Set(options.protect ?? []);
  const removed: string[] = [];
  for (const run of runs.slice(Math.max(0, keep))) {
    if (protect.has(run.name)) continue;
    await rm(join(base, run.name), { recursive: true, force: true });
    removed.push(run.name);
  }
  return removed;
}
