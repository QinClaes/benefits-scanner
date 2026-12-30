/**
 * Runner pipeline (docs/scraping.md § Runner pipeline): lease → run row → due check → adapter →
 * validation → guards → lifecycle/diff → AI → translation → publish → schedule → release → alert.
 * A failed or refused run never changes offers, snapshots or the last-good pointer.
 */
import { randomUUID } from 'node:crypto';
import {
  canonicalInstant,
  type Offer,
  type OfferContext,
  type PlatformDescriptor,
  TRANSLATION_LANGUAGES,
  type TranslatedOffer,
  type TranslationLanguage,
} from '@benefits-scanner/schema';
import { ADAPTER_IDS, loadAdapter as defaultLoadAdapter } from '../adapters.ts';
import type { AiStore, DomainEnricher, EnrichInput, EnrichStats, Translator } from '../ai-contract.ts';
import { type AlertEvent, sendAlert } from '../alerts/index.ts';
import {
  AdapterError,
  type AdapterResult,
  type PlatformAdapter,
  type PreviousOffer,
  type PreviousState,
  type ScrapedOffer,
  type SourceCoverage,
  type Transport,
  TransportError,
} from '../contract.ts';
import { type Db, dbPath, openDb, transaction } from '../db/index.ts';
import { getSnapshot, loadOffers, type StoredOffer, saveOffers } from '../db/offers.ts';
import { finishRun, insertRun, lastFullSuccess, type RunStatus, type RunTrigger } from '../db/runs.ts';
import { ensurePlatform, getPlatform, loadSchedule, recordSourceAttempt, setLastRun } from '../db/state.ts';
import { createSqliteAiStore, createSqliteHttpCache, loadTranslations } from '../db/stores.ts';
import type { Env } from '../env.ts';
import { createRawArchive, pruneRawArchives } from '../http/archive.ts';
import { createReplaySource } from '../http/replay.ts';
import { createTransport, DEFAULT_USER_AGENT, type TransportOptions } from '../http/transport.ts';
import type { AppLogger } from '../log.ts';
import { descriptorFor } from '../platforms.ts';
import { publishPlatform } from '../publish/index.ts';
import { createR2Uploader, type ObjectUploader, r2ConfigFromEnv } from '../publish/r2.ts';
import {
  assembleOffer,
  dataHashOf,
  dataOf,
  inputHashOf,
  knownDomains,
  LOCAL_ID,
  publicId,
  translatableItem,
  validateAssembled,
} from './assemble.ts';
import {
  categoryCounts,
  domainCoverage,
  type GuardFailure,
  type GuardObservation,
  runGuards,
} from './guards.ts';
import { clip } from './hash.ts';
import { withLease } from './lease.ts';
import { applyLifecycle, type LifecycleDiff, type Observation, publishedOffers } from './lifecycle.ts';
import { mergeMatching, platformHostsFor } from './merge.ts';

/** Bump to force AI re-enrichment of every offer (part of offers.input_hash). */
export const AI_INPUT_VERSION = 1;
export const AI_TIMEOUT_MS = 30 * 60 * 1000;
export const TRANSLATE_TIMEOUT_MS = 30 * 60 * 1000;
export const RAW_RUNS_KEEP = 5;

export interface RunSummary {
  platformId: string;
  runUuid: string;
  runId: number | null;
  trigger: RunTrigger;
  status: Exclude<RunStatus, 'running'>;
  reason: string | null;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  dueSources: string[];
  partial: boolean;
  counts: {
    total: number | null;
    added: number | null;
    removed: number | null;
    changed: number | null;
    quarantined: number;
    invalid: number;
  };
  requests: number;
  bytes: number;
  snapshotId: string | null;
  guardFailures: GuardFailure[];
  invalidOffers: { id: string; error: string }[];
  ai: EnrichStats | null;
  translation: { cached: number; translated: number; failures: number; budgetExhausted: boolean } | null;
}

export interface RunDeps {
  db: Db;
  loadAdapter: (platformId: string) => Promise<PlatformAdapter>;
  createTransport: (options: TransportOptions) => Transport;
  enricher: DomainEnricher | null;
  translator: Translator | null;
  uploader: ObjectUploader | null;
  alert: (event: AlertEvent) => Promise<unknown>;
  adapterIds: ReadonlySet<string>;
  descriptors?: readonly PlatformDescriptor[];
}

