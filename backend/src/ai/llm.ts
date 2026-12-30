/**
 * Minimal OpenAI-compatible chat-completions client for the LLM gateway (docs/ai.md § Gateway).
 * JSON-only: every call asks for a json object and returns the parsed value or throws LlmError.
 */
import type { Logger } from '../contract.ts';

export const KNOWN_MODELS: readonly string[] = Object.freeze([
  'claude-haiku-5-5',
  'claude-sonnet-5-5',
  'claude-opus-5-5',
  'gemini-3.7-flash',
  'gemini-3.6-flash',
  'gpt-6.1-terra',
  'gpt-6.2-sol',
  'gpt-6-luna',
]);
export const DEFAULT_SUGGEST_MODELS: readonly string[] = Object.freeze([
  'claude-sonnet-5-5',
  'gemini-3.7-flash',
]);
export const DEFAULT_VERIFY_MODEL = 'claude-haiku-5-5';
export const DEFAULT_TRANSLATE_MODEL = 'claude-sonnet-5-5';
export const DEFAULT_MAX_CALLS = 400;
export const DEFAULT_MAX_TRANSLATIONS = 600;
export const DEFAULT_MAX_TOKENS = 4000;
const MIN_MAX_TOKENS = 2000;

export interface AiConfig {
  baseUrl: string;
  apiKey: string;
  suggestModels: string[];
  verifyModel: string;
  translateModel: string;
  /** Domain-enrichment call budget per run (AI_MAX_CALLS_PER_RUN). */
  maxCalls: number;
  /** Translation call budget per run (AI_MAX_TRANSLATIONS_PER_RUN). */
  maxTranslations: number;
  /** Sent only when set (LLM_TEMPERATURE); several gateway models reject anything but the default. */
  temperature: number | null;
  /** max_tokens per call (LLM_MAX_TOKENS, ≥ 2000: reasoning models spend tokens before answering). */
  maxTokens: number;
}

type Env = Readonly<Record<string, string | undefined>>;

const positiveInt = (value: string | undefined, fallback: number): number => {
  if (value === undefined || value.trim() === '') return fallback;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback;
};

const modelList = (value: string | undefined): string[] =>
  (value ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => /^[A-Za-z0-9._:/@-]{1,120}$/.test(entry));

const safeBaseUrl = (value: string | undefined): string | null => {
  if (!value) return null;
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return null;
  }
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) return null;
  if (url.username || url.password || url.search || url.hash) return null;
  return url.href.replace(/\/+$/, '');
};

/** Reads the AI configuration from env; null when the gateway is not configured (AI is then skipped). */
export function loadAiConfig(env: Env): AiConfig | null {
  const baseUrl = safeBaseUrl(env.LLM_BASE_URL);
  const apiKey = env.LLM_API_KEY?.trim();
  if (!baseUrl || !apiKey) return null;
  const suggestModels = modelList(env.AI_SUGGEST_MODELS);
  const verifyModel = modelList(env.AI_VERIFY_MODEL)[0] ?? DEFAULT_VERIFY_MODEL;
  const translateModel = modelList(env.AI_TRANSLATE_MODEL)[0] ?? DEFAULT_TRANSLATE_MODEL;
  const temperatureRaw = env.LLM_TEMPERATURE?.trim();
  const temperature = temperatureRaw ? Number(temperatureRaw) : Number.NaN;
  return {
    baseUrl,
    apiKey,
    suggestModels: suggestModels.length > 0 ? [...new Set(suggestModels)] : [...DEFAULT_SUGGEST_MODELS],
    verifyModel,
    translateModel,
    maxCalls: positiveInt(env.AI_MAX_CALLS_PER_RUN, DEFAULT_MAX_CALLS),
    maxTranslations: positiveInt(env.AI_MAX_TRANSLATIONS_PER_RUN, DEFAULT_MAX_TRANSLATIONS),
    temperature: Number.isFinite(temperature) && temperature >= 0 && temperature <= 2 ? temperature : null,
    maxTokens: Math.max(MIN_MAX_TOKENS, positiveInt(env.LLM_MAX_TOKENS, DEFAULT_MAX_TOKENS)),
  };
}

