import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import { TransportError } from '../src/contract.ts';
import {
  backoffMs,
  createTransport,
  DEFAULT_USER_AGENT,
  isChallenge,
  parseRetryAfter,
  RETRY_AFTER_CAP_MS,
  type TransportOptions,
} from '../src/http/transport.ts';
import { budgets, fakeClock, fakeFetch, memoryLogger, text } from './http-helpers.ts';

const ORIGIN = 'https://example.test';

function setup(responders: Parameters<typeof fakeFetch>[0], extra: Partial<TransportOptions> = {}) {
  const clock = fakeClock();
  const fake = fakeFetch(responders, clock);
  const log = memoryLogger();
  const transport = createTransport({
    platformId: 'demo',
    runUuid: 'run-1',
    origins: [ORIGIN],
    budgets: budgets(),
    log,
    fetchImpl: fake.impl,
    sleep: clock.sleep,
    now: clock.now,
    random: () => 0.5,
    ...extra,
  });
  return { transport, clock, fake, log };
}

async function rejectsKind(promise: Promise<unknown>, kind: string): Promise<TransportError> {
  try {
    await promise;
  } catch (err) {
    assert.ok(err instanceof TransportError, `expected TransportError, got ${String(err)}`);
    assert.equal(err.kind, kind);
    return err;
  }
  assert.fail(`expected TransportError(${kind})`);
}

describe('transport: origins and basics', () => {
  it('blocks other origins, schemes, ports and credentials without fetching', async () => {
    const { transport, fake } = setup(() => text('ok'));
    await rejectsKind(transport.request({ url: 'https://evil.test/' }), 'origin');
    await rejectsKind(transport.request({ url: 'http://example.test/' }), 'origin');
    await rejectsKind(transport.request({ url: 'https://example.test:8443/' }), 'origin');
    await rejectsKind(transport.request({ url: 'https://sub.example.test/' }), 'origin');
    await rejectsKind(transport.request({ url: 'https://user:pw@example.test/' }), 'origin');
    await rejectsKind(transport.request({ url: 'not a url' }), 'origin');
    assert.equal(fake.calls.length, 0);
  });

  it('rejects non-https or non-exact origins at construction', () => {
    assert.throws(() => setup(() => text(''), { origins: ['http://example.test'] }));
    assert.throws(() => setup(() => text(''), { origins: ['https://example.test/path'] }));
    assert.doesNotThrow(() =>
      setup(() => text(''), { origins: ['http://127.0.0.1:9'], allowInsecureForTests: true }),
    );
  });

  it('returns body, sha256, lower-cased headers, joined set-cookie and sends the default UA', async () => {
    const headers = new Headers({ 'Content-Type': 'text/html; charset=utf-8', ETag: '"x"' });
    headers.append('Set-Cookie', 'a=1; Path=/');
    headers.append('Set-Cookie', 'b=2; Path=/');
    const { transport, fake, log } = setup(() => new Response('héllo', { status: 200, headers }));
    const res = await transport.request({ url: `${ORIGIN}/page?token=secret`, label: 'overview' });
    assert.equal(res.status, 200);
    assert.equal(res.body, 'héllo');
    assert.equal(res.bytes, Buffer.byteLength('héllo'));
    assert.equal(res.sha256, createHash('sha256').update('héllo').digest('hex'));
    assert.equal(res.headers['content-type'], 'text/html; charset=utf-8');
    assert.equal(res.headers.etag, '"x"');
    assert.equal(res.headers['set-cookie'], 'a=1; Path=/\nb=2; Path=/');
    assert.deepEqual([res.notModified, res.challenge, res.replayed], [false, false, false]);
    assert.equal(fake.calls[0]?.headers.get('user-agent'), DEFAULT_USER_AGENT);
    assert.match(
      DEFAULT_USER_AGENT,
      /^BenefitsScanner\/\d+\.\d+\.\d+ \(\+https:\/\/github\.com\/QinClaes\/benefits-scanner\)$/,
    );
    assert.deepEqual(transport.usage, { requests: 1, bytes: res.bytes });
    const logged = JSON.stringify(log.lines);
    assert.ok(!logged.includes('secret'), 'query string must not be logged');
    assert.ok(!logged.includes('a=1'), 'cookies must not be logged');
    assert.ok(!logged.includes('héllo'), 'bodies must not be logged');
    assert.ok(logged.includes('https://example.test/page?…'));
  });

  it('a request user-agent header overrides the default; POST body is sent', async () => {
    const { transport, fake } = setup(() => text('ok'), { userAgent: 'Custom/1' });
    await transport.request({ url: `${ORIGIN}/a` });
    await transport.request({
      url: `${ORIGIN}/b`,
      method: 'POST',
      body: 'x=1',
      headers: { 'User-Agent': 'Mozilla/5.0', Authorization: 'Bearer t' },
    });
    assert.equal(fake.calls[0]?.headers.get('user-agent'), 'Custom/1');
    assert.equal(fake.calls[1]?.headers.get('user-agent'), 'Mozilla/5.0');
    assert.equal(fake.calls[1]?.body, 'x=1');
    assert.equal(fake.calls[1]?.method, 'POST');
  });

  it('does not follow redirects and returns the 3xx with location', async () => {
    const { transport, fake } = setup(
      () => new Response(null, { status: 302, headers: { Location: '/login' } }),
    );
    const res = await transport.request({ url: `${ORIGIN}/secure` });
    assert.equal(res.status, 302);
    assert.equal(res.headers.location, '/login');
    assert.equal(fake.calls.length, 1);
    assert.equal(fake.calls[0]?.redirect, 'manual');
  });

  it('decodes declared charsets', async () => {
    const latin1 = new Uint8Array([0x63, 0x61, 0x66, 0xe9]);
    const { transport } = setup(
      () => new Response(latin1, { headers: { 'content-type': 'text/plain; charset=ISO-8859-1' } }),
    );
    assert.equal((await transport.request({ url: `${ORIGIN}/` })).body, 'café');
  });
});

