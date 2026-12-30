import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { aiBenchmarkCommand, buildGoldenSet, KNOWN_NEGATIVES, runBenchmark } from '../src/ai/benchmark.ts';
import type { DomainChecker, DomainCheckResult } from '../src/ai/checks.ts';
import type { AiConfig, LlmClient } from '../src/ai/llm.ts';

const config: AiConfig = {
  baseUrl: 'https://gw.test/v1',
  apiKey: 'k',
  suggestModels: ['m1'],
  verifyModel: 'v',
  translateModel: 't',
  maxCalls: 100,
  maxTranslations: 100,
  temperature: null,
  maxTokens: 4000,
};

describe('buildGoldenSet', () => {
  it('tolerates missing files and returns the negatives', () => {
    const root = mkdtempSync(join(tmpdir(), 'golden-'));
    assert.deepEqual(buildGoldenSet(root), [...KNOWN_NEGATIVES]);
  });
  it('reads B@W overrides and Cera identities', () => {
    const root = mkdtempSync(join(tmpdir(), 'golden-'));
    mkdirSync(join(root, 'platforms/benefitsatwork'), { recursive: true });
    mkdirSync(join(root, 'platforms/cera'), { recursive: true });
    writeFileSync(
      join(root, 'platforms/benefitsatwork/overrides.json'),
      JSON.stringify({
        offers: [
          { offerId: 1, name: 'Garmin', domains: ['garmin.com', 'www.garmin-partner.com'], evidence: [] },
          { offerId: 2, name: 'Garmin', domains: ['garmin.com', 'garmin-partner.com'], evidence: [] },
          { offerId: 3, name: 'Suppressed', domains: [] },
        ],
      }),
    );
    writeFileSync(
      join(root, 'platforms/cera/identities.json'),
      JSON.stringify({
        identities: [{ merchant: 'DOMO', hosts: ['domo-elektro.be', 'www.domo-elektro.be'] }],
      }),
    );
    const golden = buildGoldenSet(root);
    const garmin = golden.filter((c) => c.merchantName === 'Garmin');
    assert.equal(garmin.length, 1, 'duplicate overrides collapsed');
    assert.deepEqual(garmin[0]?.expected, ['garmin.com', 'garmin-partner.com']);
    assert.deepEqual(golden.find((c) => c.merchantName === 'Suppressed')?.expected, []);
    assert.deepEqual(golden.find((c) => c.source === 'cera-identity')?.expected, ['domo-elektro.be']);
  });
});

describe('runBenchmark', () => {
  it('scores recall/precision per model and variant', async () => {
    const goldenSet = [
      {
        id: 'g1',
        source: 'benefitsatwork-override' as const,
        platformId: 'benefitsatwork',
        merchantName: 'Garmin',
        title: 'Garmin',
        benefit: null,
        categories: [],
        hints: [],
        expected: ['garmin.com'],
        forbidden: [],
      },
      ...KNOWN_NEGATIVES.slice(0, 1),
    ];
    const llmFor = (model: string): LlmClient => {
      let calls = 0;
      return {
        maxCalls: 100,
        budgetExhausted: false,
        get calls() {
          return calls;
        },
        async chatJson(req) {
          calls++;
          if (req.model === 'v')
            return { value: { verdict: 'accept', reason: '' }, model: 'v', latencyMs: 1 };
          const good = req.user.includes('Garmin');
          const domains =
            model === 'm1' ? (good ? ['garmin.com', 'garmin.be'] : []) : ['booking.com', 'evil.be'];
          return { value: { domains }, model, latencyMs: 1 };
        },
      };
    };
    const checker: DomainChecker = {
      async check(hostname): Promise<DomainCheckResult> {
        return {
          hostname,
          brandKey: 'x',
          dns: true,
          https: hostname !== 'garmin.be',
          status: 200,
          finalUrl: `https://${hostname}/`,
          redirectHost: null,
          parked: false,
          challenge: false,
          brand: true,
          page: null,
          error: null,
          checkedAt: new Date().toISOString(),
        };
      },
    };
    const { rows, markdown } = await runBenchmark({
      config,
      goldenSet,
      models: ['m1', 'm2'],
      checker,
      llmFor,
    });
    const row = (model: string, variant: string) =>
      rows.find((r) => r.model === model && r.variant === variant)?.score;
    assert.equal(row('m1', 'suggest')?.found, 1);
    assert.equal(row('m1', 'suggest')?.variants, 1);
    assert.equal(row('m1', 'full')?.suggested, 1, 'garmin.be failed https in the full pipeline');
    assert.equal(row('m2', 'suggest')?.forbiddenHits, 1);
    assert.equal(row('m2', 'full')?.forbiddenHits, 0, 'intermediaries are dropped by the pipeline');
    assert.match(markdown, /\| m1 \| suggest \| 100\.0 % \| 50\.0 % \| 100\.0 % \|/);
  });

  it('cli refuses to run without gateway env', async () => {
    assert.equal(await aiBenchmarkCommand({}, []), 2);
  });
});
