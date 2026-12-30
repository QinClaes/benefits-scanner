import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { type Offer, validateFeed, validateIndex } from '@benefits-scanner/schema';
import { openDb } from '../src/db/index.ts';
import { getPlatform } from '../src/db/state.ts';
import { silentLogger } from '../src/log.ts';
import { descriptorFor, loadDescriptors } from '../src/platforms.ts';
import {
  buildFeed,
  buildIndex,
  buildOverlay,
  feedHealth,
  type IndexEntryInput,
} from '../src/publish/feed.ts';
import { exportFeeds, publishAll, publishPlatform } from '../src/publish/index.ts';
import type { ObjectUploader } from '../src/publish/r2.ts';
import { contentHashOf, dataOf } from '../src/runner/assemble.ts';

const cera = descriptorFor('cera');
assert.ok(cera);
const NOW = new Date('2026-12-30T10:00:00.400Z');

function offer(i: number, checkedAt = '2026-12-30T09:00:00Z'): Offer {
  const base: Offer = {
    id: `cera:o${i}`,
    merchant: { name: `Shop${i}`, logoUrl: null },
    title: `Title ${i}`,
    benefit: null,
    summary: null,
    type: 'discount',
    categories: [],
    link: { kind: 'absolute', url: `https://voordelen.cera.coop/o${i}` },
    matching: [],
    sources: [{ type: 'catalogue', url: `https://voordelen.cera.coop/o${i}`, checkedAt }],
    firstSeenAt: '2026-12-01T00:00:00Z',
    contentHash: '',
  };
  base.contentHash = contentHashOf(dataOf(base));
  return base;
}

test('feedHealth: degraded/failed sources degrade; zero offers empty; gaps from notes', () => {
  assert.deepEqual(feedHealth({ coverage: [{ status: 'ok' }], offerCount: 3 }), {
    status: 'healthy',
    coverageGaps: [],
  });
  assert.deepEqual(
    feedHealth({
      coverage: [
        { status: 'degraded', note: 'magazine missing' },
        { status: 'failed', note: 'magazine missing' },
      ],
      offerCount: 3,
    }),
    { status: 'degraded', coverageGaps: ['magazine missing'] },
  );
  assert.equal(feedHealth({ coverage: [{ status: 'failed' }], offerCount: 0 }).status, 'empty');
  assert.deepEqual(
    feedHealth({ coverage: [{ status: 'limited', note: 'sitemap blocked' }], offerCount: 3 }),
    {
      status: 'healthy',
      coverageGaps: ['sitemap blocked'],
    },
  );
});

test('buildFeed: generatedAt ≥ observations and > previous; snapshotId format', () => {
  const future = buildFeed({
    descriptor: cera,
    offers: [offer(1, '2026-12-30T11:00:00Z')],
    coverage: [],
    sourceCheckedAt: '2026-12-30T10:30:00Z',
    previousGeneratedAt: null,
    now: NOW,
  });
  assert.equal(future.doc.generatedAt, '2026-12-30T11:00:00Z');
  assert.match(future.doc.snapshotId, /^cera-2026-12-30T11:00:00Z-[0-9a-f]{12}$/);
  const later = buildFeed({
    descriptor: cera,
    offers: [offer(1)],
    coverage: [],
    sourceCheckedAt: null,
    previousGeneratedAt: '2026-12-31T00:00:00Z',
    now: NOW,
  });
  assert.equal(later.doc.generatedAt, '2026-12-31T00:00:01Z');
  validateFeed(JSON.parse(later.body), cera.link);
});

test('buildOverlay: only current offers with a translation', () => {
  const feed = buildFeed({
    descriptor: cera,
    offers: [offer(1), offer(2)],
    coverage: [],
    sourceCheckedAt: null,
    previousGeneratedAt: null,
    now: NOW,
  });
  const o1 = feed.doc.offers[0];
  assert.ok(o1);
  const translations = new Map([
    [o1.contentHash, { model: 'm', text: { contentHash: o1.contentHash, title: 'EN' } }],
    ['f'.repeat(64), { model: 'm', text: { contentHash: 'f'.repeat(64), title: 'stale' } }],
  ]);
  const overlay = buildOverlay({ feed: feed.doc, language: 'en', translations });
  assert.deepEqual(Object.keys(overlay?.doc.offers ?? {}), ['cera:o1']);
  assert.equal(buildOverlay({ feed: feed.doc, language: 'fr', translations: new Map() }), null);
});