export interface RunPlatformOptions {
  platformId: string;
  trigger: RunTrigger;
  force: boolean;
  replayRunUuid?: string | undefined;
  /** Upload to R2 (requires R2_* env); otherwise only local files are written. */
  upload: boolean;
  /** Run AI enrichment + translation (skipped anyway when LLM env is missing). */
  ai: boolean;
  env: Env;
  now?: () => Date;
  dataDir: string;
  /** Local feed output root (default `<dataDir>/feeds`). */
  outDir?: string;
  log: AppLogger;
  /** External cancellation (SIGTERM). */
  signal?: AbortSignal;
  /** Overrides for tests / CLI wiring; missing entries get production defaults. */
  deps?: Partial<RunDeps>;
}

class RunAbort extends Error {
  readonly status: 'failed' | 'refused' | 'skipped';
  readonly reason: string;
  constructor(status: 'failed' | 'refused' | 'skipped', reason: string) {
    super(reason);
    this.name = 'RunAbort';
    this.status = status;
    this.reason = reason;
  }
}

// ---------------------------------------------------------------------------------------------
// default dependencies

/** AI + translation from env; null members when the gateway is not configured or the modules fail to load. */
export async function createAiFromEnv(
  env: Env,
  store: AiStore,
  log: AppLogger,
): Promise<{ enricher: DomainEnricher | null; translator: Translator | null }> {
  try {
    const ai = await import('../ai/index.ts');
    const config = ai.loadAiConfig(env);
    if (!config) {
      log.info('ai disabled: LLM env not configured');
      return { enricher: null, translator: null };
    }
    const translate = await import('../translate/index.ts');
    return {
      enricher: ai.createDomainEnricher(config, store),
      translator: translate.createTranslator(config, store),
    };
  } catch (err) {
    log.warn('ai modules unavailable; skipping AI', { error: errorMessage(err) });
    return { enricher: null, translator: null };
  }
}

export function createUploaderFromEnv(env: Env, upload: boolean): ObjectUploader | null {
  if (!upload) return null;
  const config = r2ConfigFromEnv(env);
  if (!config) throw new Error('UPLOAD=r2 requires R2_ACCOUNT_ID, R2_FEEDS_BUCKET and R2 feed credentials');
  return createR2Uploader(config);
}

async function resolveDeps(options: RunPlatformOptions): Promise<RunDeps & { ownsDb: boolean }> {
  const given = options.deps ?? {};
  const db = given.db ?? openDb(dbPath(options.dataDir));
  const wantsAi = options.ai && (given.enricher === undefined || given.translator === undefined);
  const ai = wantsAi
    ? await createAiFromEnv(options.env, createSqliteAiStore(db), options.log)
    : { enricher: null, translator: null };
  return {
    db,
    ownsDb: given.db === undefined,
    loadAdapter: given.loadAdapter ?? defaultLoadAdapter,
    createTransport: given.createTransport ?? createTransport,
    enricher: options.ai ? (given.enricher !== undefined ? given.enricher : ai.enricher) : null,
    translator: options.ai ? (given.translator !== undefined ? given.translator : ai.translator) : null,
    uploader:
      given.uploader !== undefined ? given.uploader : createUploaderFromEnv(options.env, options.upload),
    alert:
      given.alert ??
      ((event) =>
        sendAlert(event, {
          url: options.env.ALERT_WEBHOOK_URL,
          token: options.env.ALERT_WEBHOOK_TOKEN,
          log: options.log,
        })),
    adapterIds: given.adapterIds ?? ADAPTER_IDS,
    ...(given.descriptors ? { descriptors: given.descriptors } : {}),
  };
}

// ---------------------------------------------------------------------------------------------
// helpers

function errorMessage(err: unknown): string {
  return clip(err instanceof Error ? err.message : String(err), 500);
}

