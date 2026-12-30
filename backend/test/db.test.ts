import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { migrate, openDb, readMigrations, schemaVersion, transaction } from '../src/db/index.ts';
import { insertSnapshot, loadOffers, type StoredOffer, saveOffers } from '../src/db/offers.ts';
import { pruneRuns, pruneSnapshots } from '../src/db/retention.ts';
import { finishRun, getRunByUuid, insertRun, lastFullSuccess, listRuns } from '../src/db/runs.ts';
import {
  ensurePlatform,
  getKv,
  getPlatform,
  listLeases,
  loadSchedule,
  putKv,
  putLease,
  recordSourceAttempt,
  recoverInterrupted,
  setLastGoodSnapshot,
  setLastRun,
} from '../src/db/state.ts';
import { createSqliteAiStore, createSqliteHttpCache, loadTranslations } from '../src/db/stores.ts';

const NOW = new Date('2026-12-30T10:00:00Z');

function memDb() {
  return openDb(':memory:');
}

test('openDb applies pragmas and migrations once', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bs-db-'));
  const db = openDb(join(dir, 'nested', 'state.db'));
  assert.equal(db.prepare('PRAGMA journal_mode').get()?.journal_mode, 'wal');
  assert.equal(db.prepare('PRAGMA foreign_keys').get()?.foreign_keys, 1);
  assert.equal(db.prepare('PRAGMA busy_timeout').get()?.timeout, 10000);
  assert.equal(db.prepare('PRAGMA synchronous').get()?.synchronous, 1);
  assert.equal(schemaVersion(db), 1);
  assert.deepEqual(migrate(db), []);
  db.close();
});

test('migrations run in order, each in a transaction; a failing one rolls back', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bs-mig-'));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, '001_a.sql'), 'CREATE TABLE a (x INTEGER);');
  writeFileSync(join(dir, '002_b.sql'), 'CREATE TABLE b (x INTEGER); INSERT INTO nope VALUES (1);');
  writeFileSync(join(dir, 'README.md'), 'ignored');
  assert.deepEqual(
    readMigrations(dir).map((m) => m.version),
    [1, 2],
  );
  const db = openDb(':memory:', { migrate: false });
  assert.throws(() => migrate(db, dir));
  assert.equal(schemaVersion(db), 1);
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name = 'b'").get(), undefined);
  db.close();
});

test('transaction nests via savepoints', () => {
  const db = memDb();
  putKv(db, 'k', 1, NOW);
  transaction(db, () => {
    putKv(db, 'k', 2, NOW);
    assert.throws(() =>
      transaction(db, () => {
        putKv(db, 'k', 3, NOW);
        throw new Error('inner');
      }),
    );
  });
  assert.equal(getKv<number>(db, 'k'), 2);
  db.close();
});

test('platforms, runs and schedule', () => {
  const db = memDb();
  ensurePlatform(db, 'cera', NOW);
  const id = insertRun(db, {
    platformId: 'cera',
    uuid: 'u1',
    trigger: 'manual',
    startedAt: NOW.toISOString(),
    adapterVersion: '1',
  });
  setLastRun(db, 'cera', id, NOW);
  finishRun(db, id, {
    status: 'success',
    reason: null,
    finishedAt: NOW.toISOString(),
    requests: 3,
    bytes: 10,
    offersTotal: 2,
    stats: { partial: true },
  });
  const id2 = insertRun(db, {
    platformId: 'cera',
    uuid: 'u2',
    trigger: 'manual',
    startedAt: '2026-12-29T10:00:00Z',
    adapterVersion: '1',
  });
  finishRun(db, id2, {
    status: 'success',
    reason: null,
    finishedAt: NOW.toISOString(),
    requests: 0,
    bytes: 0,
    stats: {},
  });
  assert.equal(getPlatform(db, 'cera')?.lastRunId, id);
  assert.equal(listRuns(db, 'cera')[0]?.uuid, 'u1');
  assert.equal(lastFullSuccess(db, 'cera')?.uuid, 'u2');

  recordSourceAttempt(db, 'cera', 'catalog', 'ok', '2026-12-30T10:00:00Z', true);
  recordSourceAttempt(db, 'cera', 'catalog', 'failed', '2026-12-31T10:00:00Z', false);
  assert.deepEqual(loadSchedule(db, 'cera').get('catalog'), {
    sourceKey: 'catalog',
    lastSuccessAt: '2026-12-30T10:00:00Z',
    lastAttemptAt: '2026-12-31T10:00:00Z',
    lastStatus: 'failed',
  });
  db.close();
});

const offer = (localId: string): StoredOffer => ({
  platformId: 'cera',
  localId,
  id: `cera:${localId}`,
  data: {
    merchant: { name: 'Shop', logoUrl: null },
    title: 'T',
    benefit: null,
    summary: null,
    type: 'discount',
    categories: ['x'],
    link: { kind: 'absolute', url: 'https://voordelen.cera.coop/a' },
  },
  dataHash: 'd',
  contentHash: 'c',
  inputHash: 'i',
  aiInputHash: null,
  scrapedDomains: [{ hostname: 'shop.be', includeSubdomains: true }],
  curated: null,
  adapterState: { etag: 'x' },
  quarantined: null,
  firstSeenAt: '2026-12-30T10:00:00Z',
  lastSeenAt: '2026-12-30T10:00:00Z',
  missedRuns: 0,
  state: 'active',
  removedAt: null,
  aiDomains: [
    {
      hostname: 'shop.nl',
      includeSubdomains: false,
      relationship: 'merchant',
      evidenceUrl: 'https://shop.nl/',
      checkedAt: '2026-12-30T10:00:00Z',
    },
  ],
});

