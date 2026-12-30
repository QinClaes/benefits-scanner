/**
 * Generates the Chrome and Firefox MV3 manifests from one template.
 * Version of record: root package.json. Feed origin: pinned production origin (or a dev localhost origin).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export type Browser = 'chrome' | 'firefox';
export const BROWSERS: readonly Browser[] = ['chrome', 'firefox'];

export const PINNED_FEED_ORIGIN = 'https://feeds.qinclaes.dev';
export const GECKO_ID = 'benefits-scanner@qinclaes.dev';
export const ICON_SIZES = [16, 32, 48, 128] as const;

const ROOT = join(import.meta.dirname, '..');

export interface ManifestOptions {
  version: string;
  feedOrigin: string;
  /** Base64 SPKI public key for a stable Chrome extension ID (Chrome only). */
  chromeKey?: string;
}

export function readVersion(root = ROOT): string {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version?: unknown };
  if (typeof pkg.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(pkg.version)) {
    throw new Error('Root package.json version must be x.y.z');
  }
  return pkg.version;
}

export function readChromeKey(root = ROOT): string {
  const key = readFileSync(join(root, 'extension', 'chrome-key.pub.txt'), 'utf8').trim();
  if (!/^[A-Za-z0-9+/]+=*$/.test(key)) throw new Error('extension/chrome-key.pub.txt is not base64');
  return key;
}

/** https origin without port/path, or http://localhost|127.0.0.1[:port] for dev builds. */
export function assertFeedOrigin(origin: string): string {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    throw new Error(`Invalid feed origin: ${origin}`);
  }
  const dev = url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1');
  const prod = url.protocol === 'https:' && !url.port;
  if (url.origin !== origin || url.username || url.password || !(dev || prod)) {
    throw new Error(
      `Feed origin must be a bare https origin or http://localhost|127.0.0.1[:port]: ${origin}`,
    );
  }
  return origin;
}

export function contentSecurityPolicy(feedOrigin: string): string {
  return [
    "default-src 'self'",
    "script-src 'self'",
    "object-src 'none'",
    `connect-src ${feedOrigin}`,
    "img-src 'self' https: data:",
    "base-uri 'none'",
    "frame-ancestors 'none'",
  ].join('; ');
}

const icons = (): Record<string, string> =>
  Object.fromEntries(ICON_SIZES.map((size) => [String(size), `icons/icon-${size}.png`]));

export function buildManifest(browser: Browser, options: ManifestOptions): Record<string, unknown> {
  if (!/^\d+\.\d+\.\d+$/.test(options.version)) throw new Error(`Invalid version ${options.version}`);
  const feedOrigin = assertFeedOrigin(options.feedOrigin);
  const manifest: Record<string, unknown> = {
    manifest_version: 3,
    name: '__MSG_extName__',
    short_name: 'Benefits Scanner',
    description: '__MSG_extDescription__',
    version: options.version,
    default_locale: 'en',
    icons: icons(),
    action: { default_title: '__MSG_extName__', default_popup: 'popup/popup.html', default_icon: icons() },
    options_ui: { page: 'options/options.html', open_in_tab: true },
    permissions: ['storage', 'unlimitedStorage', 'alarms', 'tabs', 'scripting'],
    // Match patterns are port-less (Firefox rejects ports); the CSP below still pins the exact origin.
    host_permissions: [`${new URL(feedOrigin).protocol}//${new URL(feedOrigin).hostname}/*`],
    optional_host_permissions: ['https://*/*', 'http://*/*'],
    content_security_policy: { extension_pages: contentSecurityPolicy(feedOrigin) },
  };
  if (browser === 'chrome') {
    manifest.background = { service_worker: 'background.js' };
    manifest.minimum_chrome_version = '120';
    if (options.chromeKey) manifest.key = options.chromeKey;
  } else {
    manifest.background = { scripts: ['background.js'] };
    manifest.browser_specific_settings = {
      gecko: {
        id: GECKO_ID,
        strict_min_version: '140.0',
        data_collection_permissions: { required: ['none'] },
      },
    };
  }
  return manifest;
}

/** Fields allowed to differ between the two browser manifests. */
export const BROWSER_SPECIFIC_KEYS = [
  'background',
  'minimum_chrome_version',
  'key',
  'browser_specific_settings',
];
