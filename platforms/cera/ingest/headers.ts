import { type HttpResponse, type Transport, TransportError } from '@benefits-scanner/backend/contract';
import { CATALOGUE_ENDPOINT, STOREFRONT_URL } from './urls.ts';

/**
 * Public application identifiers of the signed-out storefront (not account secrets). Observed in the
 * inline `catalogServicePlp` CONFIG of https://voordelen.cera.coop/alle-voordelen on 2026-12-30.
 */
export interface StorefrontConfig {
  apiKey: string;
  environmentId: string;
  websiteCode: string;
  storeCode: string;
  storeViewCode: string;
}

export const PINNED_STOREFRONT: Readonly<StorefrontConfig> = Object.freeze({
  apiKey: '746f5ea3516b4daabcea44479b9869d3',
  environmentId: '0baf9799-80e7-49f9-9311-2fb7ab3a0322',
  websiteCode: 'cera_nl',
  storeCode: 'cera_nl_store',
  storeViewCode: 'nl',
});

export interface HeaderDiscovery {
  config: StorefrontConfig;
  origin: 'discovered' | 'pinned';
  /** Why discovery did not yield values (challenge, HTTP status, missing CONFIG…). */
  note?: string;
  /** Discovered values differ from the pinned ones (pinned values are then stale). */
  rotated?: boolean;
}

const KEYS = ['endpoint', 'apiKey', 'environmentId', 'websiteCode', 'storeCode', 'storeViewCode'] as const;
const PATTERNS: Record<keyof StorefrontConfig, RegExp> = {
  apiKey: /^[a-f0-9]{32}$/,
  environmentId: /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/,
  websiteCode: /^[a-z0-9_]{1,40}$/,
  storeCode: /^[a-z0-9_]{1,40}$/,
  storeViewCode: /^[a-z0-9_]{1,40}$/,
};

const unescapeJs = (value: string): string =>
  value.replace(/\\u([0-9a-fA-F]{4})/g, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));

/** Extract the storefront CONFIG from the category page HTML, or null when absent or implausible. */
export function parseStorefrontConfig(html: string): StorefrontConfig | null {
  const start = html.indexOf('function catalogServicePlp');
  if (start === -1) return null;
  const block = /const\s+CONFIG\s*=\s*\{([\s\S]{1,4000}?)\};/.exec(html.slice(start, start + 8000))?.[1];
  if (!block) return null;
  const values: Partial<Record<(typeof KEYS)[number], string>> = {};
  for (const key of KEYS) {
    const match = new RegExp(`\\b${key}\\s*:\\s*'((?:[^'\\\\]|\\\\.){0,200})'`).exec(block);
    if (!match) return null;
    values[key] = unescapeJs(match[1] ?? '');
  }
  if (values.endpoint !== CATALOGUE_ENDPOINT) return null;
  const config = {
    apiKey: values.apiKey ?? '',
    environmentId: values.environmentId ?? '',
    websiteCode: values.websiteCode ?? '',
    storeCode: values.storeCode ?? '',
    storeViewCode: values.storeViewCode ?? '',
  };
  for (const [key, pattern] of Object.entries(PATTERNS)) {
    if (!pattern.test(config[key as keyof StorefrontConfig])) return null;
  }
  return config;
}

export function catalogueHeaders(config: StorefrontConfig): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'x-api-key': config.apiKey,
    'Magento-Environment-Id': config.environmentId,
    'Magento-Website-Code': config.websiteCode,
    'Magento-Store-Code': config.storeCode,
    'Magento-Store-View-Code': config.storeViewCode,
  };
}

/**
 * Try the public storefront page first; on a bot challenge, HTTP error or missing CONFIG fall back to
 * the pinned values. Whether the result actually works is proven by the first GraphQL page (which fails
 * the run closed with `storefront_headers_rejected` / `graphql_errors`).
 */
export async function discoverHeaders(http: Transport): Promise<HeaderDiscovery> {
  let response: HttpResponse;
  try {
    response = await http.request({
      url: STOREFRONT_URL,
      headers: { Accept: 'text/html' },
      maxBytes: 4 * 1024 * 1024,
      retry: false,
      label: 'storefront-config',
    });
  } catch (error) {
    if (error instanceof TransportError && (error.kind === 'budget' || error.kind === 'aborted')) throw error;
    return {
      config: PINNED_STOREFRONT,
      origin: 'pinned',
      note: `storefront unreachable (${(error as Error).message})`,
    };
  }
  if (response.challenge)
    return { config: PINNED_STOREFRONT, origin: 'pinned', note: 'storefront bot challenge' };
  if (response.status !== 200) {
    return { config: PINNED_STOREFRONT, origin: 'pinned', note: `storefront HTTP ${response.status}` };
  }
  const config = parseStorefrontConfig(response.body);
  if (!config) return { config: PINNED_STOREFRONT, origin: 'pinned', note: 'storefront CONFIG not found' };
  const rotated = (Object.keys(PINNED_STOREFRONT) as (keyof StorefrontConfig)[]).some(
    (key) => config[key] !== PINNED_STOREFRONT[key],
  );
  return { config, origin: 'discovered', rotated };
}
