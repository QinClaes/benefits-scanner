import type { Budgets, Logger } from '../src/contract.ts';

export interface LogLine {
  level: string;
  msg: string;
  data?: Record<string, unknown>;
}

export function memoryLogger(): Logger & { lines: LogLine[] } {
  const lines: LogLine[] = [];
  const at =
    (level: string) =>
    (msg: string, data?: Record<string, unknown>): void => {
      lines.push(data ? { level, msg, data } : { level, msg });
    };
  return { lines, debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error') };
}

export function budgets(overrides: Partial<Budgets> = {}): Budgets {
  return {
    maxRequests: 100,
    maxBytes: 10 * 1024 * 1024,
    maxDurationMs: 3_600_000,
    perOrigin: { concurrency: 1, minIntervalMs: 0 },
    ...overrides,
  };
}

/** Fake clock whose sleep advances time instantly and records requested waits. */
export function fakeClock(start = Date.parse('2026-06-01T10:00:00Z')) {
  let t = start;
  const sleeps: number[] = [];
  return {
    sleeps,
    now: () => t,
    advance(ms: number) {
      t += ms;
    },
    sleep: async (ms: number) => {
      sleeps.push(ms);
      t += ms;
    },
  };
}

export interface FakeCall {
  url: string;
  method: string;
  headers: Headers;
  body: string | null;
  redirect: string | undefined;
  signal: AbortSignal | undefined;
  at: number;
}

type Responder = (call: FakeCall, index: number) => Response | Promise<Response>;

/** Fake fetch answering from a list of responders (last one repeats) and recording calls. */
export function fakeFetch(responders: Responder | Responder[], clock?: { now: () => number }) {
  const list = Array.isArray(responders) ? responders : [responders];
  const calls: FakeCall[] = [];
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const call: FakeCall = {
      url: String(input),
      method: init?.method ?? 'GET',
      headers: new Headers(init?.headers),
      body: typeof init?.body === 'string' ? init.body : null,
      redirect: init?.redirect,
      signal: init?.signal ?? undefined,
      at: clock ? clock.now() : Date.now(),
    };
    calls.push(call);
    const index = calls.length - 1;
    const responder = list[Math.min(index, list.length - 1)] as Responder;
    return responder(call, index);
  }) as typeof fetch;
  return { impl, calls };
}

export function text(body: string, init: ResponseInit = {}): Response {
  return new Response(body, { status: 200, ...init });
}
