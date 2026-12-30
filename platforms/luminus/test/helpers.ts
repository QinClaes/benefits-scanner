import { readFileSync } from 'node:fs';
import type {
  HttpRequest,
  HttpResponse,
  Logger,
  PreviousOffer,
  RunContext,
  ScrapedOffer,
  Transport,
} from '@benefits-scanner/backend/contract';
import { validateOffer } from '@benefits-scanner/schema';
import { OVERVIEW_URL, ROBOTS_URL } from '../ingest/urls.ts';

export const NOW = new Date('2026-12-30T04:15:00.000Z');
export const TODAY = '2026-12-30';
export const CHECKED = '2026-12-30T04:15:00Z';

/** Codes from the login-gated part of the fixture deals (already replaced by the redaction). */
export const FIXTURE_CODES = ['TESTACCESS-1', 'TESTGAM99', 'TESTKLANT', 'TESTRAQ', 'TESTPAZ', 'TESTFLEUR'];

export function fixture(name: string): string {
  return readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
}

export interface Reply {
  status?: number;
  headers?: Record<string, string>;
  body?: string;
  challenge?: boolean;
}

export type Route = (req: HttpRequest) => Reply | Error | undefined;

export function fakeTransport(route: Route): Transport & { calls: HttpRequest[] } {
  const calls: HttpRequest[] = [];
  const usage = { requests: 0, bytes: 0 };
  return {
    calls,
    usage,
    async request(req: HttpRequest): Promise<HttpResponse> {
      calls.push(req);
      usage.requests++;
      const reply = route(req);
      if (reply instanceof Error) throw reply;
      if (!reply)
        throw new Error(`unexpected request ${req.method ?? 'GET'} ${req.url} (${req.label ?? ''})`);
      const body = reply.body ?? '';
      usage.bytes += body.length;
      return {
        url: req.url,
        status: reply.status ?? 200,
        headers: reply.headers ?? {},
        body,
        bytes: body.length,
        sha256: '0'.repeat(64),
        notModified: false,
        challenge: reply.challenge ?? false,
        replayed: false,
      };
    },
  };
}

/** The live site: robots.txt and the overview page, each overridable. */
export function luminus(overrides: { robots?: Reply | Error; overview?: Reply | Error } = {}) {
  return fakeTransport((req) => {
    if (req.url === ROBOTS_URL) return overrides.robots ?? { body: fixture('robots.txt') };
    if (req.url === OVERVIEW_URL) return overrides.overview ?? { body: fixture('overview.html') };
    return undefined;
  });
}

export function memoryLogger(): Logger & { lines: { level: string; msg: string; data?: unknown }[] } {
  const lines: { level: string; msg: string; data?: unknown }[] = [];
  const at = (level: string) => (msg: string, data?: Record<string, unknown>) => {
    lines.push({ level, msg, data });
  };
  return { lines, debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error') };
}

export function context(
  http: Transport,
  options: { previous?: PreviousOffer[]; due?: string[]; now?: Date; log?: Logger } = {},
): RunContext {
  const previous = options.previous ?? [];
  const now = options.now ?? NOW;
  return {
    http,
    secrets: {},
    previous: {
      offers: new Map(previous.map((p) => [p.localId, p])),
      lastGoodCount: previous.length,
      lastGoodCategories: {},
    },
    log: options.log ?? memoryLogger(),
    now: () => now,
    signal: new AbortController().signal,
    dueSources: options.due ?? ['overview'],
    runUuid: 'test-run',
  };
}

export function assertValidOffers(offers: readonly ScrapedOffer[]): void {
  for (const offer of offers) {
    if (offer.quarantined) throw new Error(`quarantined ${offer.localId}: ${offer.quarantined}`);
    validateOffer(
      {
        ...offer.data,
        id: `luminus:${offer.localId}`,
        matching: [],
        firstSeenAt: CHECKED,
        contentHash: 'a'.repeat(64),
      },
      'offer',
      { platformId: 'luminus', link: { kind: 'absolute', allowedOrigins: ['https://www.luminus.be'] } },
    );
  }
}
