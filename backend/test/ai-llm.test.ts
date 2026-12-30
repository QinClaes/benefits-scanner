import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createLlmClient, extractJson, LlmError, loadAiConfig } from '../src/ai/llm.ts';

const config = { baseUrl: 'https://gw.test/v1', apiKey: 'secret-key', temperature: null, maxTokens: 4000 };

interface Call {
  url: string;
  body: Record<string, unknown>;
  auth: string | null;
}

function fakeFetch(responses: (Response | ((body: Record<string, unknown>) => Response))[]) {
  const calls: Call[] = [];
  const fn = (async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    calls.push({ url, body, auth: new Headers(init.headers).get('authorization') });
    const next = responses.shift();
    if (!next) throw new Error('no more responses');
    return typeof next === 'function' ? next(body) : next;
  }) as unknown as typeof fetch;
  return { fn, calls };
}

const ok = (content: unknown, finish = 'stop') =>
  new Response(JSON.stringify({ choices: [{ message: { content }, finish_reason: finish }] }), {
    status: 200,
  });
const noSleep = async () => {};
const req = { model: 'm', system: 'answer in json', user: 'hi' };

describe('loadAiConfig', () => {
  it('returns null without gateway settings', () => {
    assert.equal(loadAiConfig({}), null);
    assert.equal(loadAiConfig({ LLM_BASE_URL: 'https://x.test/v1' }), null);
    assert.equal(loadAiConfig({ LLM_BASE_URL: 'http://x.test/v1', LLM_API_KEY: 'k' }), null);
  });
  it('applies defaults', () => {
    const cfg = loadAiConfig({ LLM_BASE_URL: 'https://x.test/v1/', LLM_API_KEY: 'k' });
    assert.ok(cfg);
    assert.equal(cfg.baseUrl, 'https://x.test/v1');
    assert.deepEqual(cfg.suggestModels, ['claude-sonnet-5-5', 'gemini-3.7-flash']);
    assert.equal(cfg.verifyModel, 'claude-haiku-5-5');
    assert.equal(cfg.translateModel, 'claude-sonnet-5-5');
    assert.equal(cfg.maxCalls, 400);
    assert.equal(cfg.maxTranslations, 600);
    assert.equal(cfg.temperature, null);
    assert.ok(cfg.maxTokens >= 2000);
  });
  it('reads overrides', () => {
    const cfg = loadAiConfig({
      LLM_BASE_URL: 'https://x.test/v1',
      LLM_API_KEY: 'k',
      AI_SUGGEST_MODELS: 'a, b ,a',
      AI_VERIFY_MODEL: 'v',
      AI_TRANSLATE_MODEL: 't',
      AI_MAX_CALLS_PER_RUN: '5',
      AI_MAX_TRANSLATIONS_PER_RUN: '7',
      LLM_TEMPERATURE: '0',
      LLM_MAX_TOKENS: '100',
    });
    assert.ok(cfg);
    assert.deepEqual(cfg.suggestModels, ['a', 'b']);
    assert.equal(cfg.verifyModel, 'v');
    assert.equal(cfg.maxCalls, 5);
    assert.equal(cfg.maxTranslations, 7);
    assert.equal(cfg.temperature, 0);
    assert.equal(cfg.maxTokens, 2000);
  });
});

describe('extractJson', () => {
  it('handles fences and prose', () => {
    assert.deepEqual(extractJson('{"a":1}'), { a: 1 });
    assert.deepEqual(extractJson('```json\n{"a":2}\n```'), { a: 2 });
    assert.deepEqual(extractJson('Here you go: {"a":3} hope it helps'), { a: 3 });
    assert.throws(() => extractJson('nope'), LlmError);
  });
});