function failureReason(err: unknown): string {
  if (err instanceof RunAbort) return err.reason;
  if (err instanceof AdapterError) return clip(`${err.reason}: ${err.message}`, 500);
  if (err instanceof TransportError) return clip(`transport_${err.kind}: ${err.message}`, 500);
  if (err instanceof Error && err.name === 'AbortError') return 'timeout: run exceeded maxDurationMs';
  return clip(`error: ${errorMessage(err)}`, 500);
}

function pickSecrets(env: Env, keys: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of keys) {
    const value = env[key];
    if (value !== undefined && value !== '') out[key] = value;
  }
  return out;
}

function previousState(
  db: Db,
  platformId: string,
  stored: ReadonlyMap<string, StoredOffer>,
): { previous: PreviousState; baselineCoverage: number | null } {
  const offers = new Map<string, PreviousOffer>();
  for (const offer of stored.values()) {
    if (offer.state !== 'active') continue;
    offers.set(offer.localId, {
      localId: offer.localId,
      data: offer.data,
      scrapedDomains: offer.scrapedDomains,
      adapterState: offer.adapterState,
      firstSeenAt: offer.firstSeenAt,
      lastSeenAt: offer.lastSeenAt,
    });
  }
  const pointer = getPlatform(db, platformId)?.lastGoodSnapshotId;
  const snapshot = pointer ? getSnapshot(db, pointer) : null;
  const full = lastFullSuccess(db, platformId);
  const categories = (full?.stats.categories ?? {}) as Record<string, number>;
  const coverage = typeof full?.stats.domainCoverage === 'number' ? full.stats.domainCoverage : null;
  return {
    previous: { offers, lastGoodCount: snapshot?.offerCount ?? 0, lastGoodCategories: categories },
    baselineCoverage: coverage,
  };
}

/**
 * Adapters whose origin depends on secrets (B@W tenant host) may expose an optional
 * `resolveOrigins(secrets)`; it replaces the static `origins`. Errors become a failed run.
 */
function resolveOrigins(adapter: PlatformAdapter, secrets: Readonly<Record<string, string>>): string[] {
  const resolver = (adapter as { resolveOrigins?: unknown }).resolveOrigins;
  if (typeof resolver !== 'function') return [...adapter.origins];
  try {
    const origins = (resolver as (s: Record<string, string>) => unknown).call(adapter, { ...secrets });
    if (!Array.isArray(origins) || !origins.every((o) => typeof o === 'string'))
      throw new Error('not a string[]');
    return [...new Set(origins as string[])];
  } catch (err) {
    if (err instanceof AdapterError) throw err;
    throw new RunAbort('failed', `adapter_origins: ${errorMessage(err)}`);
  }
}

function withTimeout(parent: AbortSignal | undefined, ms: number): AbortSignal {
  const timeout = AbortSignal.timeout(Math.max(1, ms));
  return parent ? AbortSignal.any([parent, timeout]) : timeout;
}

interface Prepared {
  observations: Observation[];
  quarantined: Map<string, string>;
  scraped: Map<string, ScrapedOffer>;
  invalid: { id: string; error: string }[];
  guardObservations: GuardObservation[];
}

