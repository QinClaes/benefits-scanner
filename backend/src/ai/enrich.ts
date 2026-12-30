/**
 * Domain enrichment pipeline (docs/ai.md § Domain enrichment pipeline):
 * cache → suggest (several models, union) → normalise → automatic checks → verifier → decision → persist.
 */
import { createHash } from 'node:crypto';
import { normalizeHostname, relationshipFor, within } from '@benefits-scanner/matching';
import type { AiStore, DomainEnricher, EnrichInput, EnrichStats, VerifiedDomain } from '../ai-contract.ts';
import type { Logger } from '../contract.ts';
import {
  brandKeyFor,
  checkTtlMs,
  createDomainChecker,
  type DomainChecker,
  type DomainCheckResult,
  isRegistrable,
} from './checks.ts';
import { type AiConfig, createLlmClient, createSemaphore, type LlmClient, LlmError, mapPool } from './llm.ts';
import {
  MAX_SUGGESTIONS,
  PROMPT_VERSION,
  SUGGEST_SYSTEM,
  suggestUser,
  VERIFY_SYSTEM,
  verifyUser,
} from './prompts.ts';

const OFFER_CONCURRENCY = 4;
const CHECK_CONCURRENCY = 6;
const MAX_CANDIDATES = 16;
const RECHECK_AFTER_MS = 30 * 24 * 60 * 60 * 1000;

export type Verdict = 'accept' | 'reject' | 'unsure';

export interface Suggestion {
  hostname: string;
  includeSubdomains: boolean;
  confidence: number | null;
  reason: string;
}

/** One row of ai_suggestions.verified_json. */
export interface VerifiedRow {
  hostname: string;
  source: 'suggested' | 'redirect';
  accepted: boolean;
  verdict: Verdict | null;
  reason: string;
  verifierModel: string | null;
  includeSubdomains: boolean;
  relationship: 'merchant' | 'direct_platform_benefit' | null;
  evidenceUrl: string | null;
  checks: {
    dns: boolean;
    https: boolean;
    parked: boolean;
    challenge: boolean;
    brand: boolean | null;
    intermediary: boolean;
    error: string | null;
  };
  checkedAt: string;
}

export interface SuggestedJson {
  models: Record<string, { ok: boolean; error?: string; domains: Suggestion[] }>;
}

export interface EnricherDeps {
  llm?: LlmClient;
  checker?: DomainChecker;
  now?: () => Date;
}

const sorted = (values: readonly string[]): string[] => [...values].sort();

/** input_hash of an offer for ai_suggestions (and offers.input_hash). */
export function enrichInputHash(input: EnrichInput, promptVersion = PROMPT_VERSION): string {
  const parts = [
    promptVersion,
    input.platformId,
    input.merchantName,
    input.title,
    input.benefit ?? null,
    sorted(input.categories),
    sorted(input.knownDomains),
    sorted(input.hints),
  ];
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

// ---------------------------------------------------------------------------------------------
// Output validation

/** Strict validation of a suggester answer; returns null when the shape is wrong. */
export function parseSuggestions(value: unknown): Suggestion[] | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const domains = (value as { domains?: unknown }).domains;
  if (!Array.isArray(domains)) return null;
  const result: Suggestion[] = [];
  for (const entry of domains.slice(0, MAX_SUGGESTIONS)) {
    let item: Record<string, unknown>;
    if (typeof entry === 'string') item = { hostname: entry };
    else if (entry && typeof entry === 'object' && !Array.isArray(entry))
      item = entry as Record<string, unknown>;
    else continue;
    if (typeof item.hostname !== 'string' || item.hostname.length > 300) continue;
    const confidence =
      typeof item.confidence === 'number' && item.confidence >= 0 && item.confidence <= 1
        ? item.confidence
        : null;
    result.push({
      hostname: item.hostname,
      includeSubdomains: item.includeSubdomains === true,
      confidence,
      reason: typeof item.reason === 'string' ? item.reason.slice(0, 300) : '',
    });
  }
  return result;
}

export function parseVerdict(value: unknown): { verdict: Verdict; reason: string } | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as { verdict?: unknown; reason?: unknown };
  const verdict = typeof record.verdict === 'string' ? record.verdict.trim().toLowerCase() : '';
  if (verdict !== 'accept' && verdict !== 'reject' && verdict !== 'unsure') return null;
  return { verdict, reason: typeof record.reason === 'string' ? record.reason.slice(0, 300) : '' };
}

// ---------------------------------------------------------------------------------------------
// Decision

export interface DecisionInput {
  dns: boolean;
  https: boolean;
  parked: boolean;
  intermediary: boolean;
  brand: boolean | null;
  verdict: Verdict | null;
}

