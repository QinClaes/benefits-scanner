/**
 * Package dist/chrome → dist/benefits-scanner-chrome.zip and dist/firefox → dist/benefits-scanner-firefox.xpi.
 * Only allowlisted files are included; anything else in dist/<browser> fails the run (no silent leaks).
 * Deterministic: sorted entries, fixed timestamps, own ZIP writer (deflate via node:zlib).
 */
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { crc32, deflateRawSync } from 'node:zlib';
import type { Browser } from './manifest.ts';

const ROOT = join(import.meta.dirname, '..');
const DIST = join(ROOT, 'dist');

export const ARTIFACTS: Record<Browser, string> = {
  chrome: 'benefits-scanner-chrome.zip',
  firefox: 'benefits-scanner-firefox.xpi',
};

/** Files allowed in a package (POSIX paths relative to dist/<browser>). */
export const ALLOWLIST: readonly RegExp[] = [
  /^manifest\.json$/,
  /^background\.js$/,
  /^content\/toast\.js$/,
  /^popup\/popup\.(?:html|js|css)$/,
  /^options\/options\.(?:html|js|css)$/,
  /^icons\/icon-(?:16|32|48|128)\.png$/,
  /^_locales\/(?:nl|fr|en|de)\/messages\.json$/,
  /^platforms\/[a-z][a-z0-9-]{1,40}\/logo\.(?:svg|png)$/,
];

export const REQUIRED: readonly string[] = [
  'manifest.json',
  'background.js',
  'content/toast.js',
  'popup/popup.html',
  'popup/popup.js',
  'options/options.html',
  'options/options.js',
];

export function listFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (current: string) => {
    for (const name of readdirSync(current)) {
      const full = join(current, name);
      if (statSync(full).isDirectory()) walk(full);
      else out.push(relative(dir, full).split(sep).join('/'));
    }
  };
  walk(dir);
  return out.sort();
}

export function selectFiles(files: readonly string[]): {
  included: string[];
  rejected: string[];
  missing: string[];
} {
  const included = files.filter((file) => ALLOWLIST.some((pattern) => pattern.test(file)));
  const rejected = files.filter((file) => !included.includes(file));
  const missing = REQUIRED.filter((file) => !included.includes(file));
  return { included, rejected, missing };
}

// ---------------------------------------------------------------------------------------------
// Minimal ZIP writer (PKWARE APPNOTE 6.3: local headers, central directory, EOCD; no zip64)

// 1980-01-01 00:00:00 (DOS epoch) for reproducible archives.
const DOS_TIME = 0;
const DOS_DATE = (0 << 9) | (1 << 5) | 1;

export interface ZipEntry {
  name: string;
  data: Uint8Array;
}

export function createZip(entries: readonly ZipEntry[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    const name = Buffer.from(entry.name, 'utf8');
    const raw = Buffer.from(entry.data);
    const deflated = deflateRawSync(raw, { level: 9 });
    const useDeflate = deflated.length < raw.length;
    const body = useDeflate ? deflated : raw;
    const method = useDeflate ? 8 : 0;
    const crc = crc32(raw) >>> 0;
    if (offset > 0xffffffff || body.length > 0xffffffff)
      throw new Error('Archive too large (zip64 unsupported)');

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, name, body);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x031e, 4); // made by: UNIX, 3.0
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30); // extra
    central.writeUInt16LE(0, 32); // comment
    central.writeUInt16LE(0, 34); // disk
    central.writeUInt16LE(0, 36); // internal attrs
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38); // -rw-r--r--
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);

    offset += local.length + name.length + body.length;
  }
  const centralSize = centrals.reduce((sum, b) => sum + b.length, 0);
  const count = centrals.length / 2;
  if (count > 0xffff) throw new Error('Too many entries (zip64 unsupported)');
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(count, 8);
  end.writeUInt16LE(count, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, ...centrals, end]);
}

export function packageBrowser(browser: Browser, dist = DIST): { file: string; entries: string[] } {
  const dir = join(dist, browser);
  const { included, rejected, missing } = selectFiles(listFiles(dir));
  if (rejected.length)
    throw new Error(`dist/${browser} contains files outside the allowlist:\n  ${rejected.join('\n  ')}`);
  if (missing.length)
    throw new Error(`dist/${browser} is missing required files:\n  ${missing.join('\n  ')}`);
  const zip = createZip(included.map((name) => ({ name, data: readFileSync(join(dir, name)) })));
  const file = join(dist, ARTIFACTS[browser]);
  writeFileSync(file, zip);
  return { file, entries: included };
}

if (import.meta.main) {
  try {
    for (const browser of ['chrome', 'firefox'] as const) {
      const { file, entries } = packageBrowser(browser);
      console.log(`${relative(ROOT, file)} (${entries.length} files, ${statSync(file).size} bytes)`);
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