function prepareOffers(
  platformId: string,
  result: AdapterResult,
  stored: ReadonlyMap<string, StoredOffer>,
  context: OfferContext,
  platformHosts: readonly string[],
  at: string,
): Prepared {
  const prepared: Prepared = {
    observations: [],
    quarantined: new Map(),
    scraped: new Map(),
    invalid: [],
    guardObservations: [],
  };
  for (const [index, offer] of result.offers.entries()) {
    const localId = typeof offer?.localId === 'string' ? offer.localId : '';
    const id = localId ? publicId(platformId, localId) : `#${index}`;
    if (!LOCAL_ID.test(localId)) {
      prepared.invalid.push({ id, error: 'invalid localId' });
      continue;
    }
    const merchantName = typeof offer.data?.merchant?.name === 'string' ? offer.data.merchant.name : '';
    const curatedDomains =
      offer.curated?.mode === 'add' || offer.curated?.mode === 'replace' ? offer.curated : null;
    const hasDomain =
      mergeMatching({
        merchantName,
        scraped: Array.isArray(offer.scrapedDomains) ? offer.scrapedDomains : [],
        curated: curatedDomains,
        ai: [],
        platformHosts,
      }).length > 0;
    prepared.guardObservations.push({
      localId,
      merchantName,
      categories: Array.isArray(offer.data?.categories) ? offer.data.categories : [],
      hasDomain,
    });
    if (offer.quarantined) {
      prepared.quarantined.set(localId, clip(String(offer.quarantined), 300));
      continue;
    }
    const previous = stored.get(localId);
    try {
      const validated = validateAssembled(
        assembleOffer({
          platformId,
          localId,
          data: offer.data,
          scrapedDomains: offer.scrapedDomains ?? [],
          curated: offer.curated ?? null,
          aiDomains: previous?.aiDomains ?? [],
          firstSeenAt: previous?.firstSeenAt ?? at,
          platformHosts,
        }),
        context,
      );
      const data = dataOf(validated);
      prepared.scraped.set(localId, offer);
      prepared.observations.push({
        localId,
        next: {
          id: validated.id,
          data,
          dataHash: dataHashOf(data),
          contentHash: validated.contentHash,
          inputHash: inputHashOf(platformId, { ...offer, data }, AI_INPUT_VERSION),
          scrapedDomains: offer.scrapedDomains ?? [],
          curated: offer.curated ?? null,
          adapterState: offer.adapterState ?? previous?.adapterState ?? {},
        },
      });
    } catch (err) {
      prepared.invalid.push({ id, error: errorMessage(err) });
    }
  }
  return prepared;
}

function finalOffers(
  offers: readonly StoredOffer[],
  context: OfferContext,
  platformHosts: readonly string[],
): Offer[] {
  return offers.map((offer) =>
    validateAssembled(
      assembleOffer({
        platformId: offer.platformId,
        localId: offer.localId,
        data: offer.data,
        scrapedDomains: offer.scrapedDomains,
        curated: offer.curated,
        aiDomains: offer.aiDomains,
        firstSeenAt: offer.firstSeenAt,
        platformHosts,
      }),
      context,
    ),
  );
}

async function enrich(
  enricher: DomainEnricher,
  offers: Map<string, StoredOffer>,
  scraped: ReadonlyMap<string, ScrapedOffer>,
  platformHosts: readonly string[],
  signal: AbortSignal | undefined,
  log: AppLogger,
): Promise<EnrichStats | null> {
  const inputs: EnrichInput[] = [];
  for (const offer of publishedOffers(offers)) {
    const source = scraped.get(offer.localId);
    if (!source || source.skipAi || offer.curated?.mode === 'replace') continue;
    if (offer.aiInputHash === offer.inputHash) continue;
    inputs.push({
      platformId: offer.platformId,
      localId: offer.localId,
      merchantName: offer.data.merchant.name,
      title: offer.data.title,
      benefit: offer.data.benefit,
      categories: offer.data.categories,
      knownDomains: knownDomains(offer),
      hints: [...new Set(source.aiHints ?? [])],
      platformHosts: [...platformHosts],
    });
  }
  if (inputs.length === 0) return null;
  try {
    const { results, stats } = await enricher.enrich(inputs, {
      signal: withTimeout(signal, AI_TIMEOUT_MS),
      log,
    });
    for (const [localId, domains] of results) {
      const offer = offers.get(localId);
      if (!offer) continue;
      offers.set(localId, { ...offer, aiDomains: domains, aiInputHash: offer.inputHash });
    }
    return stats;
  } catch (err) {
    log.warn('ai enrichment failed; keeping previous AI domains', { error: errorMessage(err) });
    return null;
  }
}

async function translate(
  db: Db,
  translator: Translator,
  offers: readonly Offer[],
  signal: AbortSignal | undefined,
  log: AppLogger,
): Promise<{
  results: Map<TranslationLanguage, Map<string, TranslatedOffer>>;
  stats: RunSummary['translation'];
} | null> {
  const hashes = offers.map((offer) => offer.contentHash);
  const missing = new Set<string>();
  for (const language of TRANSLATION_LANGUAGES) {
    const have = loadTranslations(db, language, hashes);
    for (const hash of hashes) if (!have.has(hash)) missing.add(hash);
  }
  const items = offers.filter((offer) => missing.has(offer.contentHash)).map(translatableItem);
  if (items.length === 0) return null;
  try {
    const out = await translator.translate(items, TRANSLATION_LANGUAGES, {
      signal: withTimeout(signal, TRANSLATE_TIMEOUT_MS),
      log,
    });
    return { results: out.results, stats: out.stats };
  } catch (err) {
    log.warn('translation failed; publishing without new translations', { error: errorMessage(err) });
    return null;
  }
}