test('offers round-trip with AI domains (replaced on save)', () => {
  const db = memDb();
  ensurePlatform(db, 'cera', NOW);
  transaction(db, () => saveOffers(db, [offer('a'), offer('b')]));
  const loaded = loadOffers(db, 'cera');
  assert.deepEqual(loaded.get('a'), offer('a'));
  transaction(db, () => saveOffers(db, [{ ...offer('a'), aiDomains: [] }]));
  assert.deepEqual(loadOffers(db, 'cera').get('a')?.aiDomains, []);
  db.close();
});

test('AiStore and HttpCacheStore', () => {
  const db = memDb();
  const store = createSqliteAiStore(db, () => NOW);
  assert.equal(store.getSuggestion('h', 1), null);
  store.putSuggestion({ inputHash: 'h', promptVersion: 1, model: 'm', suggested: { a: 1 }, verified: [1] });
  assert.deepEqual(store.getSuggestion('h', 1), { model: 'm', suggested: { a: 1 }, verified: [1] });
  store.putDomainCheck('shop.be', 'shop', { ok: true });
  assert.deepEqual(store.getDomainCheck('shop.be', 'shop'), {
    result: { ok: true },
    checkedAt: NOW.toISOString(),
  });
  store.putTranslation({
    contentHash: 'c',
    language: 'en',
    model: 'm1',
    promptVersion: 1,
    text: { title: 'A' },
  });
  store.putTranslation({
    contentHash: 'c',
    language: 'en',
    model: 'm2',
    promptVersion: 2,
    text: { title: 'B' },
  });
  assert.deepEqual(store.getTranslation('c', 'en', 1), { model: 'm1', text: { title: 'A' } });
  assert.deepEqual(loadTranslations(db, 'en', ['c', 'zz']).get('c'), {
    model: 'm2',
    text: { title: 'B', contentHash: 'c' },
  });

  ensurePlatform(db, 'cera', NOW);
  const cache = createSqliteHttpCache(db);
  assert.equal(cache.get('https://x/'), null);
  cache.put({
    url: 'https://x/',
    platformId: 'cera',
    etag: '"e"',
    lastModified: null,
    status: 200,
    bytes: 3,
    sha256: 's',
    fetchedAt: NOW.toISOString(),
    rawPath: '/raw/s.gz',
    body: 'abc',
  });
  assert.deepEqual(cache.get('https://x/'), {
    etag: '"e"',
    lastModified: null,
    status: 200,
    rawPath: '/raw/s.gz',
  });
  db.close();
});

test('retention keeps 5 snapshots + last good, runs 365 days', () => {
  const db = memDb();
  ensurePlatform(db, 'cera', NOW);
  for (let i = 0; i < 8; i += 1) {
    insertSnapshot(
      db,
      {
        id: `s${i}`,
        platformId: 'cera',
        runId: null,
        generatedAt: `2026-12-0${i + 1}T00:00:00Z`,
        sha256: 'x',
        bytes: 1,
        offerCount: 0,
        healthStatus: 'empty',
        sourceCheckedAt: null,
        feedJson: '{}',
        publishedAt: null,
      },
      i === 0 ? [{ language: 'en', sha256: 'y', bytes: 1, body: '{}' }] : [],
    );
  }
  setLastGoodSnapshot(db, 'cera', 's0', NOW);
  assert.equal(pruneSnapshots(db), 2);
  const ids = db
    .prepare('SELECT id FROM snapshots ORDER BY id')
    .all()
    .map((row) => row.id);
  assert.deepEqual(ids, ['s0', 's3', 's4', 's5', 's6', 's7']);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM snapshot_overlays').get()?.n, 1);

  const old = insertRun(db, {
    platformId: 'cera',
    uuid: 'old',
    trigger: 'schedule',
    startedAt: '2025-01-01T00:00:00Z',
    adapterVersion: '1',
  });
  finishRun(db, old, {
    status: 'failed',
    reason: 'x',
    finishedAt: '2025-01-01T00:01:00Z',
    requests: 0,
    bytes: 0,
    stats: {},
  });
  const kept = insertRun(db, {
    platformId: 'cera',
    uuid: 'old2',
    trigger: 'schedule',
    startedAt: '2025-01-02T00:00:00Z',
    adapterVersion: '1',
  });
  setLastRun(db, 'cera', kept, NOW);
  assert.equal(pruneRuns(db, NOW), 1);
  assert.deepEqual(
    listRuns(db, 'cera').map((run) => run.uuid),
    ['old2'],
  );
  db.close();
});

test('recoverInterrupted clears leases and fails runs left running', () => {
  const db = memDb();
  ensurePlatform(db, 'cera', NOW);
  insertRun(db, {
    platformId: 'cera',
    uuid: 'r1',
    trigger: 'schedule',
    startedAt: NOW.toISOString(),
    adapterVersion: '1',
  });
  putLease(db, {
    key: 'cera',
    owner: 'r1',
    acquiredAt: NOW.toISOString(),
    expiresAt: '2026-12-30T10:30:00Z',
  });
  assert.deepEqual(recoverInterrupted(db, NOW), { leases: 1, runs: 1 });
  assert.deepEqual(listLeases(db), []);
  const run = getRunByUuid(db, 'r1');
  assert.equal(run?.status, 'failed');
  assert.equal(run?.reason, 'interrupted');
  assert.deepEqual(recoverInterrupted(db, NOW), { leases: 0, runs: 0 });
});
