/** Per-platform run lease (docs/scraping.md § Runner pipeline step 1). */
import type { Db } from '../db/index.ts';
import { transaction } from '../db/index.ts';
import { deleteLease, extendLease, getLease, putLease } from '../db/state.ts';

export const LEASE_TTL_MS = 30 * 60 * 1000;

export interface LeaseResult {
  acquired: boolean;
  /** Current holder when not acquired. */
  holder?: string;
  /** True when an expired lease of another owner was taken over. */
  tookOver?: boolean;
}

/** Acquires `key` for `owner` unless another owner holds an unexpired lease. */
export function acquireLease(
  db: Db,
  key: string,
  owner: string,
  now: Date,
  ttlMs = LEASE_TTL_MS,
): LeaseResult {
  return transaction(db, () => {
    const current = getLease(db, key);
    const expired = current ? Date.parse(current.expiresAt) <= now.getTime() : true;
    if (current && current.owner !== owner && !expired) return { acquired: false, holder: current.owner };
    putLease(db, {
      key,
      owner,
      acquiredAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + ttlMs).toISOString(),
    });
    return { acquired: true, tookOver: !!current && current.owner !== owner };
  });
}

export function renewLease(db: Db, key: string, owner: string, now: Date, ttlMs = LEASE_TTL_MS): boolean {
  return extendLease(db, key, owner, new Date(now.getTime() + ttlMs).toISOString());
}

export function releaseLease(db: Db, key: string, owner: string): boolean {
  return deleteLease(db, key, owner);
}

/**
 * Keeps a lease alive while `fn` runs (renewal every ttl/3). The lease is always released afterwards.
 */
export async function withLease<T>(
  db: Db,
  key: string,
  owner: string,
  now: () => Date,
  fn: () => Promise<T>,
  ttlMs = LEASE_TTL_MS,
): Promise<{ acquired: true; value: T } | { acquired: false; holder: string | undefined }> {
  const lease = acquireLease(db, key, owner, now(), ttlMs);
  if (!lease.acquired) return { acquired: false, holder: lease.holder };
  const timer = setInterval(
    () => renewLease(db, key, owner, now(), ttlMs),
    Math.max(1000, Math.floor(ttlMs / 3)),
  );
  timer.unref();
  try {
    return { acquired: true, value: await fn() };
  } finally {
    clearInterval(timer);
    releaseLease(db, key, owner);
  }
}
