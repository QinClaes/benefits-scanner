import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { type AlertEvent, buildAlertPayload, buildDigest, sendAlert } from '../src/alerts/index.ts';
import { fakeFetch, memoryLogger, text } from './http-helpers.ts';

const event: AlertEvent = {
  kind: 'run',
  platform: 'cera',
  runUuid: 'run-1',
  status: 'failed',
  reason: 'session_lost',
  counts: { total: 10, added: 1, removed: 0, changed: 2 },
  durationMs: 1234,
  aiAccepted: 3,
  aiRejected: 1,
};
const now = () => new Date('2026-06-01T10:00:00Z');

describe('alerts', () => {
  it('skips silently when no url is configured', async () => {
    const fake = fakeFetch(() => text('ok'));
    const log = memoryLogger();
    assert.equal(await sendAlert(event, { url: undefined, fetchImpl: fake.impl, log }), false);
    assert.equal(await sendAlert(event, { url: '  ', token: 't', fetchImpl: fake.impl, log }), false);
    assert.equal(fake.calls.length, 0);
    assert.equal(log.lines.length, 0);
  });

  it('POSTs the JSON payload with the token header', async () => {
    const fake = fakeFetch(() => text('ok'));
    const ok = await sendAlert(event, {
      url: 'https://n8n.example.test/webhook/x',
      token: 'tok',
      fetchImpl: fake.impl,
      now,
    });
    assert.equal(ok, true);
    const call = fake.calls[0];
    assert.equal(call?.method, 'POST');
    assert.equal(call?.headers.get('x-alert-token'), 'tok');
    assert.equal(call?.headers.get('content-type'), 'application/json');
    assert.ok(call?.signal);
    assert.deepEqual(JSON.parse(call?.body ?? ''), {
      kind: 'run',
      platform: 'cera',
      runUuid: 'run-1',
      status: 'failed',
      reason: 'session_lost',
      counts: { total: 10, added: 1, removed: 0, changed: 2 },
      durationMs: 1234,
      aiAccepted: 3,
      aiRejected: 1,
      at: '2026-06-01T10:00:00.000Z',
    });
  });

  it('retries once and never throws', async () => {
    const log = memoryLogger();
    const fake = fakeFetch([() => text('', { status: 500 }), () => text('ok')]);
    assert.equal(
      await sendAlert(event, { url: 'https://h.test/', fetchImpl: fake.impl, log, retryDelayMs: 0 }),
      true,
    );
    assert.equal(fake.calls.length, 2);

    const failing = fakeFetch(() => {
      throw new TypeError('ECONNREFUSED');
    });
    assert.equal(
      await sendAlert(event, {
        url: 'https://h.test/',
        token: 'secret-token',
        fetchImpl: failing.impl,
        log,
        retryDelayMs: 0,
      }),
      false,
    );
    assert.equal(failing.calls.length, 2);
    assert.ok(log.lines.some((l) => l.level === 'error'));
    assert.ok(!JSON.stringify(log.lines).includes('secret-token'));
  });

  it('times out after timeoutMs', async () => {
    const fake = fakeFetch(
      (call) =>
        new Promise<Response>((_, reject) => {
          call.signal?.addEventListener('abort', () => reject(call.signal?.reason), { once: true });
        }),
    );
    const started = Date.now();
    const ok = await sendAlert(event, {
      url: 'https://h.test/',
      fetchImpl: fake.impl,
      timeoutMs: 20,
      retryDelayMs: 0,
    });
    assert.equal(ok, false);
    assert.equal(fake.calls.length, 2);
    assert.ok(Date.now() - started < 2000);
  });

  it('clips long reasons', () => {
    const payload = buildAlertPayload({ ...event, reason: 'x'.repeat(2000) }, now);
    assert.equal(payload.reason?.length, 500);
  });

  it('builds a weekly digest', () => {
    const digest = buildDigest(
      [
        {
          platform: 'cera',
          runUuid: 'a',
          status: 'success',
          startedAt: '2026-05-30T04:30:00Z',
          offersAdded: 2,
          aiAccepted: 1,
          durationMs: 100,
        },
        {
          platform: 'benefitsatwork',
          runUuid: 'b',
          status: 'refused',
          reason: 'count_drop',
          startedAt: '2026-05-31T04:00:00Z',
          durationMs: 50,
        },
        {
          platform: 'cera',
          runUuid: 'c',
          status: 'success',
          startedAt: '2026-05-31T04:30:00Z',
          offersRemoved: 1,
          aiRejected: 2,
        },
      ],
      now,
    );
    assert.equal(digest.kind, 'digest');
    assert.equal(digest.platform, 'all');
    assert.equal(digest.status, 'attention');
    assert.equal(digest.counts.runs, 3);
    assert.equal(digest.counts['status:success'], 2);
    assert.equal(digest.counts['status:refused'], 1);
    assert.equal(digest.counts.added, 2);
    assert.equal(digest.counts.removed, 1);
    assert.equal(digest.aiAccepted, 1);
    assert.equal(digest.aiRejected, 2);
    assert.equal(digest.durationMs, 150);
    assert.deepEqual(
      digest.runs?.map((r) => r.runUuid),
      ['c', 'b', 'a'],
    );
    assert.equal(buildDigest([], now).status, 'ok');
    const payload = buildAlertPayload(digest, now);
    assert.equal(payload.runs?.length, 3);
  });
});
