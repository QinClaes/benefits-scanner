import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { inflateRawSync } from 'node:zlib';
import { parseArgs } from '../../scripts/build.ts';
import {
  BROWSER_SPECIFIC_KEYS,
  buildManifest,
  PINNED_FEED_ORIGIN,
  readChromeKey,
} from '../../scripts/manifest.ts';
import { createZip, packageBrowser, selectFiles } from '../../scripts/package.ts';

const opts = { version: '1.2.3', feedOrigin: PINNED_FEED_ORIGIN, chromeKey: 'QUJD' };

describe('manifest', () => {
  const chrome = buildManifest('chrome', opts);
  const firefox = buildManifest('firefox', opts);

  it('is identical across browsers except for browser-specific keys', () => {
    const strip = (m: Record<string, unknown>) =>
      Object.fromEntries(Object.entries(m).filter(([key]) => !BROWSER_SPECIFIC_KEYS.includes(key)));
    assert.deepEqual(strip(chrome), strip(firefox));
  });

  it('has the expected common shape', () => {
    assert.equal(chrome.manifest_version, 3);
    assert.equal(chrome.name, '__MSG_extName__');
    assert.equal(chrome.description, '__MSG_extDescription__');
    assert.equal(chrome.default_locale, 'en');
    assert.equal(chrome.version, '1.2.3');
    assert.deepEqual(chrome.permissions, ['storage', 'unlimitedStorage', 'alarms', 'tabs', 'scripting']);
    assert.deepEqual(chrome.host_permissions, ['https://feeds.qinclaes.dev/*']);
    assert.deepEqual(chrome.optional_host_permissions, ['https://*/*', 'http://*/*']);
    assert.deepEqual(chrome.options_ui, { page: 'options/options.html', open_in_tab: true });
    assert.equal((chrome.action as { default_popup: string }).default_popup, 'popup/popup.html');
    const csp = (chrome.content_security_policy as { extension_pages: string }).extension_pages;
    assert.match(csp, /script-src 'self'/);
    assert.match(csp, /object-src 'none'/);
    assert.match(csp, /connect-src https:\/\/feeds\.qinclaes\.dev;/);
    assert.doesNotMatch(csp, /unsafe/);
  });

  it('chrome: IIFE service worker, minimum version and key', () => {
    assert.deepEqual(chrome.background, { service_worker: 'background.js' });
    assert.equal(chrome.minimum_chrome_version, '120');
    assert.equal(chrome.key, 'QUJD');
    assert.equal('browser_specific_settings' in chrome, false);
  });

  it('firefox: event page scripts and gecko settings', () => {
    assert.deepEqual(firefox.background, { scripts: ['background.js'] });
    assert.deepEqual(firefox.browser_specific_settings, {
      gecko: {
        id: 'benefits-scanner@qinclaes.dev',
        strict_min_version: '140.0',
        data_collection_permissions: { required: ['none'] },
      },
    });
    assert.equal('key' in firefox, false);
    assert.equal('minimum_chrome_version' in firefox, false);
  });

  it('dev origins go into host permissions (port-less) and the CSP (exact)', () => {
    const dev = buildManifest('firefox', { ...opts, feedOrigin: 'http://localhost:8787' });
    assert.deepEqual(dev.host_permissions, ['http://localhost/*']);
    assert.match(
      (dev.content_security_policy as { extension_pages: string }).extension_pages,
      /connect-src http:\/\/localhost:8787;/,
    );
    assert.throws(() => buildManifest('chrome', { ...opts, feedOrigin: 'http://evil.example' }));
    assert.throws(() => buildManifest('chrome', { ...opts, version: '1.2' }));
  });

  it('ships a valid committed public key', () => {
    assert.ok(readChromeKey().length > 300);
  });
});

describe('build arguments', () => {
  it('only allows localhost/127.0.0.1 origin overrides and pins release builds', () => {
    assert.equal(parseArgs([], {}).feedOrigin, PINNED_FEED_ORIGIN);
    assert.equal(parseArgs(['--feed-origin=http://localhost:8787'], {}).feedOrigin, 'http://localhost:8787');
    assert.equal(parseArgs(['--feed-origin=http://127.0.0.1:8787/'], {}).feedOrigin, 'http://127.0.0.1:8787');
    assert.throws(() => parseArgs(['--feed-origin=https://evil.example'], {}));
    assert.throws(() => parseArgs(['--feed-origin=http://localhost.evil.example'], {}));
    assert.throws(() => parseArgs(['--feed-origin=http://localhost:8787'], { RELEASE: '1' }));
    assert.throws(() => parseArgs(['--watch'], { RELEASE: '1' }));
    assert.throws(() => parseArgs(['--bogus'], {}));
    assert.equal(parseArgs([], { RELEASE: '1' }).release, true);
  });
});

describe('package', () => {
  const required = [
    'manifest.json',
    'background.js',
    'content/toast.js',
    'popup/popup.html',
    'popup/popup.js',
    'options/options.html',
    'options/options.js',
  ];

  it('selects only allowlisted files', () => {
    const { included, rejected, missing } = selectFiles([
      ...required,
      'popup/popup.css',
      'icons/icon-16.png',
      '_locales/nl/messages.json',
      'background.js.map',
      '.DS_Store',
      'src/background/index.ts',
      '_locales/xx/messages.json',
      'icons/../secret.png',
      'feeds/v2/index.json',
    ]);
    assert.deepEqual(rejected, [
      'background.js.map',
      '.DS_Store',
      'src/background/index.ts',
      '_locales/xx/messages.json',
      'icons/../secret.png',
      'feeds/v2/index.json',
    ]);
    assert.equal(included.length, required.length + 3);
    assert.deepEqual(missing, []);
    assert.deepEqual(selectFiles(['manifest.json']).missing.length, required.length - 1);
  });

  it('refuses to package a directory with extra files', () => {
    const dist = mkdtempSync(join(tmpdir(), 'bs-pkg-'));
    for (const file of [...required, 'notes.txt']) {
      mkdirSync(dirname(join(dist, 'chrome', file)), { recursive: true });
      writeFileSync(join(dist, 'chrome', file), file);
    }
    assert.throws(() => packageBrowser('chrome', dist), /outside the allowlist[\s\S]*notes\.txt/);
  });

  it('writes a deterministic, valid zip', () => {
    const entries = [
      { name: 'b.txt', data: Buffer.from('hello hello hello hello hello') },
      { name: 'a/c.json', data: Buffer.from('{}') },
    ];
    const one = createZip(entries);
    const two = createZip([...entries].reverse());
    assert.deepEqual(one, two);
    assert.equal(one.readUInt32LE(0), 0x04034b50);
    assert.equal(one.readUInt32LE(one.length - 22), 0x06054b50);
    assert.equal(one.readUInt16LE(one.length - 12), 2);
    // First entry (sorted) is a/c.json, stored (deflate would not be smaller).
    const nameLength = one.readUInt16LE(26);
    assert.equal(one.subarray(30, 30 + nameLength).toString(), 'a/c.json');
    // Second entry is deflated and round-trips.
    const second = 30 + nameLength + one.readUInt32LE(18);
    assert.equal(one.readUInt16LE(second + 8), 8);
    const size = one.readUInt32LE(second + 18);
    const len = one.readUInt16LE(second + 26);
    const body = one.subarray(second + 30 + len, second + 30 + len + size);
    assert.equal(inflateRawSync(body).toString(), 'hello hello hello hello hello');
  });
});
