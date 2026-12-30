import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { TransportError } from '../src/contract.ts';
import {
  ARCHIVE_INDEX_FILE,
  createRawArchive,
  pruneRawArchives,
  rawRunDir,
  readArchiveIndex,
} from '../src/http/archive.ts';
import { createReplaySource } from '../src/http/replay.ts';
import {
  createTransport,
  type HttpCacheEntry,
  type HttpCachePut,
  type HttpCacheStore,
  type TransportOptions,
} from '../src/http/transport.ts';
import { budgets, fakeClock, fakeFetch, memoryLogger, text } from './http-helpers.ts';

const ORIGIN = 'https://example.test';
const roots: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'bs-http-'));
  roots.push(dir);
  return dir;
}
after(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

function transportWith(
  responders: Parameters<typeof fakeFetch>[0],
  extra: Partial<TransportOptions> & { dataDir?: string; runUuid?: string } = {},
) {
  const clock = fakeClock();
  const fake = fakeFetch(responders, clock);
  const runUuid = extra.runUuid ?? 'run-1';
  const archive = extra.dataDir ? createRawArchive(extra.dataDir, 'demo', runUuid) : undefined;
  const transport = createTransport({
    platformId: 'demo',
    runUuid,
    origins: [ORIGIN],
    budgets: budgets(),
    log: memoryLogger(),
    fetchImpl: fake.impl,
    sleep: clock.sleep,
    now: clock.now,
    ...(archive ? { archive } : {}),
    ...extra,
  });
  return { transport, fake, clock, archive };
}

function memoryCache(initial: Record<string, HttpCacheEntry> = {}) {
  const map = new Map<string, HttpCacheEntry>(Object.entries(initial));
  const puts: HttpCachePut[] = [];
  const store: HttpCacheStore = {
    get: (url) => map.get(url) ?? null,
    put: (entry) => {
      puts.push(entry);
      map.set(entry.url, {
        etag: entry.etag,
        lastModified: entry.lastModified,
        status: entry.status,
        rawPath: entry.rawPath,
      });
    },
  };
  return { store, puts, map };
}

describe('raw archive', () => {
  it('writes gzip bodies by sha256 and an index with allowlisted headers only', async () => {
    const dataDir = tempDir();
    const headers = new Headers({
      'content-type': 'text/html',
      etag: '"e1"',
      'x-secret-header': 'nope',
      authorization: 'Bearer abc',
    });
    headers.append('set-cookie', 'CBG3FE=supersecret; Path=/');
    const { transport } = transportWith(() => new Response('<p>hi</p>', { headers }), { dataDir });
    const res = await transport.request({
      url: `${ORIGIN}/a?x=1`,
      method: 'POST',
      body: 'password=hunter2',
      headers: { cookie: 'CBG3FE=supersecret', authorization: 'Bearer abc' },
      label: 'overview',
    });
    const dir = rawRunDir(dataDir, 'demo', 'run-1');
    const gz = join(dir, `${res.sha256}.gz`);
    assert.equal(gunzipSync(readFileSync(gz)).toString(), '<p>hi</p>');
    const [entry] = readArchiveIndex(dir);
    assert.ok(entry);
    assert.equal(entry.url, `${ORIGIN}/a?x=1`);
    assert.equal(entry.method, 'POST');
    assert.equal(entry.status, 200);
    assert.equal(entry.label, 'overview');
    assert.equal(entry.bytes, 9);
    assert.deepEqual(entry.headers, { 'content-type': 'text/html', etag: '"e1"' });
    assert.match(entry.requestBodySha256 ?? '', /^[0-9a-f]{64}$/);
    const everything = readdirSync(dir)
      .map((f) =>
        f.endsWith('.gz')
          ? gunzipSync(readFileSync(join(dir, f))).toString()
          : readFileSync(join(dir, f), 'utf8'),
      )
      .join('\n');
    for (const secret of ['supersecret', 'hunter2', 'Bearer', 'set-cookie', 'x-secret-header']) {
      assert.ok(!everything.includes(secret), `archive must not contain ${secret}`);
    }
  });

  it('dedupes identical bodies and appends one index line per response', async () => {
    const dataDir = tempDir();
    const { transport } = transportWith(() => text('same'), { dataDir });
    await transport.request({ url: `${ORIGIN}/1` });
    await transport.request({ url: `${ORIGIN}/2` });
    const dir = rawRunDir(dataDir, 'demo', 'run-1');
    assert.equal(readdirSync(dir).filter((f) => f.endsWith('.gz')).length, 1);
    assert.equal(readArchiveIndex(dir).length, 2);
  });

  it('respects archive: false (metadata only, no body file)', async () => {
    const dataDir = tempDir();
    const { transport } = transportWith(() => text('personal data'), { dataDir });
    const res = await transport.request({ url: `${ORIGIN}/me`, archive: false, method: 'POST', body: 'a=b' });
    const dir = rawRunDir(dataDir, 'demo', 'run-1');
    assert.ok(!existsSync(join(dir, `${res.sha256}.gz`)));
    const [entry] = readArchiveIndex(dir);
    assert.equal(entry?.bodyStored, false);
    assert.equal(entry?.requestBodySha256, undefined);
  });

  it('rejects unsafe path segments', () => {
    assert.throws(() => createRawArchive(tempDir(), '../etc', 'r'));
    assert.throws(() => createRawArchive(tempDir(), 'demo', '../../x'));
  });

  it('prunes to the newest N runs by index mtime, honouring protect', async () => {
    const dataDir = tempDir();
    const base = Date.now() / 1000;
    for (let i = 0; i < 8; i++) {
      const archive = createRawArchive(dataDir, 'demo', `run-${i}`);
      await archive.write(
        { url: `${ORIGIN}/`, method: 'GET', status: 200, headers: {}, sha256: 'a'.repeat(64), fetchedAt: '' },
        Buffer.from(`x${i}`),
      );
      const t = base - (8 - i) * 60;
      utimesSync(join(archive.dir, ARCHIVE_INDEX_FILE), t, t);
    }
    createRawArchive(dataDir, 'other', 'keep-me');
    const removed = await pruneRawArchives(dataDir, 'demo', 5, { protect: ['run-0'] });
    assert.deepEqual(removed.sort(), ['run-1', 'run-2']);
    const left = readdirSync(join(dataDir, 'raw', 'demo')).sort();
    assert.deepEqual(left, ['run-0', 'run-3', 'run-4', 'run-5', 'run-6', 'run-7']);
    assert.deepEqual(await pruneRawArchives(dataDir, 'missing'), []);
  });
});

describe('conditional requests', () => {
  it('sends validators and serves the cached body on 304 (from archive path)', async () => {
    const dataDir = tempDir();
    const cache = memoryCache();
    const first = transportWith(
      () => text('v1', { headers: { etag: '"abc"', 'last-modified': 'Mon, 01 Jun 2026 08:00:00 GMT' } }),
      {
        dataDir,
        runUuid: 'run-a',
        cache: cache.store,
      },
    );
    const r1 = await first.transport.request({ url: `${ORIGIN}/feed`, conditional: true });
    assert.equal(r1.notModified, false);
    assert.equal(cache.puts.length, 1);
    assert.equal(cache.puts[0]?.etag, '"abc"');
    assert.ok(cache.puts[0]?.rawPath?.endsWith(`${r1.sha256}.gz`));

    const second = transportWith(() => new Response(null, { status: 304, headers: { etag: '"abc"' } }), {
      dataDir,
      runUuid: 'run-b',
      cache: cache.store,
    });
    const r2 = await second.transport.request({ url: `${ORIGIN}/feed`, conditional: true });
    assert.equal(second.fake.calls[0]?.headers.get('if-none-match'), '"abc"');
    assert.equal(second.fake.calls[0]?.headers.get('if-modified-since'), 'Mon, 01 Jun 2026 08:00:00 GMT');
    assert.equal(r2.status, 200);
    assert.equal(r2.notModified, true);
    assert.equal(r2.body, 'v1');
    assert.equal(r2.sha256, r1.sha256);
    // The 304 run also archives the body, so replaying run-b works on its own.
    const [entry] = readArchiveIndex(rawRunDir(dataDir, 'demo', 'run-b'));
    assert.equal(entry?.notModified, true);
    assert.equal(entry?.status, 200);
  });

  it('uses a stored body when the store keeps bodies', async () => {
    const cache = memoryCache({ [`${ORIGIN}/x`]: { etag: null, lastModified: 'yesterday', body: 'kept' } });
    const { transport, fake } = transportWith(() => new Response(null, { status: 304 }), {
      cache: cache.store,
    });
    const res = await transport.request({ url: `${ORIGIN}/x`, conditional: true });
    assert.equal(fake.calls[0]?.headers.get('if-none-match'), null);
    assert.equal(fake.calls[0]?.headers.get('if-modified-since'), 'yesterday');
    assert.equal(res.body, 'kept');
    assert.equal(res.notModified, true);
  });

  it('sends no validators when the cached body is gone (pruned)', async () => {
    const cache = memoryCache({
      [`${ORIGIN}/x`]: { etag: '"e"', lastModified: null, rawPath: '/nonexistent/a.gz' },
    });
    const { transport, fake } = transportWith(() => text('fresh', { headers: { etag: '"f"' } }), {
      cache: cache.store,
    });
    const res = await transport.request({ url: `${ORIGIN}/x`, conditional: true });
    assert.equal(fake.calls[0]?.headers.get('if-none-match'), null);
    assert.equal(res.body, 'fresh');
    assert.equal(cache.puts[0]?.etag, '"f"');
  });

  it('ignores the cache without conditional: true', async () => {
    const cache = memoryCache({ [`${ORIGIN}/x`]: { etag: '"e"', lastModified: null, body: 'old' } });
    const { transport, fake } = transportWith(() => text('new', { headers: { etag: '"n"' } }), {
      cache: cache.store,
    });
    await transport.request({ url: `${ORIGIN}/x` });
    assert.equal(fake.calls[0]?.headers.get('if-none-match'), null);
    assert.equal(cache.puts.length, 0);
  });
});

describe('replay', () => {
  it('replays archived responses in order without network, matching method/url/body', async () => {
    const dataDir = tempDir();
    let n = 0;
    const live = transportWith(
      (call) => {
        n++;
        if (call.method === 'POST')
          return text(`post:${call.body}`, { headers: { 'content-type': 'text/plain' } });
        if (call.url.endsWith('/redirect'))
          return new Response(null, { status: 302, headers: { location: '/login' } });
        return text(`get${n}`);
      },
      { dataDir, runUuid: 'orig' },
    );
    await live.transport.request({ url: `${ORIGIN}/page` });
    await live.transport.request({ url: `${ORIGIN}/page` });
    await live.transport.request({ url: `${ORIGIN}/api`, method: 'POST', body: '{"q":1}' });
    await live.transport.request({ url: `${ORIGIN}/api`, method: 'POST', body: '{"q":2}' });
    await live.transport.request({ url: `${ORIGIN}/redirect` });

    const replay = createReplaySource(dataDir, 'demo', 'orig');
    const fetchImpl = (async () => {
      throw new Error('network must not be used in replay');
    }) as typeof fetch;
    const t = createTransport({
      platformId: 'demo',
      runUuid: 'replay-1',
      origins: [ORIGIN],
      budgets: budgets(),
      log: memoryLogger(),
      replay,
      fetchImpl,
    });
    const b = await t.request({ url: `${ORIGIN}/api`, method: 'POST', body: '{"q":2}' });
    assert.equal(b.body, 'post:{"q":2}');
    assert.equal(b.replayed, true);
    assert.equal(b.headers['content-type'], 'text/plain');
    assert.equal((await t.request({ url: `${ORIGIN}/page` })).body, 'get1');
    assert.equal((await t.request({ url: `${ORIGIN}/page` })).body, 'get2');
    const redirect = await t.request({ url: `${ORIGIN}/redirect` });
    assert.equal(redirect.status, 302);
    assert.equal(redirect.headers.location, '/login');
    assert.equal(replay.remaining(), 1);
    await assert.rejects(t.request({ url: `${ORIGIN}/page` }), (err: unknown) => {
      return err instanceof TransportError && err.kind === 'replay-miss';
    });
    await assert.rejects(t.request({ url: `${ORIGIN}/api`, method: 'POST', body: '{"q":3}' }), /replay-miss/);
    await assert.rejects(t.request({ url: 'https://elsewhere.test/' }), /origin/);
    assert.equal(t.usage.requests, 4);
  });

  it('throws when the run has no archive', () => {
    assert.throws(() => createReplaySource(tempDir(), 'demo', 'nope'), /no raw archive/);
  });
});