// ---------------------------------------------------------------------------------------------
// main

export async function runPlatform(options: RunPlatformOptions): Promise<RunSummary> {
  const now = options.now ?? (() => new Date());
  const runUuid = randomUUID();
  const started = now();
  const startedAt = started.toISOString();
  const at = canonicalInstant(started.getTime());
  const log = options.log.child({ platform: options.platformId, runUuid });
  const deps = await resolveDeps(options);
  const { db } = deps;
  const outDir = options.outDir ?? `${options.dataDir}/feeds`;

  const summary: RunSummary = {
    platformId: options.platformId,
    runUuid,
    runId: null,
    trigger: options.trigger,
    status: 'failed',
    reason: null,
    startedAt,
    finishedAt: startedAt,
    durationMs: 0,
    dueSources: [],
    partial: false,
    counts: { total: null, added: null, removed: null, changed: null, quarantined: 0, invalid: 0 },
    requests: 0,
    bytes: 0,
    snapshotId: null,
    guardFailures: [],
    invalidOffers: [],
    ai: null,
    translation: null,
  };

  try {
    const descriptor = descriptorFor(options.platformId, deps.descriptors);
    if (!descriptor) throw new Error(`unknown platform ${options.platformId}`);
    ensurePlatform(db, descriptor.id, now());

    let adapter: PlatformAdapter | null = null;
    let loadError: unknown = null;
    try {
      adapter = await deps.loadAdapter(descriptor.id);
    } catch (err) {
      loadError = err;
    }

    const leased = await withLease(db, descriptor.id, runUuid, now, async () => {
      summary.runId = insertRun(db, {
        platformId: descriptor.id,
        uuid: runUuid,
        trigger: options.trigger,
        startedAt,
        adapterVersion: adapter?.version ?? 'unknown',
      });
      setLastRun(db, descriptor.id, summary.runId, now());
      let stats: Record<string, unknown> = {};
      let diff: LifecycleDiff | null = null;
      let coverage: SourceCoverage[] = [];
      let transport: Transport | null = null;
      try {
        if (!adapter) throw new RunAbort('failed', `adapter_load: ${errorMessage(loadError)}`);
        const {
          offers: stored,
          previous,
          baselineCoverage,
        } = (() => {
          const offers = loadOffers(db, descriptor.id);
          return { offers, ...previousState(db, descriptor.id, offers) };
        })();
        const schedule = loadSchedule(db, descriptor.id);
        const due = adapter.sources({ now, schedule, force: options.force || !!options.replayRunUuid });
        summary.dueSources = [...new Set(due)];
        stats.dueSources = summary.dueSources;
        if (summary.dueSources.length === 0) throw new RunAbort('skipped', 'nothing_due');

        const secrets = Object.freeze(pickSecrets(options.env, adapter.secrets));
        const origins = resolveOrigins(adapter, secrets);
        const platformHosts = platformHostsFor([
          ...origins,
          ...(descriptor.link.kind === 'absolute' ? descriptor.link.allowedOrigins : []),
        ]);
        const signal = withTimeout(options.signal, adapter.budgets.maxDurationMs);
        const replay = options.replayRunUuid
          ? createReplaySource(options.dataDir, descriptor.id, options.replayRunUuid)
          : undefined;
        transport = deps.createTransport({
          platformId: descriptor.id,
          runUuid,
          origins,
          budgets: adapter.budgets,
          userAgent: adapter.userAgent ?? DEFAULT_USER_AGENT,
          signal,
          log,
          ...(replay
            ? { replay }
            : {
                cache: createSqliteHttpCache(db),
                archive: createRawArchive(options.dataDir, descriptor.id, runUuid),
              }),
        });
        const adapterStarted = Date.now();
        let result: AdapterResult;
        try {
          result = await adapter.run({
            http: transport,
            secrets,
            previous,
            log,
            now,
            signal,
            dueSources: summary.dueSources,
            runUuid,
          });
        } finally {
          summary.requests = transport.usage.requests;
          summary.bytes = transport.usage.bytes;
        }
        stats.adapterMs = Date.now() - adapterStarted;
        if (!result || !Array.isArray(result.offers) || !Array.isArray(result.coverage)) {
          throw new RunAbort('failed', 'adapter_result: malformed result');
        }
        coverage = result.coverage;
        const partial = result.partial === true;
        summary.partial = partial;
        stats.partial = partial;
        stats.coverage = coverage;
        stats.adapter = result.stats ?? {};

        const context: OfferContext = { platformId: descriptor.id, link: descriptor.link };
        const prepared = prepareOffers(descriptor.id, result, stored, context, platformHosts, at);
        summary.invalidOffers = prepared.invalid;
        summary.counts.invalid = prepared.invalid.length;
        summary.counts.quarantined = prepared.quarantined.size;
        if (prepared.invalid.length > 0) {
          const ids = prepared.invalid.slice(0, 10).map((entry) => `${entry.id} (${clip(entry.error, 120)})`);
          throw new RunAbort(
            'failed',
            clip(`invalid_offers: ${prepared.invalid.length}: ${ids.join('; ')}`, 1000),
          );
        }

        const categories = categoryCounts(result.stats ?? {}, prepared.guardObservations);
        const coverageShare = domainCoverage(prepared.guardObservations);
        stats.categories = categories;
        stats.domainCoverage = coverageShare;
        const merchants = new Map<string, string>();
        for (const [localId, offer] of previous.offers) merchants.set(localId, offer.data.merchant.name);
        const failures = runGuards({
          observed: prepared.guardObservations,
          categories,
          partial,
          baseline: {
            count: previous.lastGoodCount,
            categories: previous.lastGoodCategories,
            domainCoverage: baselineCoverage,
            merchants,
          },
          config: adapter.guards,
        });
        summary.guardFailures = failures;
        if (failures.length > 0) {
          throw new RunAbort(
            'refused',
            clip(failures.map((f) => `${f.guard}: ${f.detail}`).join('; '), 1000),
          );
        }

        // A failed source means its offers were not inventoried: never count them as missed.
        const lifecyclePartial = partial || coverage.some((entry) => entry.status === 'failed');
        const lifecycle = applyLifecycle({
          platformId: descriptor.id,
          stored,
          observed: prepared.observations,
          quarantined: prepared.quarantined,
          partial: lifecyclePartial,
          at,
        });
        diff = lifecycle.diff;
        const offers = lifecycle.offers;

        if (deps.enricher) {
          summary.ai = await enrich(
            deps.enricher,
            offers,
            prepared.scraped,
            platformHosts,
            options.signal,
            log,
          );
        }
        const published = finalOffers(publishedOffers(offers), context, platformHosts);

        let translations: Awaited<ReturnType<typeof translate>> = null;
        if (deps.translator) {
          translations = await translate(db, deps.translator, published, options.signal, log);
          summary.translation = translations?.stats ?? null;
        }
        stats.ai = summary.ai;
        stats.translation = summary.translation;
        stats.diff = {
          added: diff.added.length,
          removed: diff.removed.length,
          changed: diff.changed.length,
          missed: diff.missed.length,
          removedIds: diff.removed.slice(0, 50),
        };

        summary.counts.total = published.length;
        summary.counts.added = diff.added.length;
        summary.counts.removed = diff.removed.length;
        summary.counts.changed = diff.changed.length;

        const sourceCheckedAt = result.sourceCheckedAt ?? at;
        const finalDiff = diff;
        const ref = await publishPlatform(
          {
            db,
            outDir,
            uploader: deps.uploader,
            log,
            now,
            adapterIds: deps.adapterIds,
            owner: runUuid,
            ...(deps.descriptors ? { descriptors: deps.descriptors } : {}),
          },
          {
            platformId: descriptor.id,
            runId: summary.runId,
            offers: published,
            coverage,
            sourceCheckedAt,
            ...(translations
              ? {
                  translations: translations.results,
                  ...(deps.translator ? { translationModel: deps.translator.model } : {}),
                }
              : {}),
            commit: (snapshot) => {
              saveOffers(db, offers.values());
              for (const entry of coverage) {
                recordSourceAttempt(
                  db,
                  descriptor.id,
                  entry.sourceKey,
                  entry.status,
                  at,
                  entry.status === 'ok',
                );
              }
              summary.status = 'success';
              summary.snapshotId = snapshot.snapshotId;
              summary.finishedAt = now().toISOString();
              finishRun(db, summary.runId as number, {
                status: 'success',
                reason: null,
                finishedAt: summary.finishedAt,
                requests: summary.requests,
                bytes: summary.bytes,
                offersTotal: published.length,
                offersAdded: finalDiff.added.length,
                offersRemoved: finalDiff.removed.length,
                offersChanged: finalDiff.changed.length,
                snapshotId: snapshot.snapshotId,
                stats,
              });
            },
          },
        );
        summary.snapshotId = ref.snapshotId;
      } catch (err) {
        summary.status = err instanceof RunAbort ? err.status : 'failed';
        summary.reason = failureReason(err);
        if (transport) {
          summary.requests = transport.usage.requests;
          summary.bytes = transport.usage.bytes;
        }
        summary.finishedAt = now().toISOString();
        stats = {
          ...stats,
          guardFailures: summary.guardFailures,
          invalidOffers: summary.invalidOffers.slice(0, 50),
        };
        transaction(db, () => {
          if (summary.status !== 'skipped') {
            for (const sourceKey of summary.dueSources) {
              recordSourceAttempt(db, descriptor.id, sourceKey, summary.status, at, false);
            }
          }
          finishRun(db, summary.runId as number, {
            status: summary.status,
            reason: summary.reason,
            finishedAt: summary.finishedAt,
            requests: summary.requests,
            bytes: summary.bytes,
            offersTotal: summary.counts.total,
            stats,
          });
        });
        if (summary.status === 'skipped') log.info('run skipped', { reason: summary.reason });
        else log.error('run not published', { status: summary.status, reason: summary.reason });
      }
    });

    if (!leased.acquired) {
      summary.status = 'skipped';
      summary.reason = `lease_held: ${leased.holder ?? 'unknown'}`;
      log.info('run skipped: lease held', { holder: leased.holder });
    }
  } catch (err) {
    summary.status = 'failed';
    summary.reason = failureReason(err);
    log.error('run crashed', { reason: summary.reason });
  } finally {
    summary.finishedAt = now().toISOString();
    summary.durationMs = Math.max(0, Date.parse(summary.finishedAt) - started.getTime());
    if (!options.replayRunUuid && summary.runId !== null) {
      await pruneRawArchives(options.dataDir, options.platformId, RAW_RUNS_KEEP, {
        protect: [runUuid],
      }).catch((err: unknown) => log.warn('raw archive prune failed', { error: errorMessage(err) }));
    }
    if (summary.status === 'failed' || summary.status === 'refused') {
      await Promise.resolve(
        deps.alert({
          kind: 'run',
          platform: summary.platformId,
          runUuid,
          status: summary.status,
          reason: summary.reason,
          counts: {
            total: summary.counts.total,
            added: summary.counts.added,
            removed: summary.counts.removed,
            changed: summary.counts.changed,
            requests: summary.requests,
            bytes: summary.bytes,
          },
          durationMs: summary.durationMs,
          aiAccepted: summary.ai?.accepted ?? null,
          aiRejected: summary.ai?.rejected ?? null,
        }),
      ).catch(() => undefined);
    }
    if (deps.ownsDb) db.close();
  }
  log.info('run finished', {
    status: summary.status,
    reason: summary.reason,
    offers: summary.counts.total,
    added: summary.counts.added,
    removed: summary.counts.removed,
    changed: summary.counts.changed,
    requests: summary.requests,
    durationMs: summary.durationMs,
  });
  return summary;
}
