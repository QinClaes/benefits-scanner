/** Run records. */
import type { Db } from './index.ts';
import { json, nnum, nstr, num, type Row, str } from './rows.ts';

export type RunTrigger = 'schedule' | 'manual' | 'replay';
export type RunStatus = 'running' | 'success' | 'skipped' | 'failed' | 'refused';

export interface RunRow {
  id: number;
  platformId: string;
  uuid: string;
  trigger: RunTrigger;
  startedAt: string;
  finishedAt: string | null;
  status: RunStatus;
  reason: string | null;
  requests: number;
  bytes: number;
  offersTotal: number | null;
  offersAdded: number | null;
  offersRemoved: number | null;
  offersChanged: number | null;
  adapterVersion: string;
  snapshotId: string | null;
  stats: Record<string, unknown>;
}

const toRun = (row: Row): RunRow => ({
  id: num(row, 'id'),
  platformId: str(row, 'platform_id'),
  uuid: str(row, 'uuid'),
  trigger: str(row, 'trigger') as RunTrigger,
  startedAt: str(row, 'started_at'),
  finishedAt: nstr(row, 'finished_at'),
  status: str(row, 'status') as RunStatus,
  reason: nstr(row, 'reason'),
  requests: num(row, 'requests'),
  bytes: num(row, 'bytes'),
  offersTotal: nnum(row, 'offers_total'),
  offersAdded: nnum(row, 'offers_added'),
  offersRemoved: nnum(row, 'offers_removed'),
  offersChanged: nnum(row, 'offers_changed'),
  adapterVersion: str(row, 'adapter_version'),
  snapshotId: nstr(row, 'snapshot_id'),
  stats: json<Record<string, unknown>>(row, 'stats_json', {}),
});

export function insertRun(
  db: Db,
  run: { platformId: string; uuid: string; trigger: RunTrigger; startedAt: string; adapterVersion: string },
): number {
  const result = db
    .prepare(
      `INSERT INTO runs (platform_id, uuid, trigger, started_at, status, adapter_version)
       VALUES (?, ?, ?, ?, 'running', ?)`,
    )
    .run(run.platformId, run.uuid, run.trigger, run.startedAt, run.adapterVersion);
  return Number(result.lastInsertRowid);
}

export interface RunFinish {
  status: Exclude<RunStatus, 'running'>;
  reason: string | null;
  finishedAt: string;
  requests: number;
  bytes: number;
  offersTotal?: number | null;
  offersAdded?: number | null;
  offersRemoved?: number | null;
  offersChanged?: number | null;
  snapshotId?: string | null;
  stats: Record<string, unknown>;
}

export function finishRun(db: Db, id: number, finish: RunFinish): void {
  db.prepare(
    `UPDATE runs SET status = ?, reason = ?, finished_at = ?, requests = ?, bytes = ?, offers_total = ?,
       offers_added = ?, offers_removed = ?, offers_changed = ?, snapshot_id = ?, stats_json = ?
     WHERE id = ?`,
  ).run(
    finish.status,
    finish.reason,
    finish.finishedAt,
    finish.requests,
    finish.bytes,
    finish.offersTotal ?? null,
    finish.offersAdded ?? null,
    finish.offersRemoved ?? null,
    finish.offersChanged ?? null,
    finish.snapshotId ?? null,
    JSON.stringify(finish.stats),
    id,
  );
}

export function getRunByUuid(db: Db, uuid: string): RunRow | null {
  const row = db.prepare('SELECT * FROM runs WHERE uuid = ?').get(uuid);
  return row ? toRun(row) : null;
}

export function listRuns(db: Db, platformId: string, limit = 10): RunRow[] {
  return db
    .prepare('SELECT * FROM runs WHERE platform_id = ? ORDER BY started_at DESC, id DESC LIMIT ?')
    .all(platformId, limit)
    .map((row) => toRun(row));
}

export function lastRunWithStatus(db: Db, platformId: string, status: RunStatus): RunRow | null {
  const row = db
    .prepare(
      'SELECT * FROM runs WHERE platform_id = ? AND status = ? ORDER BY started_at DESC, id DESC LIMIT 1',
    )
    .get(platformId, status);
  return row ? toRun(row) : null;
}

/** Most recent successful run whose stats say it was a full (non-partial) inventory. */
export function lastFullSuccess(db: Db, platformId: string, scan = 50): RunRow | null {
  for (const run of db
    .prepare(
      `SELECT * FROM runs WHERE platform_id = ? AND status = 'success'
       ORDER BY started_at DESC, id DESC LIMIT ?`,
    )
    .all(platformId, scan)
    .map((row) => toRun(row))) {
    if (run.stats.partial !== true) return run;
  }
  return null;
}
