import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { type AiConfig, type ChatRequest, type LlmClient, LlmError } from '../src/ai/llm.ts';
import { createMemoryAiStore } from '../src/ai/memory-store.ts';
import type { TranslatableItem } from '../src/ai-contract.ts';
import type { Logger } from '../src/contract.ts';
import {
  checkTranslatedText,
  createTranslator,
  TRANSLATION_PROMPT_VERSION,
  validateTranslation,
} from '../src/translate/index.ts';

const config: AiConfig = {
  baseUrl: 'https://gw.test/v1',
  apiKey: 'k',
  suggestModels: ['s'],
  verifyModel: 'v',
  translateModel: 'tr',
  maxCalls: 100,
  maxTranslations: 100,
  temperature: null,
  maxTokens: 4000,
};
const log: Logger = { debug() {}, info() {}, warn() {}, error() {} };
const signal = new AbortController().signal;

const item = (overrides: Partial<TranslatableItem> = {}): TranslatableItem => ({
  contentHash: 'a'.repeat(64),
  title: '20% korting op schoenen',
  benefit: 'Tot € 1.000 korting',
  summary: null,
  restrictions: ['Geldig tot 31/12/2026'],
  steps: [],
  eligibility: [],
  practical: [],
  ...overrides,
});

const good = {
  title: '20% de réduction sur les chaussures',
  benefit: "Jusqu'à 1.000 € de réduction",
  restrictions: ["Valable jusqu'au 31/12/2026"],
};

function fakeLlm(
  answer: (req: ChatRequest) => unknown,
  maxCalls = 100,
): LlmClient & { requests: ChatRequest[] } {
  let calls = 0;
  let exhausted = false;
  const requests: ChatRequest[] = [];
  return {
    requests,
    maxCalls,
    get calls() {
      return calls;
    },
    get budgetExhausted() {
      return exhausted;
    },
    async chatJson(req) {
      if (calls >= maxCalls) {
        exhausted = true;
        throw new LlmError('budget', 'used up');
      }
      calls++;
      requests.push(req);
      const value = answer(req);
      if (value instanceof Error) throw value;
      return { value, model: req.model, latencyMs: 1 };
    },
  };
}

describe('validateTranslation', () => {
  it('accepts a faithful translation and omits null/empty source fields', () => {
    const result = validateTranslation(item(), good);
    assert.ok(result.ok);
    assert.deepEqual(result.offer, { contentHash: 'a'.repeat(64), ...good });
    assert.equal('summary' in result.offer, false);
    assert.equal('steps' in result.offer, false);
  });
  it('rejects key mismatches', () => {
    assert.deepEqual(validateTranslation(item(), { title: good.title, benefit: good.benefit }), {
      ok: false,
      error: 'keys mismatch',
    });
    assert.equal(validateTranslation(item(), { ...good, summary: 'extra' }).ok, false);
    assert.equal(validateTranslation(item(), 'text').ok, false);
  });
  it('accepts 24-hour clock notations of the same time', () => {
    assert.equal(
      checkTranslatedText('Vrijdag 19 uur en 10.30 uur', 'Freitag 19:00 Uhr und 10:30 Uhr', 200),
      null,
    );
    assert.equal(checkTranslatedText('om 19 uur', 'à 19h00', 200), null);
    assert.equal(checkTranslatedText('om 19 uur', 'at 7 p.m.', 200), 'digits changed');
  });
  it('rejects changed digits', () => {
    const result = validateTranslation(item(), { ...good, title: '25% de réduction sur les chaussures' });
    assert.deepEqual(result, { ok: false, error: 'title: digits changed' });
    assert.equal(
      validateTranslation(item(), { ...good, restrictions: ["Valable jusqu'au 31/12/2027"] }).ok,
      false,
    );
  });
  it('tolerates separator changes in amounts', () => {
    assert.equal(checkTranslatedText('Tot € 1.000,50', 'Up to €1,000.50', 300), null);
  });
  it('rejects injected urls', () => {
    const result = validateTranslation(item(), {
      ...good,
      benefit: "Jusqu'à 1.000 € sur https://evil.example/x",
    });
    assert.equal(result.ok, false);
    assert.equal(checkTranslatedText('Zie korting', 'Voir evil-shop.com', 300), 'url added');
    assert.equal(checkTranslatedText('Ga naar brand.be', 'Allez sur brand.be', 300), null);
  });
  it('rejects array length changes, empty strings and overlong output', () => {
    assert.equal(validateTranslation(item(), { ...good, restrictions: [] }).ok, false);
    assert.equal(validateTranslation(item(), { ...good, title: ' ' }).ok, false);
    assert.equal(checkTranslatedText('kort', 'x'.repeat(100), 300), 'too long');
  });
});

describe('createTranslator', () => {
  it('translates per language, caches and reuses', async () => {
    const store = createMemoryAiStore();
    const llm = fakeLlm(() => good);
    const translator = createTranslator(config, store, { llm });
    assert.equal(translator.model, 'tr');
    const first = await translator.translate([item(), item()], ['fr', 'en'], { signal, log });
    assert.equal(llm.calls, 2, 'deduplicated by contentHash, one call per language');
    assert.equal(first.stats.translated, 2);
    assert.deepEqual(first.results.get('fr')?.get('a'.repeat(64))?.title, good.title);
    assert.ok(store.getTranslation('a'.repeat(64), 'fr', TRANSLATION_PROMPT_VERSION));
    assert.match(llm.requests[0]?.system ?? '', /json/);
    assert.match(llm.requests[0]?.user ?? '', /<<<SOURCE_TEXT/);

    const llm2 = fakeLlm(() => new Error('must not be called'));
    const second = await createTranslator(config, store, { llm: llm2 }).translate([item()], ['fr', 'en'], {
      signal,
      log,
    });
    assert.equal(llm2.calls, 0);
    assert.equal(second.stats.cached, 2);
    assert.equal(second.results.get('en')?.size, 1);
  });

  it('does not store rejected translations', async () => {
    const store = createMemoryAiStore();
    const llm = fakeLlm(() => ({ ...good, title: '30% de réduction' }));
    const { results, stats } = await createTranslator(config, store, { llm }).translate([item()], ['fr'], {
      signal,
      log,
    });
    assert.equal(stats.failures, 1);
    assert.equal(results.get('fr')?.size, 0);
    assert.equal(store.translations.size, 0);
  });

  it('stops at the budget', async () => {
    const store = createMemoryAiStore();
    const llm = fakeLlm(() => good, 1);
    const items = ['b', 'c', 'd'].map((c) => item({ contentHash: c.repeat(64) }));
    const { stats } = await createTranslator(config, store, { llm }).translate(items, ['de'], {
      signal,
      log,
    });
    assert.equal(stats.translated, 1);
    assert.equal(stats.budgetExhausted, true);
    assert.equal(stats.failures, 0);
  });
});
