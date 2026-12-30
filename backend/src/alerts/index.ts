/**
 * Failure/health alerts to the n8n alert webhook (docs/infrastructure.md § Alerts). Payloads carry only
 * run metadata: no secrets, no bodies, no URLs. `sendAlert` never throws.
 */
import type { Logger } from '../contract.ts';

export type AlertKind = 'run' | 'stale' | 'digest';

export interface AlertCounts {
  total?: number | null;
  added?: number | null;
  removed?: number | null;
  changed?: number | null;
  requests?: number | null;
  bytes?: number | null;
  [key: string]: number | null | undefined;
}

export interface AlertEvent {
  kind: AlertKind;
  platform: string;
  runUuid: string | null;
  /** Run status (failed | refused | success | skipped) or "stale" / "digest". */
  status: string;
  reason: string | null;
  counts: AlertCounts;
  durationMs: number | null;
  aiAccepted: number | null;
  aiRejected: number | null;
  /** ISO timestamp; defaults to now. */
  at?: string;
  /** Digest only: one line per platform run. */
  runs?: DigestRun[];
}

export interface AlertPayload {
  kind: AlertKind;
  platform: string;
  runUuid: string | null;
  status: string;
  reason: string | null;
  counts: AlertCounts;
  durationMs: number | null;
  aiAccepted: number | null;
  aiRejected: number | null;
  at: string;
  runs?: DigestRun[];
}

export interface SendAlertOptions {
  /** Webhook URL (ALERT_WEBHOOK_URL). Missing/empty → no-op. */
  url?: string | null | undefined;
  /** Shared token sent as X-Alert-Token (ALERT_WEBHOOK_TOKEN). */
  token?: string | null | undefined;
  fetchImpl?: typeof fetch;
  log?: Logger;
  timeoutMs?: number;
  /** Delay before the single retry (default 2 s). */
  retryDelayMs?: number;
  now?: () => Date;
}

export const ALERT_TIMEOUT_MS = 10_000;
const MAX_REASON_LENGTH = 500;

function clip(value: string | null): string | null {
  if (value === null) return null;
  return value.length > MAX_REASON_LENGTH ? `${value.slice(0, MAX_REASON_LENGTH - 1)}…` : value;
}

export function buildAlertPayload(event: AlertEvent, now: () => Date = () => new Date()): AlertPayload {
  const payload: AlertPayload = {
    kind: event.kind,
    platform: event.platform,
    runUuid: event.runUuid,
    status: event.status,
    reason: clip(event.reason),
    counts: event.counts,
    durationMs: event.durationMs,
    aiAccepted: event.aiAccepted,
    aiRejected: event.aiRejected,
    at: event.at ?? now().toISOString(),
  };
  if (event.runs) payload.runs = event.runs;
  return payload;
}

/** Returns true when the webhook accepted the alert (2xx). Never throws. */
export async function sendAlert(event: AlertEvent, options: SendAlertOptions): Promise<boolean> {
  const url = options.url?.trim();
  if (!url) return false;
  const log = options.log;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? ALERT_TIMEOUT_MS;
  const retryDelayMs = options.retryDelayMs ?? 2_000;
  let body: string;
  try {
    body = JSON.stringify(buildAlertPayload(event, options.now));
  } catch (err) {
    log?.error('alert payload failed', { error: err instanceof Error ? err.message : String(err) });
    return false;
  }
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (options.token) headers['x-alert-token'] = options.token;

  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await fetchImpl(url, {
        method: 'POST',
        headers,
        body,
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
      await res.body?.cancel().catch(() => undefined);
      if (res.ok) {
        log?.info('alert sent', { kind: event.kind, platform: event.platform, status: event.status });
        return true;
      }
      log?.warn('alert rejected', {
        kind: event.kind,
        platform: event.platform,
        httpStatus: res.status,
        attempt,
      });
    } catch (err) {
      log?.warn('alert failed', {
        kind: event.kind,
        platform: event.platform,
        attempt,
        error: err instanceof Error ? err.name : String(err),
      });
    }
    if (attempt < 2 && retryDelayMs > 0) await new Promise((r) => setTimeout(r, retryDelayMs));
  }
  log?.error('alert not delivered', { kind: event.kind, platform: event.platform });
  return false;
}

export interface DigestRun {
  platform: string;
  runUuid: string;
  status: string;
  reason?: string | null;
  startedAt: string;
  durationMs?: number | null;
  offersTotal?: number | null;
  offersAdded?: number | null;
  offersRemoved?: number | null;
  offersChanged?: number | null;
  aiAccepted?: number | null;
  aiRejected?: number | null;
}

/** Weekly digest: aggregate counts over all given runs plus the runs themselves (newest first). */
export function buildDigest(runs: readonly DigestRun[], now: () => Date = () => new Date()): AlertEvent {
  const byStatus: Record<string, number> = {};
  let added = 0;
  let removed = 0;
  let changed = 0;
  let aiAccepted = 0;
  let aiRejected = 0;
  let durationMs = 0;
  for (const run of runs) {
    byStatus[run.status] = (byStatus[run.status] ?? 0) + 1;
    added += run.offersAdded ?? 0;
    removed += run.offersRemoved ?? 0;
    changed += run.offersChanged ?? 0;
    aiAccepted += run.aiAccepted ?? 0;
    aiRejected += run.aiRejected ?? 0;
    durationMs += run.durationMs ?? 0;
  }
  const problems = (byStatus.failed ?? 0) + (byStatus.refused ?? 0);
  const platforms = [...new Set(runs.map((r) => r.platform))].sort();
  const sorted = [...runs].sort((a, b) =>
    a.startedAt < b.startedAt ? 1 : a.startedAt > b.startedAt ? -1 : 0,
  );
  const counts: AlertCounts = { runs: runs.length, added, removed, changed };
  for (const [status, n] of Object.entries(byStatus)) counts[`status:${status}`] = n;
  return {
    kind: 'digest',
    platform: platforms.length === 1 ? (platforms[0] as string) : 'all',
    runUuid: null,
    status: problems > 0 ? 'attention' : 'ok',
    reason: problems > 0 ? `${problems} run(s) failed or refused` : null,
    counts,
    durationMs,
    aiAccepted,
    aiRejected,
    at: now().toISOString(),
    runs: sorted.map((r) => ({ ...r, reason: clip(r.reason ?? null) })),
  };
}