/** docs/ai.md § Decision. */
export function decide(input: DecisionInput): boolean {
  if (!input.dns || !input.https || input.parked || input.intermediary) return false;
  if (input.verdict === 'reject') return false;
  return input.brand === true || input.verdict === 'accept';
}

// ---------------------------------------------------------------------------------------------
// Helpers

const isCheckResult = (value: unknown): value is DomainCheckResult =>
  !!value &&
  typeof value === 'object' &&
  typeof (value as DomainCheckResult).hostname === 'string' &&
  typeof (value as DomainCheckResult).dns === 'boolean' &&
  typeof (value as DomainCheckResult).https === 'boolean' &&
  typeof (value as DomainCheckResult).parked === 'boolean';

const isVerifiedRow = (value: unknown): value is VerifiedRow =>
  !!value &&
  typeof value === 'object' &&
  typeof (value as VerifiedRow).hostname === 'string' &&
  typeof (value as VerifiedRow).accepted === 'boolean' &&
  typeof (value as VerifiedRow).checkedAt === 'string' &&
  !!(value as VerifiedRow).checks;

const toVerifiedDomain = (row: VerifiedRow): VerifiedDomain | null => {
  if (!row.accepted || !row.relationship || normalizeHostname(row.hostname) !== row.hostname) return null;
  return {
    hostname: row.hostname,
    includeSubdomains: row.includeSubdomains === true && isRegistrable(row.hostname),
    relationship: row.relationship,
    evidenceUrl: row.evidenceUrl ?? null,
    checkedAt: row.checkedAt,
  };
};

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200);

class OfferIncomplete extends Error {
  readonly budget: boolean;
  constructor(budget: boolean, message: string) {
    super(message);
    this.budget = budget;
  }
}

// ---------------------------------------------------------------------------------------------
// Enricher

