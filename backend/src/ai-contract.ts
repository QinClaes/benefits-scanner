/**
 * Contract between the runner and the AI/translation modules (backend/src/ai, backend/src/translate),
 * and the cache store they use (implemented by backend/src/db on SQLite). See docs/ai.md.
 */
import type { TranslatedOffer, TranslationLanguage } from '@benefits-scanner/schema';
import type { Logger } from './contract.ts';

export interface EnrichInput {
  platformId: string;
  localId: string;
  merchantName: string;
  title: string;
  benefit: string | null;
  categories: string[];
  /** Hostnames already known from the platform itself (scraped/curated "add"). */
  knownDomains: string[];
  /** Extra hostnames seen on the platform (tracking/affiliate links etc.). */
  hints: string[];
  /** Hostnames that belong to the platform itself and must never be suggested. */
  platformHosts: string[];
}

export interface VerifiedDomain {
  hostname: string;
  includeSubdomains: boolean;
  relationship: 'merchant' | 'direct_platform_benefit';
  /** URL whose content backed the decision (normally https://<hostname>/). */
  evidenceUrl: string | null;
  checkedAt: string;
}

export interface EnrichStats {
  offers: number;
  cacheHits: number;
  llmCalls: number;
  suggested: number;
  accepted: number;
  rejected: number;
  failures: number;
  budgetExhausted: boolean;
}

export interface DomainEnricher {
  /**
   * Returns accepted (publishable) domains per localId. Offers whose enrichment failed or hit the
   * budget are absent from the map (runner then keeps previously accepted AI domains).
   * Never throws for per-offer failures.
   */
  enrich(
    inputs: EnrichInput[],
    opts: { signal: AbortSignal; log: Logger },
  ): Promise<{
    results: Map<string, VerifiedDomain[]>;
    stats: EnrichStats;
  }>;
}

export interface TranslatableItem {
  contentHash: string;
  title: string;
  benefit: string | null;
  summary: string | null;
  restrictions: string[];
  steps: string[];
  eligibility: string[];
  practical: string[];
}

export interface Translator {
  readonly model: string;
  /** Translates missing items (cache-aware). Returns entries per language keyed by contentHash. */
  translate(
    items: TranslatableItem[],
    languages: readonly TranslationLanguage[],
    opts: { signal: AbortSignal; log: Logger },
  ): Promise<{
    results: Map<TranslationLanguage, Map<string, TranslatedOffer>>;
    stats: { cached: number; translated: number; failures: number; budgetExhausted: boolean };
  }>;
}

/** Cache persistence used by AI + translation; implemented on SQLite by backend/src/db. */
export interface AiStore {
  getSuggestion(
    inputHash: string,
    promptVersion: number,
  ): { suggested: unknown; verified: unknown; model: string } | null;
  putSuggestion(row: {
    inputHash: string;
    promptVersion: number;
    model: string;
    suggested: unknown;
    verified: unknown;
  }): void;
  getDomainCheck(hostname: string, brandKey: string): { result: unknown; checkedAt: string } | null;
  putDomainCheck(hostname: string, brandKey: string, result: unknown): void;
  getTranslation(
    contentHash: string,
    language: TranslationLanguage,
    promptVersion: number,
  ): { model: string; text: unknown } | null;
  putTranslation(row: {
    contentHash: string;
    language: TranslationLanguage;
    promptVersion: number;
    model: string;
    text: unknown;
  }): void;
}
