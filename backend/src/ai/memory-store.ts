/** In-memory AiStore (tests, benchmark, dry runs). Same semantics as the SQLite store. */
import type { TranslationLanguage } from '@benefits-scanner/schema';
import type { AiStore } from '../ai-contract.ts';

export interface MemoryAiStore extends AiStore {
  readonly suggestions: Map<string, { suggested: unknown; verified: unknown; model: string }>;
  readonly checks: Map<string, { result: unknown; checkedAt: string }>;
  readonly translations: Map<string, { model: string; text: unknown }>;
}

export function createMemoryAiStore(now: () => Date = () => new Date()): MemoryAiStore {
  const suggestions = new Map<string, { suggested: unknown; verified: unknown; model: string }>();
  const checks = new Map<string, { result: unknown; checkedAt: string }>();
  const translations = new Map<string, { model: string; text: unknown }>();
  const clone = <T>(value: T): T => (value === undefined ? value : JSON.parse(JSON.stringify(value)));
  return {
    suggestions,
    checks,
    translations,
    getSuggestion: (inputHash, promptVersion) =>
      clone(suggestions.get(`${inputHash}|${promptVersion}`) ?? null),
    putSuggestion: (row) => void suggestions.set(`${row.inputHash}|${row.promptVersion}`, clone({ ...row })),
    getDomainCheck: (hostname, brandKey) => clone(checks.get(`${hostname}|${brandKey}`) ?? null),
    putDomainCheck: (hostname, brandKey, result) =>
      void checks.set(`${hostname}|${brandKey}`, { result: clone(result), checkedAt: now().toISOString() }),
    getTranslation: (contentHash: string, language: TranslationLanguage, promptVersion: number) =>
      clone(translations.get(`${contentHash}|${language}|${promptVersion}`) ?? null),
    putTranslation: (row) =>
      void translations.set(`${row.contentHash}|${row.language}|${row.promptVersion}`, {
        model: row.model,
        text: clone(row.text),
      }),
  };
}
