/** Retention (docs/database.md § Retention). */
import type { Db } from './index.ts';
import { transaction } from './index.ts';
import { str } from './rows.ts';

export const SNAPSHOTS_KEEP = 5;
export const RUNS_KEEP_DAYS = 365;

export interface PruneResult {
  snapshots: number;
  runs: number;
}

/** Keeps the newest `keep` snapshots per platform plus the current last-good one. */
export function pruneSnapshots(db: Db, keep = SNAPSHOTS_KEEP): number {
  let removed = 0;
  transaction(db, () => {
    const platforms = db.prepare('SELECT DISTINCT platform_id FROM snapshots').all();
    const pointer = db.prepare('SELECT last_good_snapshot_id FROM platforms WHERE id = ?');
    for (const row of platforms) {
      const platformId = str(row, 'platform_id');
      const lastGood = pointer.get(platformId)?.last_good_snapshot_id ?? null;
      const result = db
        .prepare(
          `DELETE FROM snapshots WHERE platform_id = ? AND id IS NOT ?
             AND id NOT IN (SELECT id FROM snapshots WHERE platform_id = ? ORDER BY generated_at DESC, id DESC LIMIT ?)`,
        )
        .run(platformId, lastGood, platformId, keep);
      removed += Number(result.changes);
    }
  });
  return removed;
}

/** Deletes finished runs older than `days`, never the run a platform's last_run_id points at. */
export function pruneRuns(db: Db, now: Date, days = RUNS_KEEP_DAYS): number {
  const cutoff = new Date(now.getTime() - days * 86_400_000).toISOString();
  const result = db
    .prepare(
      `DELETE FROM runs WHERE started_at < ? AND status <> 'running'
         AND id NOT IN (SELECT last_run_id FROM platforms WHERE last_run_id IS NOT NULL)`,
    )
    .run(cutoff);
  return Number(result.changes);
}

/** Expired leases are harmless (taken over on demand) but are tidied up here. */
export function pruneLeases(db: Db, now: Date): number {
  return Number(db.prepare('DELETE FROM leases WHERE expires_at < ?').run(now.toISOString()).changes);
}

export function pruneDb(db: Db, now: Date): PruneResult {
  pruneLeases(db, now);
  return { snapshots: pruneSnapshots(db), runs: pruneRuns(db, now) };
}