describe('transport: retries', () => {
  it('retries 5xx with exponential backoff + full jitter, then succeeds', async () => {
    const { transport, fake, clock } = setup(
      [() => text('', { status: 503 }), () => text('', { status: 500 }), () => text('fine')],
      { random: () => 0.999 },
    );
    const res = await transport.request({ url: `${ORIGIN}/x` });
    assert.equal(res.status, 200);
    assert.equal(fake.calls.length, 3);
    assert.deepEqual(clock.sleeps, [999, 1998]);
  });

  it('gives up after 3 retries and returns the last response', async () => {
    const { transport, fake } = setup(() => text('busy', { status: 502 }));
    const res = await transport.request({ url: `${ORIGIN}/x` });
    assert.equal(res.status, 502);
    assert.equal(fake.calls.length, 4);
  });

  it('honours Retry-After seconds and HTTP dates, capped at 120 s', async () => {
    const { transport, clock } = setup([
      () => text('', { status: 429, headers: { 'retry-after': '7' } }),
      (_c) =>
        text('', { status: 429, headers: { 'retry-after': new Date(clock.now() + 30_000).toUTCString() } }),
      () => text('', { status: 503, headers: { 'retry-after': '3600' } }),
      () => text('ok'),
    ]);
    const res = await transport.request({ url: `${ORIGIN}/x` });
    assert.equal(res.status, 200);
    assert.equal(clock.sleeps[0], 7000);
    assert.ok(Math.abs((clock.sleeps[1] ?? 0) - 30_000) <= 1000, `date-based wait ${clock.sleeps[1]}`);
    assert.equal(clock.sleeps[2], RETRY_AFTER_CAP_MS);
  });

  it('retries 408 and network errors', async () => {
    const { transport, fake } = setup([
      () => text('', { status: 408 }),
      () => {
        throw new TypeError('fetch failed');
      },
      () => text('ok'),
    ]);
    assert.equal((await transport.request({ url: `${ORIGIN}/x` })).status, 200);
    assert.equal(fake.calls.length, 3);
  });

  it('throws network after exhausting retries on network errors', async () => {
    const { transport, fake } = setup(() => {
      throw new TypeError('ECONNRESET');
    });
    await rejectsKind(transport.request({ url: `${ORIGIN}/x` }), 'network');
    assert.equal(fake.calls.length, 4);
  });

  it('does not retry 404 or other 4xx', async () => {
    const { transport, fake } = setup(() => text('nope', { status: 404 }));
    assert.equal((await transport.request({ url: `${ORIGIN}/x` })).status, 404);
    const { transport: t2, fake: f2 } = setup(() => text('nope', { status: 401 }));
    assert.equal((await t2.request({ url: `${ORIGIN}/x` })).status, 401);
    assert.equal(fake.calls.length + f2.calls.length, 2);
  });

  it('does not retry when retry: false', async () => {
    const { transport, fake } = setup(() => text('', { status: 503 }));
    assert.equal(
      (await transport.request({ url: `${ORIGIN}/login`, method: 'POST', retry: false })).status,
      503,
    );
    assert.equal(fake.calls.length, 1);
    const { transport: t2, fake: f2 } = setup(() => {
      throw new TypeError('fetch failed');
    });
    await rejectsKind(t2.request({ url: `${ORIGIN}/login`, retry: false }), 'network');
    assert.equal(f2.calls.length, 1);
  });

  it('backoff helpers', () => {
    assert.equal(
      backoffMs(0, () => 0),
      0,
    );
    assert.equal(
      backoffMs(3, () => 0.5),
      4000,
    );
    assert.equal(
      backoffMs(20, () => 0.5),
      15_000,
    );
    assert.equal(parseRetryAfter(undefined, 0), null);
    assert.equal(parseRetryAfter('soon', 0), null);
    assert.equal(parseRetryAfter('5', 0), 5000);
    assert.equal(parseRetryAfter('Thu, 01 Jan 1970 00:00:10 GMT', 0), 10_000);
    assert.equal(parseRetryAfter('Thu, 01 Jan 1970 00:00:10 GMT', 20_000), 0);
  });
});