// ---------------------------------------------------------------------------------------------
// Concurrency helpers

export interface Semaphore {
  run<T>(fn: () => Promise<T>): Promise<T>;
}

export function createSemaphore(limit: number): Semaphore {
  let active = 0;
  const waiting: (() => void)[] = [];
  return {
    async run(fn) {
      if (active >= limit) await new Promise<void>((resolve) => waiting.push(resolve));
      active++;
      try {
        return await fn();
      } finally {
        active--;
        waiting.shift()?.();
      }
    },
  };
}

/** Runs `fn` over `items` with at most `limit` in flight; results keep input order. */
export async function mapPool<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index] as T, index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

// ---------------------------------------------------------------------------------------------
// JSON extraction

/** Parses a model answer as JSON: tolerates code fences and prose around one top-level object. */
export function extractJson(text: string): unknown {
  const trimmed = text.trim().replace(/^\uFEFF/, '');
  const candidates: string[] = [trimmed];
  const fenced = /```(?:json|JSON)?\s*([\s\S]*?)```/.exec(trimmed);
  if (fenced?.[1]) candidates.push(fenced[1].trim());
  const first = trimmed.indexOf('{');
  const last = trimmed.lastIndexOf('}');
  if (first >= 0 && last > first) candidates.push(trimmed.slice(first, last + 1));
  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate);
    } catch {
      // try the next shape
    }
  }
  throw new LlmError('parse', 'model answer is not valid JSON');
}

// ---------------------------------------------------------------------------------------------
// Client

export type LlmErrorKind = 'budget' | 'http' | 'timeout' | 'network' | 'empty' | 'parse' | 'aborted';

export class LlmError extends Error {
  readonly kind: LlmErrorKind;
  readonly status: number | null;
  constructor(kind: LlmErrorKind, message: string, status: number | null = null) {
    super(`${kind}: ${message}`);
    this.name = 'LlmError';
    this.kind = kind;
    this.status = status;
  }
}

export interface ChatRequest {
  model: string;
  system: string;
  user: string;
  maxTokens?: number;
  signal?: AbortSignal;
}

export interface ChatResult {
  value: unknown;
  model: string;
  latencyMs: number;
}

export interface LlmClient {
  /** One logical call (counts once against the budget, even when retried). Throws LlmError. */
  chatJson(req: ChatRequest): Promise<ChatResult>;
  readonly calls: number;
  readonly maxCalls: number;
  /** True once a call was refused because the budget was used up. */
  readonly budgetExhausted: boolean;
}

export interface LlmClientOptions {
  maxCalls?: number;
  concurrency?: number;
  fetch?: typeof fetch;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  timeoutMs?: number;
  maxRetries?: number;
  log?: Logger;
}

const defaultSleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });

const snippet = (text: string): string => text.replace(/\s+/g, ' ').slice(0, 300);

const retryAfterMs = (header: string | null): number | null => {
  if (!header) return null;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 30_000);
  const date = Date.parse(header);
  return Number.isFinite(date) ? Math.min(Math.max(date - Date.now(), 0), 30_000) : null;
};

const contentText = (content: unknown): string | null => {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts = content
      .map((part) =>
        part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string'
          ? (part as { text: string }).text
          : '',
      )
      .join('');
    return parts || null;
  }
  return null;
};

