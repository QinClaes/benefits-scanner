import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { checkBoundaries, importsOf, isNodeBuiltin } from './check-boundaries.ts';

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'boundaries-'));
  roots.push(root);
  for (const [path, content] of Object.entries(files)) {
    const full = join(root, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return root;
}

describe('importsOf', () => {
  it('finds static, re-export, type, side-effect, dynamic and require imports', () => {
    const source = [
      "import a from './a.ts';",
      "import type { B } from './b.ts';",
      "import './side.ts';",
      "import {\n  c,\n  d,\n} from './cd.ts';",
      "export { e } from './e.ts';",
      "export * from './f.ts';",
      "export * as g from './g.ts';",
      "const h = await import('./h.ts');",
      "const i = require('./i.js');",
    ].join('\n');
    assert.deepEqual(
      importsOf(source).map((entry) => entry.specifier),
      ['./a.ts', './b.ts', './side.ts', './cd.ts', './e.ts', './f.ts', './g.ts', './h.ts', './i.js'],
    );
  });

  it('reports line numbers and ignores comments', () => {
    const source =
      "// import x from 'node:fs';\n/* import('node:os') */\nconst url = 'https://x.be';\nimport y from 'node:path';";
    assert.deepEqual(importsOf(source), [{ specifier: 'node:path', line: 4 }]);
  });
});

describe('isNodeBuiltin', () => {
  it('detects node: and bare builtins including subpaths', () => {
    for (const specifier of [
      'node:fs',
      'node:test',
      'fs',
      'path',
      'crypto',
      'fs/promises',
      'child_process',
    ]) {
      assert.equal(isNodeBuiltin(specifier), true, specifier);
    }
    for (const specifier of ['@benefits-scanner/schema', './fs.ts', 'parse5', 'fsevents']) {
      assert.equal(isNodeBuiltin(specifier), false, specifier);
    }
  });
});

describe('checkBoundaries', () => {
  it('passes a clean tree', () => {
    const root = fixture({
      'extension/src/background/sync.ts': "import { parseFeed } from '@benefits-scanner/schema';\n",
      'extension/src/popup/popup.ts':
        "import { x } from '../shared/x.ts';\nimport { c } from '../../../platforms/cera/client.ts';\n",
      'extension/test/sync.test.ts': "import assert from 'node:assert/strict';\n",
      'extension/scripts/build.ts': "import { build } from 'esbuild';\nimport fs from 'node:fs';\n",
      'platforms/cera/client.ts': "import { safeHttpsUrl } from '@benefits-scanner/schema';\n",
      'platforms/cera/ingest/run.ts':
        "import { readFile } from 'node:fs/promises';\nimport '../../../backend/src/http.ts';\n",
      'packages/schema/src/index.ts': "export * from './types.ts';\n",
      'packages/schema/test/x.test.ts': "import { createHash } from 'node:crypto';\n",
      'backend/src/cli.ts': "import { argv } from 'node:process';\n",
    });
    assert.deepEqual(checkBoundaries(root), []);
  });

  it('flags Node builtins, backend and ingest imports from client code', () => {
    const root = fixture({
      'extension/src/a.ts': [
        "import fs from 'node:fs';",
        "import path from 'path';",
        "import { run } from '@benefits-scanner/backend';",
        "import { contract } from '@benefits-scanner/backend/contract';",
        "export { x } from '../../backend/src/x.ts';",
        "const m = await import('../../platforms/cera/ingest/catalogue.ts');",
        "import { p } from '@benefits-scanner/platform-cera/ingest/pipeline';",
      ].join('\n'),
      'platforms/benefitsatwork/client.ts':
        "import { scrape } from './ingest/scraper.ts';\nimport os from 'os';\n",
    });
    const found = checkBoundaries(root).map((v) => `${v.file}:${v.line} ${v.specifier}`);
    assert.deepEqual(found, [
      'extension/src/a.ts:1 node:fs',
      'extension/src/a.ts:2 path',
      'extension/src/a.ts:3 @benefits-scanner/backend',
      'extension/src/a.ts:4 @benefits-scanner/backend/contract',
      'extension/src/a.ts:5 ../../backend/src/x.ts',
      'extension/src/a.ts:6 ../../platforms/cera/ingest/catalogue.ts',
      'extension/src/a.ts:7 @benefits-scanner/platform-cera/ingest/pipeline',
      'platforms/benefitsatwork/client.ts:1 ./ingest/scraper.ts',
      'platforms/benefitsatwork/client.ts:2 os',
    ]);
  });

  it('flags Node builtins in the shared schema and matching sources', () => {
    const root = fixture({
      'packages/schema/src/hash.ts': "import { createHash } from 'node:crypto';\n",
      'packages/matching/src/x.ts': "const { domainToASCII } = await import('url');\n",
      'packages/other/src/y.ts': "import fs from 'node:fs';\n",
    });
    const found = checkBoundaries(root).map((v) => [v.file, v.specifier, v.reason]);
    assert.deepEqual(found, [
      ['packages/schema/src/hash.ts', 'node:crypto', 'Node builtin in shared package'],
      ['packages/matching/src/x.ts', 'url', 'Node builtin in shared package'],
    ]);
  });
});
