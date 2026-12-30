/**
 * Contract between the runner (backend/src/runner) and platform adapters (platforms/<id>/ingest).
 * Adapters are pure with respect to I/O: the only network access is `ctx.http`, they never touch the
 * DB or filesystem, and they return normalised offers. See docs/scraping.md.
 */
import type {
  Availability,
  OfferLink,
  OfferSource,
  OfferType,
  OrderingWindow,
  Practical,
  Redemption,
  Relationship,
} from '@benefits-scanner/schema';

// ---------------------------------------------------------------------------------------------
// HTTP transport

export interface HttpRequest {
  url: string;
  method?: 'GET' | 'POST' | 'HEAD';
  headers?: Record<string, string>;
  body?: string;
  /** Send If-None-Match / If-Modified-Since from http_cache; a 304 returns the cached body. */
  conditional?: boolean;
  /** Per-response byte cap (default 4 MiB). Exceeding it throws TransportError('size'). */
  maxBytes?: number;
  timeoutMs?: number;
  /** Archive the body to the raw store (default true). Set false for responses carrying personal data. */
  archive?: boolean;
  /** Retry on network errors / 408 / 429 / 5xx (default true). Login POSTs should pass false. */
  retry?: boolean;
  /** Free-form label for logs/stats, e.g. "overview", "detail". */
  label?: string;
}

export interface HttpResponse {
  url: string;
  status: number;
  /** Lower-cased header names. `set-cookie` values are joined with "\n". */
  headers: Record<string, string>;
  body: string;
  bytes: number;
  sha256: string;
  /** True when served from the cache after a 304. */
  notModified: boolean;
  /** True when the response looks like a bot challenge (cf-mitigated, "Just a moment…"). Never retried. */
  challenge: boolean;
  /** True when served from a replay archive instead of the network. */
  replayed: boolean;
}

export type TransportErrorKind =
  'origin' | 'budget' | 'timeout' | 'network' | 'size' | 'aborted' | 'replay-miss';

export class TransportError extends Error {
  readonly kind: TransportErrorKind;
  readonly url: string;
  constructor(kind: TransportErrorKind, url: string, message: string) {
    super(`${kind}: ${message}`);
    this.name = 'TransportError';
    this.kind = kind;
    this.url = url;
  }
}

export interface Transport {
  request(req: HttpRequest): Promise<HttpResponse>;
  /** Requests/bytes used so far in this run. */
  readonly usage: { requests: number; bytes: number };
}

// ---------------------------------------------------------------------------------------------
// Adapter-facing state

export interface Logger {
  debug(msg: string, data?: Record<string, unknown>): void;
  info(msg: string, data?: Record<string, unknown>): void;
  warn(msg: string, data?: Record<string, unknown>): void;
  error(msg: string, data?: Record<string, unknown>): void;
}

export interface DomainCandidate {
  hostname: string;
  includeSubdomains: boolean;
  relationship?: Relationship;
  /** Where the platform pointed to this host (e.g. B@W CTA URL), if known. */
  evidenceUrl?: string;
}

/** What the adapter remembers about an offer from the last successful run. */
export interface PreviousOffer {
  localId: string;
  data: ScrapedOfferData;
  scrapedDomains: DomainCandidate[];
  /** Opaque adapter-owned state (e.g. card fingerprint, detail fetched at). JSON-serialisable. */
  adapterState: Record<string, unknown>;
  firstSeenAt: string;
  lastSeenAt: string;
}

export interface PreviousState {
  /** Active offers of the last good run, keyed by localId. */
  offers: ReadonlyMap<string, PreviousOffer>;
  /** Offer count of the last good run (0 when none). */
  lastGoodCount: number;
  /** Per-category counts of the last good run (from stats). */
  lastGoodCategories: Record<string, number>;
}

export interface SourceScheduleEntry {
  sourceKey: string;
  lastSuccessAt: string | null;
  lastAttemptAt: string | null;
  lastStatus: string | null;
}

export interface PlanContext {
  now: () => Date;
  schedule: ReadonlyMap<string, SourceScheduleEntry>;
  force: boolean;
}

export interface RunContext {
  http: Transport;
  secrets: Readonly<Record<string, string>>;
  previous: PreviousState;
  log: Logger;
  now: () => Date;
  signal: AbortSignal;
  /** Source keys that are due in this run (result of adapter.sources()). */
  dueSources: readonly string[];
  runUuid: string;
}