export function createLlmClient(
  config: Pick<AiConfig, 'baseUrl' | 'apiKey' | 'temperature' | 'maxTokens'>,
  options: LlmClientOptions = {},
): LlmClient {
  const doFetch = options.fetch ?? globalThis.fetch;
  const sleep = options.sleep ?? defaultSleep;
  const timeoutMs = options.timeoutMs ?? 60_000;
  const maxRetries = options.maxRetries ?? 3;
  const maxCalls = options.maxCalls ?? DEFAULT_MAX_CALLS;
  const semaphore = createSemaphore(options.concurrency ?? 4);
  const endpoint = `${config.baseUrl}/chat/completions`;
  /** Per-model capabilities learnt from 400 responses during this process. */
  const quirks = new Map<string, { noTemperature: boolean; noResponseFormat: boolean }>();
  let calls = 0;
  let exhausted = false;

  const send = async (
    body: Record<string, unknown>,
    signal: AbortSignal | undefined,
  ): Promise<{ status: number; text: string }> => {
    for (let attempt = 0; ; attempt++) {
      if (signal?.aborted) throw new LlmError('aborted', 'run aborted');
      let waitMs = 1000 * 2 ** attempt;
      let failure: LlmError;
      try {
        const result = await semaphore.run(async () => {
          const timeout = AbortSignal.timeout(timeoutMs);
          const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
          try {
            const response = await doFetch(endpoint, {
              method: 'POST',
              headers: {
                authorization: `Bearer ${config.apiKey}`,
                'content-type': 'application/json',
                accept: 'application/json',
              },
              body: JSON.stringify(body),
              signal: combined,
            });
            const text = await response.text();
            return { status: response.status, text, retryAfter: response.headers.get('retry-after') };
          } catch (error) {
            if (signal?.aborted) throw new LlmError('aborted', 'run aborted');
            if (timeout.aborted) throw new LlmError('timeout', `no answer within ${timeoutMs} ms`);
            throw new LlmError('network', error instanceof Error ? error.message : String(error));
          }
        });
        const retriable = result.status === 408 || result.status === 429 || result.status >= 500;
        if (!retriable) return result;
        failure = new LlmError('http', `HTTP ${result.status}: ${snippet(result.text)}`, result.status);
        waitMs = retryAfterMs(result.retryAfter) ?? waitMs;
      } catch (error) {
        if (!(error instanceof LlmError) || error.kind !== 'network') throw error;
        failure = error;
      }
      if (attempt >= maxRetries) throw failure;
      options.log?.debug('llm retry', { model: body.model, attempt: attempt + 1, reason: failure.message });
      await sleep(waitMs, signal);
    }
  };

  return {
    get calls() {
      return calls;
    },
    get budgetExhausted() {
      return exhausted;
    },
    maxCalls,
    async chatJson(req) {
      if (req.signal?.aborted) throw new LlmError('aborted', 'run aborted');
      if (calls >= maxCalls) {
        exhausted = true;
        throw new LlmError('budget', `call budget of ${maxCalls} used up`);
      }
      calls++;
      const quirk = quirks.get(req.model) ?? { noTemperature: false, noResponseFormat: false };
      quirks.set(req.model, quirk);
      const started = performance.now();
      let withTemperature = config.temperature !== null && !quirk.noTemperature;
      let withFormat = !quirk.noResponseFormat;
      for (let adjustments = 0; ; adjustments++) {
        const body: Record<string, unknown> = {
          model: req.model,
          messages: [
            { role: 'system', content: req.system },
            { role: 'user', content: req.user },
          ],
          max_tokens: Math.max(MIN_MAX_TOKENS, req.maxTokens ?? config.maxTokens),
        };
        if (withTemperature) body.temperature = config.temperature;
        if (withFormat) body.response_format = { type: 'json_object' };
        const { status, text } = await send(body, req.signal);
        if (status === 400 && adjustments < 2) {
          if (withTemperature && /temperature/i.test(text)) {
            withTemperature = false;
            quirk.noTemperature = true;
            continue;
          }
          if (withFormat) {
            withFormat = false;
            continue;
          }
        }
        if (status < 200 || status >= 300) {
          throw new LlmError('http', `HTTP ${status}: ${snippet(text)}`, status);
        }
        if (!withFormat) quirk.noResponseFormat = true;
        let envelope: unknown;
        try {
          envelope = JSON.parse(text);
        } catch {
          throw new LlmError('parse', 'gateway response is not JSON');
        }
        const choice = (
          envelope as { choices?: { message?: { content?: unknown }; finish_reason?: unknown }[] }
        )?.choices?.[0];
        const content = contentText(choice?.message?.content);
        if (choice?.finish_reason === 'length')
          throw new LlmError('empty', 'answer truncated (finish_reason length)');
        if (content === null || content.trim() === '') throw new LlmError('empty', 'answer has no content');
        return {
          value: extractJson(content),
          model: req.model,
          latencyMs: Math.round(performance.now() - started),
        };
      }
    },
  };
}
