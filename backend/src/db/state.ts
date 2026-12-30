/** Platform rows, leases, source schedule and a small key/value table. */
import type { SourceScheduleEntry } from '../contract.ts';
import type { Db } from './index.ts';
import { json, nnum, nstr, type Row, str } from './rows.ts';

// ---------------------------------------------------------------------------------------------
// platforms

export type PlatformStatus = 'active' | 'paused' | 'empty';

export interface PlatformRow {
  id: string;
  status: PlatformStatus;
  lastRunId: number | null;
  lastGoodSnapshotId: string | null;
  updatedAt: string;
}

const toPlatform = (row: Row): PlatformRow => ({
  id: str(row, 'id'),
  status: str(row, 'status') as PlatformStatus,
  lastRunId: nnum(row, 'last_run_id'),
  lastGoodSnapshotId: nstr(row, 'last_good_snapshot_id'),
  updatedAt: str(row, 'updated_at'),
});

export function ensurePlatform(db: Db, id: string, now: Date, status?: PlatformStatus): void {
  db.prepare(
    `INSERT INTO platforms (id, status, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(id) DO NOTHING`,
  ).run(id, status ?? 'active', now.toISOString());
  if (status) {
    db.prepare('UPDATE platforms SET status = ?, updated_at = ? WHERE id = ? AND status <> ?').run(
      status,
      now.toISOString(),
      id,
      status,
    );
  }
}

export function getPlatform(db: Db, id: string): PlatformRow | null {
  const row = db.prepare('SELECT * FROM platforms WHERE id = ?').get(id);
  return row ? toPlatform(row) : null;
}

export function listPlatforms(db: Db): PlatformRow[] {
  return db
    .prepare('SELECT * FROM platforms ORDER BY id')
    .all()
    .map((row) => toPlatform(row));
}

export function setLastRun(db: Db, platformId: string, runId: number, now: Date): void {
  db.prepare('UPDATE platforms SET last_run_id = ?, updated_at = ? WHERE id = ?').run(
    runId,
    now.toISOString(),
    platformId,
  );
}

export function setLastGoodSnapshot(db: Db, platformId: string, snapshotId: string, now: Date): void {
  db.prepare('UPDATE platforms SET last_good_snapshot_id = ?, updated_at = ? WHERE id = ?').run(
    snapshotId,
    now.toISOString(),
    platformId,
  );
}

// ---------------------------------------------------------------------------------------------
// leases (key = platform id, or "publish:index" for the shared index)

export interface LeaseRow {
  key: string;
  owner: string;
  acquiredAt: string;
  expiresAt: string;
}

export function getLease(db: Db, key: string): LeaseRow | null {
  const row = db.prepare('SELECT * FROM leases WHERE key = ?').get(key);
  return row
    ? {
        key: str(row, 'key'),
        owner: str(row, 'owner'),
        acquiredAt: str(row, 'acquired_at'),
        expiresAt: str(row, 'expires_at'),
      }
    : null;
}

export function listLeases(db: Db): LeaseRow[] {
  return db
    .prepare('SELECT key FROM leases')
    .all()
    .map((row) => getLease(db, str(row, 'key')))
    .filter((lease): lease is LeaseRow => lease !== null);
}

export function putLease(db: Db, lease: LeaseRow): void {
  db.prepare(
    `INSERT INTO leases (key, owner, acquired_at, expires_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET owner = excluded.owner, acquired_at = excluded.acquired_at,
       expires_at = excluded.expires_at`,
  ).run(lease.key, lease.owner, lease.acquiredAt, lease.expiresAt);
}

export function extendLease(db: Db, key: string, owner: string, expiresAt: string): boolean {
  const result = db
    .prepare('UPDATE leases SET expires_at = ? WHERE key = ? AND owner = ?')
    .run(expiresAt, key, owner);
  return Number(result.changes) > 0;
}

export function deleteLease(db: Db, key: string, owner: string): boolean {
  const result = db.prepare('DELETE FROM leases WHERE key = ? AND owner = ?').run(key, owner);
  return Number(result.changes) > 0;
}

/**
 * Container start-up only (no CLI command can be running yet): drops every lease and marks runs left in
 * `running` by a killed process (redeploy, OOM, host restart) as failed, so the next run is not blocked
 * for the lease TTL.
 */
export function recoverInterrupted(db: Db, now: Date): { leases: number; runs: number } {
  const leases = Number(db.prepare('DELETE FROM leases').run().changes);
  const runs = Number(
    db
      .prepare(
        `UPDATE runs SET status = 'failed', reason = 'interrupted', finished_at = ? WHERE status = 'running'`,
      )
      .run(now.toISOString()).changes,
  );
  return { leases, runs };
}

// ---------------------------------------------------------------------------------------------
// source_schedule

export function loadSchedule(db: Db, platformId: string): Map<string, SourceScheduleEntry> {
  const map = new Map<string, SourceScheduleEntry>();
  for (const row of db.prepare('SELECT * FROM source_schedule WHERE platform_id = ?').all(platformId)) {
    const sourceKey = str(row, 'source_key');
    map.set(sourceKey, {
      sourceKey,
      lastSuccessAt: nstr(row, 'last_success_at'),
      lastAttemptAt: nstr(row, 'last_attempt_at'),
      lastStatus: nstr(row, 'last_status'),
    });
  }
  return map;
}

export function recordSourceAttempt(
  db: Db,
  platformId: string,
  sourceKey: string,
  status: string,
  at: string,
  success: boolean,
): void {
  db.prepare(
    `INSERT INTO source_schedule (platform_id, source_key, last_success_at, last_attempt_at, last_status)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(platform_id, source_key) DO UPDATE SET
       last_success_at = COALESCE(excluded.last_success_at, source_schedule.last_success_at),
       last_attempt_at = excluded.last_attempt_at,
       last_status = excluded.last_status`,
  ).run(platformId, sourceKey, success ? at : null, at, status);
}

// ---------------------------------------------------------------------------------------------
// kv

export function getKv<T>(db: Db, key: string): T | null {
  const row = db.prepare('SELECT value FROM kv WHERE key = ?').get(key);
  return row ? json<T | null>(row, 'value', null) : null;
}

export function putKv(db: Db, key: string, value: unknown, now: Date): void {
  db.prepare(
    `INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(key, JSON.stringify(value), now.toISOString());
}