// ---------------------------------------------------------------------------------------------
// Adapter output

/** Offer fields the adapter owns. Runner adds id, matching, firstSeenAt, contentHash. */
export interface ScrapedOfferData {
  merchant: { name: string; logoUrl: string | null };
  title: string;
  benefit: string | null;
  summary: string | null;
  type: OfferType;
  categories: string[];
  link: OfferLink;
  redemption?: Redemption;
  ordering?: OrderingWindow;
  availability?: Availability;
  eligibility?: string[];
  practical?: Practical[];
  sources?: OfferSource[];
}

export interface ScrapedOffer {
  /** Platform-local id; public id is `<platformId>:<localId>`. Must match ^[a-zA-Z0-9._:-]+$. */
  localId: string;
  data: ScrapedOfferData;
  /** Domains seen on the platform itself (e.g. outbound CTA links) → basis "scraped". */
  scrapedDomains: DomainCandidate[];
  /**
   * Curated domains from Git. `mode: "replace"` (B@W overrides) replaces every other source;
   * an empty list with replace suppresses matching. `mode: "add"` (Cera reviewed identities) adds
   * them with basis "reviewed".
   */
  curated?: { mode: 'replace' | 'add'; basis: 'manual' | 'reviewed'; domains: DomainCandidate[] };
  /** Skip AI enrichment for this offer (e.g. curated replace present). */
  skipAi?: boolean;
  /** Extra hostnames/links (hostnames only) given to the AI as context. */
  aiHints?: string[];
  /** Opaque adapter state persisted for the next run (see PreviousOffer.adapterState). */
  adapterState?: Record<string, unknown>;
  /** Not published; reported in the run (e.g. missing name). */
  quarantined?: string;
  /**
   * The adapter kept this offer from the previous run without re-observing it (e.g. failed detail
   * fetch); still counts as seen for lifecycle purposes.
   */
  carriedOver?: boolean;
}

/**
 * `limited`: a known, permanent limitation of the source (e.g. a surface blocked for servers). Its note is
 * listed in the feed's coverage gaps, but it does not make the feed `degraded` (nothing changed or broke).
 */
export type SourceStatus = 'ok' | 'limited' | 'degraded' | 'failed' | 'skipped';

export interface SourceCoverage {
  sourceKey: string;
  status: SourceStatus;
  /** Dutch, user-facing when degraded (goes into feed health.coverageGaps). */
  note?: string;
}

export interface AdapterResult {
  offers: ScrapedOffer[];
  coverage: SourceCoverage[];
  /** Numbers for run stats (per-category counts use keys "category:<name>"). */
  stats: Record<string, number>;
  /** When the source itself was checked (default: run start). */
  sourceCheckedAt?: string;
  /**
   * When true the adapter did not run a full inventory (e.g. only a magazine source was due):
   * offers not returned are NOT counted as missed and count-drop guards are skipped.
   */
  partial?: boolean;
}

export class AdapterError extends Error {
  /** Short machine-readable reason, e.g. "login_failed", "session_lost", "empty_category". */
  readonly reason: string;
  constructor(reason: string, message: string) {
    super(message);
    this.name = 'AdapterError';
    this.reason = reason;
  }
}

export interface Budgets {
  maxRequests: number;
  maxBytes: number;
  maxDurationMs: number;
  perOrigin: { concurrency: number; minIntervalMs: number };
}

export interface Guards {
  /** Max relative drop of offer count vs last good (default 0.25). */
  maxCountDrop?: number;
  /** Categories with ≥ this many offers last time must not be empty now (default 5). */
  minCategoryForEmptyCheck?: number;
  /** Max drop of share-with-domain in percentage points (default 15). */
  maxDomainCoverageDropPp?: number;
}

export interface PlatformAdapter {
  id: string;
  /** Bump when parsing/normalisation changes. */
  version: string;
  /** Exact https origins the transport may contact. */
  origins: string[];
  budgets: Budgets;
  guards?: Guards;
  /** Env keys this adapter needs (e.g. BENEFITSATWORK_EMAIL); runner passes only these. */
  secrets: string[];
  /** User-Agent override for this adapter (default identifiable UA). */
  userAgent?: string;
  /** Which sources are due now. Empty → run is "skipped" without HTTP. */
  sources(ctx: PlanContext): string[];
  run(ctx: RunContext): Promise<AdapterResult>;
}