describe('createLlmClient', () => {
  it('sends the request without temperature by default', async () => {
    const { fn, calls } = fakeFetch([ok('{"x":1}')]);
    const llm = createLlmClient(config, { fetch: fn, sleep: noSleep });
    const result = await llm.chatJson(req);
    assert.deepEqual(result.value, { x: 1 });
    assert.equal(calls[0]?.url, 'https://gw.test/v1/chat/completions');
    assert.equal(calls[0]?.auth, 'Bearer secret-key');
    assert.equal('temperature' in (calls[0]?.body ?? {}), false);
    assert.deepEqual(calls[0]?.body.response_format, { type: 'json_object' });
    assert.ok(Number(calls[0]?.body.max_tokens) >= 2000);
  });

  it('drops temperature after a 400 mentioning it', async () => {
    const { fn, calls } = fakeFetch([
      new Response('{"error":"only temperature=1 is supported"}', { status: 400 }),
      ok('{"x":1}'),
      ok('{"x":2}'),
    ]);
    const llm = createLlmClient({ ...config, temperature: 0 }, { fetch: fn, sleep: noSleep });
    await llm.chatJson(req);
    assert.equal(calls[0]?.body.temperature, 0);
    assert.equal('temperature' in (calls[1]?.body ?? {}), false);
    await llm.chatJson(req);
    assert.equal('temperature' in (calls[2]?.body ?? {}), false, 'remembered per model');
    assert.equal(llm.calls, 2);
  });

  it('retries without response_format on a 400', async () => {
    const { fn, calls } = fakeFetch([new Response('bad response_format', { status: 400 }), ok('{"x":1}')]);
    const llm = createLlmClient(config, { fetch: fn, sleep: noSleep });
    await llm.chatJson(req);
    assert.equal('response_format' in (calls[1]?.body ?? {}), false);
  });

  it('retries 429/5xx with backoff and gives up after maxRetries', async () => {
    const waits: number[] = [];
    const sleep = async (ms: number) => void waits.push(ms);
    const { fn } = fakeFetch([
      new Response('', { status: 429 }),
      new Response('', { status: 502 }),
      ok('{"x":1}'),
    ]);
    const llm = createLlmClient(config, { fetch: fn, sleep });
    await llm.chatJson(req);
    assert.deepEqual(waits, [1000, 2000]);

    const failing = fakeFetch(Array.from({ length: 5 }, () => new Response('', { status: 500 })));
    const llm2 = createLlmClient(config, { fetch: failing.fn, sleep: noSleep, maxRetries: 2 });
    await assert.rejects(
      llm2.chatJson(req),
      (error: LlmError) => error.kind === 'http' && error.status === 500,
    );
    assert.equal(failing.calls.length, 3);
  });

  it('treats null content and finish_reason length as failures', async () => {
    const { fn } = fakeFetch([ok(null, 'length'), ok(null), ok('{"a":')]);
    const llm = createLlmClient(config, { fetch: fn, sleep: noSleep });
    await assert.rejects(llm.chatJson(req), (error: LlmError) => error.kind === 'empty');
    await assert.rejects(llm.chatJson(req), (error: LlmError) => error.kind === 'empty');
    await assert.rejects(llm.chatJson(req), (error: LlmError) => error.kind === 'parse');
  });

  it('enforces the call budget', async () => {
    const { fn } = fakeFetch([ok('{}'), ok('{}'), ok('{}')]);
    const llm = createLlmClient(config, { fetch: fn, sleep: noSleep, maxCalls: 2 });
    await llm.chatJson(req);
    await llm.chatJson(req);
    assert.equal(llm.budgetExhausted, false);
    await assert.rejects(llm.chatJson(req), (error: LlmError) => error.kind === 'budget');
    assert.equal(llm.budgetExhausted, true);
  });

  it('limits concurrency to 4', async () => {
    let active = 0;
    let peak = 0;
    const fn = (async () => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active--;
      return ok('{}');
    }) as unknown as typeof fetch;
    const llm = createLlmClient(config, { fetch: fn, sleep: noSleep });
    await Promise.all(Array.from({ length: 10 }, () => llm.chatJson(req)));
    assert.equal(peak, 4);
  });

  it('never puts the api key into error messages', async () => {
    const { fn } = fakeFetch([new Response('unauthorized', { status: 401 })]);
    const llm = createLlmClient(config, { fetch: fn, sleep: noSleep });
    await assert.rejects(llm.chatJson(req), (error: Error) => !error.message.includes('secret-key'));
  });
});