export function createDomainEnricher(
  config: AiConfig,
  store: AiStore,
  deps: EnricherDeps = {},
): DomainEnricher {
  const llm = deps.llm ?? createLlmClient(config, { maxCalls: config.maxCalls });
  const now = deps.now ?? (() => new Date());
  const checker = deps.checker ?? createDomainChecker({ now });
  const checkSlots = createSemaphore(CHECK_CONCURRENCY);
  const modelLabel = (): string => [...config.suggestModels, config.verifyModel].join('+').slice(0, 120);

  const runCheck = (
    memo: Map<string, Promise<DomainCheckResult>>,
    hostname: string,
    merchantName: string,
    signal: AbortSignal,
  ): Promise<DomainCheckResult> => {
    const brandKey = brandKeyFor(merchantName);
    const key = `${hostname}\n${brandKey}`;
    const existing = memo.get(key);
    if (existing) return existing;
    const promise = (async () => {
      const cached = store.getDomainCheck(hostname, brandKey);
      if (cached && isCheckResult(cached.result)) {
        const age = now().getTime() - Date.parse(cached.checkedAt);
        if (Number.isFinite(age) && age >= 0 && age < checkTtlMs(cached.result)) return cached.result;
      }
      const result = await checkSlots.run(() => checker.check(hostname, merchantName, { signal }));
      if (result.error !== 'aborted' && !signal.aborted) store.putDomainCheck(hostname, brandKey, result);
      return result;
    })();
    memo.set(key, promise);
    return promise;
  };

  const verify = async (
    input: EnrichInput,
    check: DomainCheckResult,
    signal: AbortSignal,
    log: Logger,
  ): Promise<{ verdict: Verdict; reason: string }> => {
    try {
      const answer = await llm.chatJson({
        model: config.verifyModel,
        system: VERIFY_SYSTEM,
        user: verifyUser({
          merchantName: input.merchantName,
          title: input.title,
          benefit: input.benefit,
          categories: input.categories,
          hostname: check.hostname,
          checks: {
            dns: check.dns,
            https: check.https,
            parked: check.parked,
            botChallenge: check.challenge,
            brandNameFoundOnPage: check.brand,
            httpStatus: check.status,
          },
          page: check.page,
        }),
        maxTokens: 2000,
        signal,
      });
      const parsed = parseVerdict(answer.value);
      if (parsed) return parsed;
      log.warn('ai verifier: invalid output', { localId: input.localId, hostname: check.hostname });
      return { verdict: 'unsure', reason: 'invalid verifier output' };
    } catch (error) {
      if (error instanceof LlmError && (error.kind === 'budget' || error.kind === 'aborted')) {
        throw new OfferIncomplete(true, error.message);
      }
      throw new OfferIncomplete(false, `verifier: ${errorText(error)}`);
    }
  };

  const evaluate = async (
    input: EnrichInput,
    hostname: string,
    source: VerifiedRow['source'],
    includeSubdomains: boolean,
    memo: Map<string, Promise<DomainCheckResult>>,
    signal: AbortSignal,
    log: Logger,
    ctx: { incomplete: boolean },
    storedVerdict?: { verdict: Verdict | null; reason: string; verifierModel: string | null },
  ): Promise<{ row: VerifiedRow; check: DomainCheckResult | null }> => {
    const relationship = relationshipFor(hostname, input.merchantName);
    const base = {
      hostname,
      source,
      includeSubdomains: includeSubdomains && isRegistrable(hostname),
      relationship,
    };
    if (relationship === null) {
      return {
        check: null,
        row: {
          ...base,
          accepted: false,
          verdict: null,
          reason: 'intermediary',
          verifierModel: null,
          evidenceUrl: null,
          checks: {
            dns: false,
            https: false,
            parked: false,
            challenge: false,
            brand: null,
            intermediary: true,
            error: null,
          },
          checkedAt: now().toISOString(),
        },
      };
    }
    const check = await runCheck(memo, hostname, input.merchantName, signal);
    if (check.error === 'aborted') throw new OfferIncomplete(true, 'aborted');
    const autoOk = check.dns && check.https && !check.parked;
    let verdict: Verdict | null = null;
    let reason = check.error ?? (check.parked ? 'parked' : '');
    let verifierModel: string | null = null;
    if (autoOk) {
      if (storedVerdict) {
        ({ verdict, reason, verifierModel } = storedVerdict);
      } else {
        try {
          ({ verdict, reason } = await verify(input, check, signal, log));
          verifierModel = config.verifyModel;
        } catch (error) {
          if (!(error instanceof OfferIncomplete) || error.budget) throw error;
          // Verifier unavailable: decide on the automatic checks alone, but don't cache the outcome.
          ctx.incomplete = true;
          reason = error.message;
          log.warn('ai verifier failed', { localId: input.localId, hostname, error: error.message });
        }
      }
    }
    const accepted = decide({ ...check, intermediary: false, verdict });
    return {
      check,
      row: {
        ...base,
        accepted,
        verdict,
        reason,
        verifierModel,
        evidenceUrl: check.finalUrl ?? `https://${hostname}/`,
        checks: {
          dns: check.dns,
          https: check.https,
          parked: check.parked,
          challenge: check.challenge,
          brand: check.brand,
          intermediary: false,
          error: check.error,
        },
        checkedAt: check.checkedAt,
      },
    };
  };

  /** Keeps only new, valid, non-platform hostnames. */
  const candidateFilter = (input: EnrichInput) => {
    const platformHosts = input.platformHosts
      .map((host) => normalizeHostname(host))
      .filter((h) => h !== null);
    const known = new Set(
      input.knownDomains.map((host) => normalizeHostname(host)).filter((h) => h !== null),
    );
    return (raw: string): string | null => {
      const host = normalizeHostname(raw);
      if (!host || known.has(host)) return null;
      if (platformHosts.some((platform) => within(host, platform))) return null;
      return host;
    };
  };

  const suggest = async (
    input: EnrichInput,
    signal: AbortSignal,
    log: Logger,
  ): Promise<{ json: SuggestedJson; complete: boolean }> => {
    const json: SuggestedJson = { models: {} };
    const user = suggestUser(input);
    const settled = await Promise.allSettled(
      config.suggestModels.map((model) =>
        llm.chatJson({ model, system: SUGGEST_SYSTEM, user, maxTokens: 4000, signal }),
      ),
    );
    let ok = 0;
    let budget = false;
    settled.forEach((outcome, index) => {
      const model = config.suggestModels[index] as string;
      if (outcome.status === 'rejected') {
        const error = outcome.reason;
        if (error instanceof LlmError && (error.kind === 'budget' || error.kind === 'aborted')) budget = true;
        json.models[model] = { ok: false, error: errorText(error), domains: [] };
        log.warn('ai suggester failed', { localId: input.localId, model, error: errorText(error) });
        return;
      }
      const domains = parseSuggestions(outcome.value.value);
      if (!domains) log.warn('ai suggester: invalid output', { localId: input.localId, model });
      json.models[model] = { ok: true, domains: domains ?? [] };
      ok++;
    });
    if (ok === 0) throw new OfferIncomplete(budget, 'no suggester answered');
    return { json, complete: ok === config.suggestModels.length };
  };

  const processFresh = async (
    input: EnrichInput,
    hash: string,
    memo: Map<string, Promise<DomainCheckResult>>,
    signal: AbortSignal,
    log: Logger,
    stats: EnrichStats,
  ): Promise<VerifiedDomain[]> => {
    const { json, complete } = await suggest(input, signal, log);
    const keep = candidateFilter(input);
    const candidates = new Map<string, boolean>();
    for (const entry of Object.values(json.models)) {
      for (const suggestion of entry.domains) {
        const host = keep(suggestion.hostname);
        if (!host) continue;
        if (!candidates.has(host) && candidates.size >= MAX_CANDIDATES) continue;
        candidates.set(host, (candidates.get(host) ?? false) || suggestion.includeSubdomains);
      }
    }
    stats.suggested += candidates.size;
    const ctx = { incomplete: !complete };
    const evaluated = await Promise.all(
      [...candidates].map(([host, sub]) => evaluate(input, host, 'suggested', sub, memo, signal, log, ctx)),
    );
    const rows = evaluated.map((entry) => entry.row);
    const redirects = new Set<string>();
    for (const { check } of evaluated) {
      const target = check?.redirectHost ? keep(check.redirectHost) : null;
      if (target && !candidates.has(target)) redirects.add(target);
    }
    stats.suggested += redirects.size;
    for (const host of redirects) {
      rows.push((await evaluate(input, host, 'redirect', false, memo, signal, log, ctx)).row);
    }
    for (const row of rows) {
      if (row.accepted) stats.accepted++;
      else stats.rejected++;
    }
    if (!ctx.incomplete) {
      store.putSuggestion({
        inputHash: hash,
        promptVersion: PROMPT_VERSION,
        model: modelLabel(),
        suggested: json,
        verified: rows,
      });
    }
    return rows.map(toVerifiedDomain).filter((domain) => domain !== null);
  };

  /** Cache hit: reuse accepted rows; re-run the live checks of rows older than 30 days. */
  const processCached = async (
    input: EnrichInput,
    hash: string,
    cached: { suggested: unknown; verified: unknown; model: string },
    memo: Map<string, Promise<DomainCheckResult>>,
    signal: AbortSignal,
    log: Logger,
  ): Promise<VerifiedDomain[]> => {
    const rows = Array.isArray(cached.verified) ? cached.verified.filter(isVerifiedRow) : [];
    const ctx = { incomplete: false };
    let changed = false;
    const updated: VerifiedRow[] = [];
    for (const row of rows) {
      const age = now().getTime() - Date.parse(row.checkedAt);
      if (!row.accepted || !(age > RECHECK_AFTER_MS)) {
        updated.push(row);
        continue;
      }
      const fresh = await evaluate(
        input,
        row.hostname,
        row.source,
        row.includeSubdomains,
        memo,
        signal,
        log,
        ctx,
        {
          verdict: row.verdict,
          reason: row.reason,
          verifierModel: row.verifierModel,
        },
      );
      updated.push(fresh.row);
      changed = true;
    }
    if (changed) {
      store.putSuggestion({
        inputHash: hash,
        promptVersion: PROMPT_VERSION,
        model: cached.model,
        suggested: cached.suggested,
        verified: updated,
      });
    }
    return updated.map(toVerifiedDomain).filter((domain) => domain !== null);
  };

  return {
    async enrich(inputs, { signal, log }) {
      const stats: EnrichStats = {
        offers: inputs.length,
        cacheHits: 0,
        llmCalls: 0,
        suggested: 0,
        accepted: 0,
        rejected: 0,
        failures: 0,
        budgetExhausted: false,
      };
      const results = new Map<string, VerifiedDomain[]>();
      const memo = new Map<string, Promise<DomainCheckResult>>();
      const callsBefore = llm.calls;
      await mapPool(inputs, OFFER_CONCURRENCY, async (input) => {
        if (signal.aborted) return;
        try {
          const hash = enrichInputHash(input);
          const cached = store.getSuggestion(hash, PROMPT_VERSION);
          if (cached && Array.isArray(cached.verified)) {
            stats.cacheHits++;
            results.set(input.localId, await processCached(input, hash, cached, memo, signal, log));
            return;
          }
          if (llm.budgetExhausted) {
            stats.budgetExhausted = true;
            return;
          }
          results.set(input.localId, await processFresh(input, hash, memo, signal, log, stats));
        } catch (error) {
          if (error instanceof OfferIncomplete && error.budget) {
            if (llm.budgetExhausted) stats.budgetExhausted = true;
            return;
          }
          stats.failures++;
          log.warn('ai enrichment failed for offer', { localId: input.localId, error: errorText(error) });
        }
      });
      stats.llmCalls = llm.calls - callsBefore;
      if (llm.budgetExhausted) stats.budgetExhausted = true;
      log.info('ai enrichment done', { ...stats });
      return { results, stats };
    },
  };
}