describe('transport: challenges', () => {
  it('flags cf-mitigated and never retries', async () => {
    const { transport, fake } = setup(() =>
      text('', { status: 403, headers: { 'cf-mitigated': 'challenge' } }),
    );
    const res = await transport.request({ url: `${ORIGIN}/x` });
    assert.equal(res.challenge, true);
    assert.equal(fake.calls.length, 1);
  });

  it('flags 503 "Just a moment" pages without retrying', async () => {
    const { transport, fake } = setup(() => text('<title>Just a moment...</title>', { status: 503 }));
    const res = await transport.request({ url: `${ORIGIN}/x` });
    assert.equal(res.status, 503);
    assert.equal(res.challenge, true);
    assert.equal(fake.calls.length, 1);
  });

  it('detection rules', () => {
    assert.equal(isChallenge(403, {}, 'Attention Required! | Cloudflare'), true);
    assert.equal(
      isChallenge(403, {}, '<script src="/cdn-cgi/challenge-platform/h/b/cf-chl"></script>'),
      true,
    );
    assert.equal(isChallenge(200, {}, 'Just a moment'), false);
    assert.equal(isChallenge(403, {}, 'Forbidden'), false);
    assert.equal(isChallenge(200, { 'cf-mitigated': 'challenge' }, ''), true);
  });
});

describe('transport: limits', () => {
  it('enforces the per-response size cap while streaming', async () => {
    let pulled = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++;
        controller.enqueue(new Uint8Array(1024));
        if (pulled > 100) controller.close();
      },
    });
    const { transport } = setup(() => new Response(stream));
    await rejectsKind(transport.request({ url: `${ORIGIN}/big`, maxBytes: 4096 }), 'size');
    assert.ok(pulled < 20, `stream should be cancelled early, pulled ${pulled}`);
  });

  it('rejects early on a too-large content-length', async () => {
    const { transport } = setup(
      () => new Response('x'.repeat(100), { headers: { 'content-length': '100' } }),
    );
    await rejectsKind(transport.request({ url: `${ORIGIN}/big`, maxBytes: 10 }), 'size');
  });

  it('applies the default 4 MiB cap', async () => {
    const { transport } = setup(() => new Response(new Uint8Array(4 * 1024 * 1024 + 1)));
    await rejectsKind(transport.request({ url: `${ORIGIN}/big` }), 'size');
  });

  it('enforces the request budget', async () => {
    const { transport, fake } = setup(() => text('ok'), { budgets: budgets({ maxRequests: 2 }) });
    await transport.request({ url: `${ORIGIN}/1` });
    await transport.request({ url: `${ORIGIN}/2` });
    await rejectsKind(transport.request({ url: `${ORIGIN}/3` }), 'budget');
    assert.equal(fake.calls.length, 2);
  });

  it('retries count towards the request budget', async () => {
    const { transport, fake } = setup(() => text('', { status: 503 }), {
      budgets: budgets({ maxRequests: 2 }),
    });
    const res = await transport.request({ url: `${ORIGIN}/1` });
    assert.equal(res.status, 503);
    assert.equal(fake.calls.length, 2);
    await rejectsKind(transport.request({ url: `${ORIGIN}/2` }), 'budget');
  });

  it('enforces the byte budget', async () => {
    const { transport } = setup(() => text('x'.repeat(600)), { budgets: budgets({ maxBytes: 1000 }) });
    await transport.request({ url: `${ORIGIN}/1` });
    await rejectsKind(transport.request({ url: `${ORIGIN}/2` }), 'budget');
  });

  it('enforces the duration budget', async () => {
    const { transport, clock } = setup(() => text('ok'), { budgets: budgets({ maxDurationMs: 1000 }) });
    await transport.request({ url: `${ORIGIN}/1` });
    clock.advance(1001);
    await rejectsKind(transport.request({ url: `${ORIGIN}/2` }), 'budget');
  });

  it('does not sleep past the duration budget for retries', async () => {
    const { transport, fake } = setup(() => text('', { status: 429, headers: { 'retry-after': '60' } }), {
      budgets: budgets({ maxDurationMs: 10_000 }),
    });
    const res = await transport.request({ url: `${ORIGIN}/1` });
    assert.equal(res.status, 429);
    assert.equal(fake.calls.length, 1);
  });

  it('times out hanging requests (retried, then timeout error)', async () => {
    const hang = (call: { signal: AbortSignal | undefined }) =>
      new Promise<Response>((_, reject) => {
        call.signal?.addEventListener('abort', () => reject(call.signal?.reason), { once: true });
      });
    const { transport, fake } = setup(hang);
    await rejectsKind(transport.request({ url: `${ORIGIN}/slow`, timeoutMs: 15 }), 'timeout');
    assert.equal(fake.calls.length, 4);
    const { transport: t2, fake: f2 } = setup(hang);
    await rejectsKind(t2.request({ url: `${ORIGIN}/slow`, timeoutMs: 15, retry: false }), 'timeout');
    assert.equal(f2.calls.length, 1);
  });

  it('times out while streaming a slow body', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(10));
      },
    });
    const { transport } = setup(() => new Response(stream));
    await rejectsKind(transport.request({ url: `${ORIGIN}/slow`, timeoutMs: 15, retry: false }), 'timeout');
  });

  it('aborts when the run signal fires', async () => {
    const controller = new AbortController();
    const { transport } = setup(
      (call) =>
        new Promise<Response>((_, reject) => {
          call.signal?.addEventListener('abort', () => reject(call.signal?.reason), { once: true });
          setTimeout(() => controller.abort(), 5);
        }),
      { signal: controller.signal },
    );
    await rejectsKind(transport.request({ url: `${ORIGIN}/x` }), 'aborted');
    await rejectsKind(transport.request({ url: `${ORIGIN}/y` }), 'aborted');
  });
});

