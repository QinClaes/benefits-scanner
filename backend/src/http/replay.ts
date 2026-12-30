/**
 * Replay source: answers requests from an archived run (see archive.ts) without touching the network.
 * Matching is by (method, url, request body sha256 when present), consuming entries in archive order so
 * repeated requests to the same URL replay their successive responses.
 */
import { join } from 'node:path';
import { type ArchiveEntry, rawRunDir, readArchiveIndex, readRawBody } from './archive.ts';

export interface ReplayHit {
  entry: ArchiveEntry;
  /** Decompressed body; empty when the original response was not archived (`archive: false`). */
  body: Buffer;
}

export interface ReplaySource {
  readonly runUuid: string;
  /** Returns the next unconsumed archived response for this request, or null on a miss. */
  take(req: { method: string; url: string; requestBodySha256: string | null }): Promise<ReplayHit | null>;
  /** Number of archived responses not (yet) consumed. */
  remaining(): number;
}

function key(method: string, url: string, bodySha: string | null | undefined): string {
  return `${method.toUpperCase()} ${url} ${bodySha ?? ''}`;
}

export function createReplaySource(dataDir: string, platformId: string, runUuid: string): ReplaySource {
  const dir = rawRunDir(dataDir, platformId, runUuid);
  let entries: ArchiveEntry[];
  try {
    entries = readArchiveIndex(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`replay: no raw archive for ${platformId}/${runUuid}`);
    }
    throw err;
  }
  const queues = new Map<string, ArchiveEntry[]>();
  for (const entry of entries) {
    const k = key(entry.method, entry.url, entry.requestBodySha256);
    const queue = queues.get(k);
    if (queue) queue.push(entry);
    else queues.set(k, [entry]);
  }
  let left = entries.length;

  return {
    runUuid,
    async take(req) {
      const queue = queues.get(key(req.method, req.url, req.requestBodySha256));
      const entry = queue?.shift();
      if (!entry) return null;
      left--;
      if (entry.bodyStored === false) return { entry, body: Buffer.alloc(0) };
      const body = await readRawBody(join(dir, `${entry.sha256}.gz`));
      if (body === null) throw new Error(`replay: archived body ${entry.sha256} missing in ${runUuid}`);
      return { entry, body };
    },
    remaining() {
      return left;
    },
  };
}
