/**
 * Minimal AWS Signature Version 4 + S3 PUT for Cloudflare R2 (region "auto", service "s3").
 * Only what the publisher needs: header-based signing with a precomputed payload hash.
 */
import { createHash, createHmac } from 'node:crypto';

export interface SignInput {
  method: string;
  url: string;
  /** Headers to sign (names case-insensitive). `host` is added from the URL when missing. */
  headers: Record<string, string>;
  /** Hex sha256 of the payload (or "UNSIGNED-PAYLOAD"). */
  payloadHash: string;
  accessKeyId: string;
  secretAccessKey: string;
  region: string;
  service: string;
  /** `YYYYMMDD'T'HHMMSS'Z'`. */
  amzDate: string;
}

export interface SignOutput {
  authorization: string;
  canonicalRequest: string;
  stringToSign: string;
  signature: string;
  signedHeaders: string;
  /** All headers to send (lower-case names), including host. */
  headers: Record<string, string>;
}

const hex = (data: string | Uint8Array): string => createHash('sha256').update(data).digest('hex');
const hmac = (key: string | Uint8Array, data: string): Buffer =>
  createHmac('sha256', key).update(data).digest();

/** RFC 3986 encoding as required by SigV4 (unreserved: A-Z a-z 0-9 - _ . ~). */
export function uriEncode(value: string, encodeSlash: boolean): string {
  let out = '';
  for (const byte of new TextEncoder().encode(value)) {
    const char = String.fromCharCode(byte);
    if (/[A-Za-z0-9\-_.~]/.test(char) || (char === '/' && !encodeSlash)) out += char;
    else out += `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  return out;
}

export function amzDate(date: Date): string {
  return date
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '');
}

function canonicalQuery(url: URL): string {
  const pairs = [...url.searchParams].map(([k, v]) => [uriEncode(k, true), uriEncode(v, true)] as const);
  pairs.sort(([ak, av], [bk, bv]) => (ak < bk ? -1 : ak > bk ? 1 : av < bv ? -1 : av > bv ? 1 : 0));
  return pairs.map(([k, v]) => `${k}=${v}`).join('&');
}

/** S3-style canonical URI: the path is already in its final form; each segment is encoded once. */
function canonicalUri(url: URL): string {
  const path = url.pathname || '/';
  return path
    .split('/')
    .map((segment) => uriEncode(decodeURIComponent(segment), true))
    .join('/');
}

export function signV4(input: SignInput): SignOutput {
  const url = new URL(input.url);
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(input.headers)) {
    headers[name.toLowerCase()] = value.trim().replace(/\s+/g, ' ');
  }
  if (!headers.host) headers.host = url.host;
  const names = Object.keys(headers).sort();
  const canonicalHeaders = names.map((name) => `${name}:${headers[name]}\n`).join('');
  const signedHeaders = names.join(';');
  const canonicalRequest = [
    input.method.toUpperCase(),
    canonicalUri(url),
    canonicalQuery(url),
    canonicalHeaders,
    signedHeaders,
    input.payloadHash,
  ].join('\n');
  const date = input.amzDate.slice(0, 8);
  const scope = `${date}/${input.region}/${input.service}/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', input.amzDate, scope, hex(canonicalRequest)].join('\n');
  const kDate = hmac(`AWS4${input.secretAccessKey}`, date);
  const kRegion = hmac(kDate, input.region);
  const kService = hmac(kRegion, input.service);
  const kSigning = hmac(kService, 'aws4_request');
  const signature = createHmac('sha256', kSigning).update(stringToSign).digest('hex');
  const authorization =
    `AWS4-HMAC-SHA256 Credential=${input.accessKeyId}/${scope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return { authorization, canonicalRequest, stringToSign, signature, signedHeaders, headers };
}

// ---------------------------------------------------------------------------------------------
// R2 uploader

export interface R2Config {
  accountId: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
}

export interface PutOptions {
  contentType: string;
  cacheControl: string;
  /** Hex sha256 of the body; also sent as x-amz-meta-sha256. */
  sha256: string;
}

export interface ObjectUploader {
  readonly name: string;
  put(key: string, body: string, options: PutOptions): Promise<void>;
}

export interface R2UploaderDeps {
  fetchImpl?: typeof fetch;
  now?: () => Date;
  retries?: number;
  timeoutMs?: number;
}

const ACCOUNT_ID = /^[a-f0-9]{32}$/i;
const BUCKET = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
const KEY = /^[a-z0-9][a-z0-9/._-]{0,500}$/;

/** Reads the R2 feed-upload config from env; null when incomplete. */
export function r2ConfigFromEnv(env: Readonly<Record<string, string | undefined>>): R2Config | null {
  const accountId = env.R2_ACCOUNT_ID?.trim();
  const bucket = env.R2_FEEDS_BUCKET?.trim();
  const accessKeyId = env.R2_FEEDS_ACCESS_KEY_ID?.trim();
  const secretAccessKey = env.R2_FEEDS_SECRET_ACCESS_KEY?.trim();
  if (!accountId || !bucket || !accessKeyId || !secretAccessKey) return null;
  return { accountId, bucket, accessKeyId, secretAccessKey };
}

export function r2ObjectUrl(config: R2Config, key: string): string {
  return `https://${config.accountId}.r2.cloudflarestorage.com/${config.bucket}/${key
    .split('/')
    .map((segment) => uriEncode(segment, true))
    .join('/')}`;
}

export function createR2Uploader(config: R2Config, deps: R2UploaderDeps = {}): ObjectUploader {
  if (!ACCOUNT_ID.test(config.accountId)) throw new Error('R2_ACCOUNT_ID must be a 32-char hex account id');
  if (!BUCKET.test(config.bucket)) throw new Error('invalid R2 bucket name');
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const now = deps.now ?? (() => new Date());
  const retries = deps.retries ?? 2;
  const timeoutMs = deps.timeoutMs ?? 30_000;
  return {
    name: 'r2',
    async put(key, body, options) {
      if (!KEY.test(key) || key.includes('..')) throw new Error(`invalid object key ${key}`);
      const bytes = new TextEncoder().encode(body);
      const payloadHash = hex(bytes);
      const url = r2ObjectUrl(config, key);
      let lastError = '';
      for (let attempt = 0; attempt <= retries; attempt += 1) {
        const date = amzDate(now());
        const signed = signV4({
          method: 'PUT',
          url,
          headers: {
            'content-type': options.contentType,
            'cache-control': options.cacheControl,
            'x-amz-content-sha256': payloadHash,
            'x-amz-date': date,
            'x-amz-meta-sha256': options.sha256,
          },
          payloadHash,
          accessKeyId: config.accessKeyId,
          secretAccessKey: config.secretAccessKey,
          region: 'auto',
          service: 's3',
          amzDate: date,
        });
        const { host: _host, ...headers } = signed.headers;
        try {
          const res = await fetchImpl(url, {
            method: 'PUT',
            headers: { ...headers, authorization: signed.authorization },
            body: bytes,
            redirect: 'error',
            signal: AbortSignal.timeout(timeoutMs),
          });
          await res.body?.cancel().catch(() => undefined);
          if (res.ok) return;
          lastError = `HTTP ${res.status}`;
          if (res.status < 500 && res.status !== 429) break;
        } catch (err) {
          lastError = err instanceof Error ? err.name : 'error';
        }
        if (attempt < retries) await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** attempt));
      }
      throw new Error(`R2 upload of ${key} failed: ${lastError}`);
    },
  };
}
