import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { validateIndex } from '@benefits-scanner/schema';
import { ADAPTER_IDS } from '../src/adapters.ts';
import { main, parseArgs } from '../src/cli.ts';
import { parseDotEnv } from '../src/env.ts';
import { createLogger, REDACTED, redact } from '../src/log.ts';
import { loadDescriptors } from '../src/platforms.ts';

test('log redacts sensitive keys recursively', () => {
  const lines: string[] = [];
  const log = createLogger({ write: (line) => lines.push(line), now: () => new Date(0) }).child({
    platform: 'cera',
  });
  log.info('hello', {
    password: 'p',
    nested: { apiKey: 'k', Authorization: 'Bearer x', ok: 1, list: [{ cookie: 'c' }] },
    sourceKey: 'catalog',
    error: new Error('boom'),
  });
  log.debug('dropped');
  assert.equal(lines.length, 1);
  assert.deepEqual(JSON.parse(lines[0] ?? ''), {
    ts: '1970-01-01T00:00:00.000Z',
    level: 'info',
    msg: 'hello',
    platform: 'cera',
    password: REDACTED,
    nested: { apiKey: REDACTED, Authorization: REDACTED, ok: 1, list: [{ cookie: REDACTED }] },
    sourceKey: 'catalog',
    error: { name: 'Error', message: 'boom' },
  });
  assert.deepEqual(redact({ SECRET_TOKEN: 'x' }), { SECRET_TOKEN: REDACTED });
});

test('parseDotEnv', () => {
  assert.deepEqual(
    parseDotEnv('# c\nA=1\nexport B = "two words"\nC=\'x # y\'\nD=v # comment\nbad line\n1X=no\nE="a\\nb"'),
    { A: '1', B: 'two words', C: 'x # y', D: 'v', E: 'a\nb' },
  );
});

test('parseArgs', () => {
  const parsed = parseArgs(['run', '--platform=cera', '--force', 'x']);
  assert.equal(parsed.command, 'run');
  assert.equal(parsed.flags.get('platform'), 'cera');
  assert.equal(parsed.flags.get('force'), true);
  assert.deepEqual(parsed.positional, ['x']);
});

test('cli: migrate, publish --all, status, export-feeds, usage errors', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'bs-cli-'));
  const printed: string[] = [];
  const io = {
    env: { DATA_DIR: './data', UPLOAD: 'none' },
    cwd,
    log: createLogger({ write: () => {} }),
    print: (line: string) => printed.push(line),
    now: () => new Date('2026-12-30T10:00:00Z'),
  };
  assert.equal(await main(['migrate'], io), 0);
  assert.equal(await main(['migrate', '--recover'], io), 0);
  assert.equal(await main(['publish', '--all'], io), 0);
  validateIndex(JSON.parse(readFileSync(join(cwd, 'data/feeds/v2/index.json'), 'utf8')));
  assert.equal(await main(['status'], io), 0);
  for (const descriptor of loadDescriptors()) {
    const suffix = ADAPTER_IDS.has(descriptor.id) ? '' : ' (no adapter)';
    assert.ok(
      printed.some(
        (line) => line.startsWith(`${descriptor.id}${suffix}`) && (suffix || !line.includes('(no adapter)')),
      ),
    );
  }
  assert.equal(await main(['export-feeds', '--out=exp'], io), 0);
  validateIndex(JSON.parse(readFileSync(join(cwd, 'exp/v2/index.json'), 'utf8')));
  assert.equal(await main(['run'], io), 2);
  assert.equal(await main(['run', '--platform=cera', '--bogus'], io), 2);
  assert.equal(await main(['nope'], io), 2);
  assert.equal(
    await main(['publish', '--all'], { ...io, env: { ...io.env, UPLOAD: 'r2' } }).catch(() => 1),
    1,
  );
});