test('buildIndex: stale after 2× interval; adapterless platforms keep feed health', () => {
  const base = (id: string, over: Partial<IndexEntryInput> = {}): IndexEntryInput => {
    const descriptor = descriptorFor(id);
    assert.ok(descriptor);
    return {
      descriptor,
      sha256: 'a'.repeat(64),
      bytes: 10,
      offerCount: 5,
      feedHealth: 'healthy',
      updatedAt: '2026-12-01T00:00:00Z',
      sourceCheckedAt: null,
      lastSuccessAt: '2026-12-20T00:00:00Z',
      hasAdapter: true,
      translations: [],
      ...over,
    };
  };
  const index = buildIndex(
    [
      base('cera'),
      base('benefitsatwork', { lastSuccessAt: '2026-12-15T09:00:00Z' }),
      base('luminus', { hasAdapter: false, offerCount: 0, feedHealth: 'empty', lastSuccessAt: null }),
    ],
    NOW,
    '2026-12-30T10:00:05Z',
  );
  assert.deepEqual(
    index.doc.platforms.map((p) => [p.id, p.health]),
    [
      ['cera', 'healthy'],
      ['benefitsatwork', 'stale'],
      ['luminus', 'empty'],
    ],
  );
  assert.equal(index.doc.generatedAt, '2026-12-30T10:00:05Z', 'never earlier than the previous index');
});

test('publishPlatform / publishAll / exportFeeds', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bs-publish-'));
  const db = openDb(':memory:');
  const uploads: string[] = [];
  let failUploads = false;
  const uploader: ObjectUploader = {
    name: 'fake',
    async put(key) {
      if (failUploads) throw new Error('R2 down');
      uploads.push(key);
    },
  };
  const deps = {
    db,
    outDir: join(dir, 'out'),
    uploader,
    log: silentLogger,
    now: () => NOW,
    adapterIds: new Set(['cera', 'benefitsatwork']),
    owner: 'test',
  };
  const ref = await publishPlatform(deps, {
    platformId: 'cera',
    runId: null,
    offers: [offer(1)],
    coverage: [],
    sourceCheckedAt: '2026-12-30T09:00:00Z',
  });
  assert.equal(getPlatform(db, 'cera')?.lastGoodSnapshotId, ref.snapshotId);
  const stored = db.prepare('SELECT feed_json FROM snapshots WHERE id = ?').get(ref.snapshotId)?.feed_json;
  assert.equal(
    stored,
    readFileSync(join(dir, 'out/v2/platforms/cera.json'), 'utf8'),
    'snapshot stores published bytes',
  );
  assert.equal(uploads[0], 'v2/platforms/cera.json');
  assert.equal(uploads.at(-1), 'v2/index.json');

  // failed upload: pointer stays
  failUploads = true;
  await assert.rejects(
    publishPlatform(deps, {
      platformId: 'cera',
      runId: null,
      offers: [offer(2)],
      coverage: [],
      sourceCheckedAt: null,
    }),
    /R2 down/,
  );
  assert.equal(getPlatform(db, 'cera')?.lastGoodSnapshotId, ref.snapshotId);
  failUploads = false;

  uploads.length = 0;
  const all = await publishAll(deps);
  assert.equal(all.platforms.length, loadDescriptors().length);
  assert.ok(uploads.includes('v2/platforms/cera.json'));
  assert.equal(uploads.at(-1), 'v2/index.json');
  const index = validateIndex(JSON.parse(readFileSync(join(dir, 'out/v2/index.json'), 'utf8')));
  assert.equal(index.platforms.find((p) => p.id === 'cera')?.sha256, ref.sha256);

  const exported = exportFeeds({ ...deps, outDir: join(dir, 'export') });
  assert.ok(exported.files.includes('v2/index.json'));
  assert.equal(
    readFileSync(join(dir, 'export/v2/platforms/cera.json'), 'utf8'),
    readFileSync(join(dir, 'out/v2/platforms/cera.json'), 'utf8'),
  );
  db.close();
});