describe('transport: concurrency and spacing', () => {
  it('spaces requests per origin by minIntervalMs', async () => {
    const clock = fakeClock();
    const fake = fakeFetch(() => text('ok'), clock);
    const transport = createTransport({
      platformId: 'demo',
      runUuid: 'r',
      origins: [ORIGIN, 'https://other.test'],
      budgets: budgets({ perOrigin: { concurrency: 1, minIntervalMs: 1000 } }),
      log: memoryLogger(),
      fetchImpl: fake.impl,
      sleep: clock.sleep,
      now: clock.now,
    });
    await Promise.all([
      transport.request({ url: `${ORIGIN}/1` }),
      transport.request({ url: `${ORIGIN}/2` }),
      transport.request({ url: `${ORIGIN}/3` }),
      transport.request({ url: 'https://other.test/1' }),
    ]);
    const mine = fake.calls
      .filter((c) => c.url.startsWith(ORIGIN))
      .map((c) => c.at - (fake.calls[0]?.at ?? 0));
    assert.deepEqual(mine, [0, 1000, 2000]);
    const other = fake.calls.find((c) => c.url.startsWith('https://other.test'));
    assert.equal(other?.at, fake.calls[0]?.at, 'other origin is not delayed by this one');
  });

  it('limits concurrency per origin and keeps FIFO order', async () => {
    let active = 0;
    let peak = 0;
    const order: string[] = [];
    const fake = fakeFetch(async (call) => {
      active++;
      peak = Math.max(peak, active);
      order.push(new URL(call.url).pathname);
      await new Promise((r) => setTimeout(r, 5));
      active--;
      return text('ok');
    });
    const transport = createTransport({
      platformId: 'demo',
      runUuid: 'r',
      origins: [ORIGIN],
      budgets: budgets({ perOrigin: { concurrency: 2, minIntervalMs: 0 } }),
      log: memoryLogger(),
      fetchImpl: fake.impl,
    });
    await Promise.all(Array.from({ length: 6 }, (_, i) => transport.request({ url: `${ORIGIN}/${i}` })));
    assert.equal(peak, 2);
    assert.deepEqual(order, ['/0', '/1', '/2', '/3', '/4', '/5']);
  });

  it('frees the slot after errors', async () => {
    const { transport } = setup([
      () => {
        throw new TypeError('down');
      },
      () => text('ok'),
    ]);
    await rejectsKind(transport.request({ url: `${ORIGIN}/a`, retry: false }), 'network');
    assert.equal((await transport.request({ url: `${ORIGIN}/b` })).status, 200);
  });
});
