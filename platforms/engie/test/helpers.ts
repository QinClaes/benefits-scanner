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
import { ORIGIN } from '../ingest/urls.ts';

export const CHECKED = '2026-12-30T04:00:00Z';
/** 31 Dec 2026, 05:00 Brussels: the last valid day of deals ending "2026-12-31". */
export const NOW = new Date('2026-12-31T04:00:00.000Z');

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

/** Scraped offers of one run become the previous state of the next. */
export function asPrevious(offers: readonly ScrapedOffer[], seenAt = CHECKED): PreviousOffer[] {
  return offers
    .filter((o) => !o.quarantined)
    .map((o) => ({
      localId: o.localId,
      data: structuredClone(o.data),
      scrapedDomains: o.scrapedDomains,
      adapterState: structuredClone(o.adapterState ?? {}),
      firstSeenAt: seenAt,
      lastSeenAt: seenAt,
    }));
}

export function assertValidOffers(offers: readonly ScrapedOffer[]): void {
  for (const offer of offers) {
    if (offer.quarantined) throw new Error(`quarantined ${offer.localId}: ${offer.quarantined}`);
    validateOffer(
      {
        ...offer.data,
        id: `engie:${offer.localId}`,
        matching: [],
        firstSeenAt: '2026-12-31T04:00:00Z',
        contentHash: 'a'.repeat(64),
      },
      'offer',
      { platformId: 'engie', link: { kind: 'absolute', allowedOrigins: [ORIGIN] } },
    );
  }
}

export const byId = (offers: readonly ScrapedOffer[], localId: string): ScrapedOffer => {
  const offer = offers.find((o) => o.localId === localId);
  if (!offer) throw new Error(`missing ${localId}`);
  return offer;
};

export const hosts = (offer: ScrapedOffer): string[] => offer.scrapedDomains.map((d) => d.hostname);
