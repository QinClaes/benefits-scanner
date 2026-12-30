/**
 * Import boundary check (run in CI via `npm run check:boundaries`).
 *
 * - `extension/**` and `platforms/<id>/client.ts` must not import Node builtins, platform ingest code
 *   or the backend.
 * - `packages/schema/src` and `packages/matching/src` must not import Node builtins (browser + Node safe).
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { dirname, join, relative, resolve, sep } from 'node:path';

export interface Violation {
  file: string;
  line: number;
  specifier: string;
  reason: string;
}

const SOURCE_EXTENSIONS = /\.(?:[cm]?[jt]s|tsx|jsx)$/;
const SKIP_DIRS = new Set(['node_modules', 'dist', '.git', 'coverage']);
const BUILTINS = new Set(builtinModules.filter((name) => !name.startsWith('_')));

const IMPORT_PATTERNS = [
  // import x from '…' / import '…' / import type { x } from '…'
  /\bimport\s+(?:type\s+)?(?:[\w*{}\s,$]+?\s+from\s+)?['"]([^'"]+)['"]/g,
  // export { x } from '…' / export * from '…'
  /\bexport\s+(?:type\s+)?(?:\*(?:\s+as\s+[\w$]+)?|\{[^}]*\})\s+from\s+['"]([^'"]+)['"]/g,
  // import('…')
  /\bimport\s*\(\s*['"`]([^'"`]+)['"`]\s*[),]/g,
  // require('…')
  /\brequire\s*\(\s*['"`]([^'"`]+)['"`]\s*\)/g,
];

function walk(dir: string, out: string[] = []): string[] {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of entries) {
    if (SKIP_DIRS.has(name)) continue;
    const full = join(dir, name);
    const stats = statSync(full);
    if (stats.isDirectory()) walk(full, out);
    else if (SOURCE_EXTENSIONS.test(name)) out.push(full);
  }
  return out;
}

function stripComments(source: string): string {
  // Keep line numbers stable: replace comment bodies with spaces, preserve newlines.
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, ' '))
    .replace(
      /(^|[^:'"`\\])\/\/[^\n]*/g,
      (match, prefix: string) => prefix + ' '.repeat(match.length - prefix.length),
    );
}

export function importsOf(source: string): { specifier: string; line: number }[] {
  const code = stripComments(source);
  const found: { specifier: string; line: number; index: number }[] = [];
  for (const pattern of IMPORT_PATTERNS) {
    for (const match of code.matchAll(pattern)) {
      const specifier = match[1];
      if (!specifier) continue;
      const index = match.index ?? 0;
      if (found.some((entry) => entry.index === index)) continue;
      found.push({ specifier, line: code.slice(0, index).split('\n').length, index });
    }
  }
  return found.sort((a, b) => a.index - b.index).map(({ specifier, line }) => ({ specifier, line }));
}

export function isNodeBuiltin(specifier: string): boolean {
  if (specifier.startsWith('node:')) return true;
  return BUILTINS.has(specifier) || BUILTINS.has(specifier.split('/')[0] ?? '');
}

const toPosix = (path: string) => path.split(sep).join('/');

/** Repo-relative POSIX target of a relative import, or null for bare specifiers. */
function resolveRelative(root: string, file: string, specifier: string): string | null {
  if (!specifier.startsWith('.') && !specifier.startsWith('/')) return null;
  const target = specifier.startsWith('/') ? join(root, specifier) : resolve(dirname(file), specifier);
  return toPosix(relative(root, target));
}

function forbiddenForClient(root: string, file: string, specifier: string): string | null {
  if (isNodeBuiltin(specifier)) return 'Node builtin';
  if (specifier === '@benefits-scanner/backend' || specifier.startsWith('@benefits-scanner/backend/')) {
    return 'backend package';
  }
  if (/^@benefits-scanner\/platform-[^/]+\/ingest(?:\/|$)/.test(specifier)) return 'platform ingest code';
  const target = resolveRelative(root, file, specifier);
  if (target !== null) {
    if (target === 'backend' || target.startsWith('backend/')) return 'backend code';
    if (/^platforms\/[^/]+\/ingest(?:\/|\.|$)/.test(target)) return 'platform ingest code';
  }
  return null;
}

function check(
  root: string,
  files: string[],
  rule: (file: string, specifier: string) => string | null,
  out: Violation[],
): void {
  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    for (const { specifier, line } of importsOf(source)) {
      const reason = rule(file, specifier);
      if (reason) out.push({ file: toPosix(relative(root, file)), line, specifier, reason });
    }
  }
}

export function checkBoundaries(root: string): Violation[] {
  const violations: Violation[] = [];
  const clientFiles = walk(join(root, 'extension'));
  const platformsDir = join(root, 'platforms');
  let platforms: string[] = [];
  try {
    platforms = readdirSync(platformsDir).filter((name) => statSync(join(platformsDir, name)).isDirectory());
  } catch {
    platforms = [];
  }
  for (const platform of platforms) {
    for (const name of ['client.ts', 'client.js']) {
      const file = join(platformsDir, platform, name);
      try {
        if (statSync(file).isFile()) clientFiles.push(file);
      } catch {
        // no client adapter for this platform
      }
    }
    const clientDir = join(platformsDir, platform, 'client');
    clientFiles.push(...walk(clientDir));
  }
  // Tests and build scripts run under Node; only shipped client code is restricted.
  const shipped = clientFiles.filter((file) => {
    const rel = toPosix(relative(root, file));
    return !/(?:^|\/)(?:test|scripts)\//.test(rel) && !/\.test\.[cm]?[jt]s$/.test(rel);
  });
  check(root, shipped, (file, specifier) => forbiddenForClient(root, file, specifier), violations);

  const sharedFiles = [
    ...walk(join(root, 'packages', 'schema', 'src')),
    ...walk(join(root, 'packages', 'matching', 'src')),
  ];
  check(
    root,
    sharedFiles,
    (_file, specifier) => (isNodeBuiltin(specifier) ? 'Node builtin in shared package' : null),
    violations,
  );
  return violations;
}

if (import.meta.main) {
  const root = resolve(process.argv[2] ?? join(import.meta.dirname, '..'));
  const violations = checkBoundaries(root);
  if (violations.length) {
    console.error(`Boundary check failed (${violations.length}):`);
    for (const v of violations) console.error(`  ${v.file}:${v.line}  ${v.specifier}  (${v.reason})`);
    process.exit(1);
  }
  console.log('Boundary check passed.');
}
