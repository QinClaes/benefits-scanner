import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { amzDate, createR2Uploader, r2ObjectUrl, signV4, uriEncode } from '../src/publish/r2.ts';

const EMPTY_SHA = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

test('SigV4: AWS test suite get-vanilla', () => {
  const out = signV4({
    method: 'GET',
    url: 'https://example.amazonaws.com/',
    headers: { Host: 'example.amazonaws.com', 'X-Amz-Date': '20150830T123600Z' },
    payloadHash: EMPTY_SHA,
    accessKeyId: 'AKIDEXAMPLE',
    secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY',
    region: 'us-east-1',
    service: 'service',
    amzDate: '20150830T123600Z',
  });
  assert.equal(
    out.canonicalRequest,
    [
      'GET',
      '/',
      '',
      'host:example.amazonaws.com',
      'x-amz-date:20150830T123600Z',
      '',
      'host;x-amz-date',
      EMPTY_SHA,
    ].join('\n'),
  );
  assert.equal(
    out.stringToSign,
    [
      'AWS4-HMAC-SHA256',
      '20150830T123600Z',
      '20150830/us-east-1/service/aws4_request',
      'bb579772317eb040ac9ed261061d46c1f17a8133879d6129b6e1c25292927e63',
    ].join('\n'),
  );
  assert.equal(out.signature, '5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31');
  assert.equal(
    out.authorization,
    'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, ' +
      'SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31',
  );
});

const S3_KEYS = {
  accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
  secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
  region: 'us-east-1',
  service: 's3',
};

test('SigV4: S3 docs example GET object', () => {
  const out = signV4({
    method: 'GET',
    url: 'https://examplebucket.s3.amazonaws.com/test.txt',
    headers: { Range: 'bytes=0-9', 'x-amz-content-sha256': EMPTY_SHA, 'x-amz-date': '20130524T000000Z' },
    payloadHash: EMPTY_SHA,
    amzDate: '20130524T000000Z',
    ...S3_KEYS,
  });
  assert.equal(out.signedHeaders, 'host;range;x-amz-content-sha256;x-amz-date');
  assert.equal(out.signature, 'f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41');
});

test('SigV4: S3 docs example PUT object (encoded key)', () => {
  const body = 'Welcome to Amazon S3.';
  const payloadHash = createHash('sha256').update(body).digest('hex');
  assert.equal(payloadHash, '44ce7dd67c959e0d3524ffac1771dfbba87d2b6b4b4e99e42034a8b803f8b072');
  const out = signV4({
    method: 'PUT',
    url: 'https://examplebucket.s3.amazonaws.com/test%24file.text',
    headers: {
      Date: 'Fri, 24 May 2013 00:00:00 GMT',
      'x-amz-date': '20130524T000000Z',
      'x-amz-storage-class': 'REDUCED_REDUNDANCY',
      'x-amz-content-sha256': payloadHash,
    },
    payloadHash,
    amzDate: '20130524T000000Z',
    ...S3_KEYS,
  });
  assert.ok(out.canonicalRequest.startsWith('PUT\n/test%24file.text\n\n'));
  assert.equal(out.signature, '98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd');
});

test('uriEncode and amzDate', () => {
  assert.equal(uriEncode('a b/c~d', false), 'a%20b/c~d');
  assert.equal(uriEncode('a b/c', true), 'a%20b%2Fc');
  assert.equal(uriEncode('é', true), '%C3%A9');
  assert.equal(amzDate(new Date('2026-12-30T04:40:01.123Z')), '20261230T044001Z');
});

test('R2 uploader PUTs with signed headers and metadata', async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return new Response(null, { status: 200 });
  }) as typeof fetch;
  const config = {
    accountId: '0123456789abcdef0123456789abcdef',
    bucket: 'benefits-scanner-feeds',
    accessKeyId: 'AK',
    secretAccessKey: 'SK',
  };
  const uploader = createR2Uploader(config, { fetchImpl, now: () => new Date('2026-12-30T04:40:00Z') });
  await uploader.put('v2/index.json', '{"a":1}', {
    contentType: 'application/json; charset=utf-8',
    cacheControl: 'public, max-age=300',
    sha256: 'abc',
  });
  assert.equal(calls.length, 1);
  const call = calls[0];
  assert.ok(call);
  assert.equal(
    call.url,
    'https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com/benefits-scanner-feeds/v2/index.json',
  );
  assert.equal(r2ObjectUrl(config, 'v2/index.json'), call.url);
  const headers = call.init.headers as Record<string, string>;
  assert.equal(call.init.method, 'PUT');
  assert.equal(headers['content-type'], 'application/json; charset=utf-8');
  assert.equal(headers['cache-control'], 'public, max-age=300');
  assert.equal(headers['x-amz-meta-sha256'], 'abc');
  assert.equal(headers['x-amz-date'], '20261230T044000Z');
  assert.match(
    headers.authorization ?? '',
    /^AWS4-HMAC-SHA256 Credential=AK\/20261230\/auto\/s3\/aws4_request, SignedHeaders=cache-control;content-type;host;x-amz-content-sha256;x-amz-date;x-amz-meta-sha256, Signature=[0-9a-f]{64}$/,
  );
});

test('R2 uploader throws on 4xx without retry', async () => {
  let n = 0;
  const fetchImpl = (async () => {
    n += 1;
    return new Response('denied', { status: 403 });
  }) as typeof fetch;
  const uploader = createR2Uploader(
    {
      accountId: '0123456789abcdef0123456789abcdef',
      bucket: 'feeds-bucket',
      accessKeyId: 'AK',
      secretAccessKey: 'SK',
    },
    { fetchImpl },
  );
  await assert.rejects(
    uploader.put('v2/index.json', '{}', { contentType: 'x', cacheControl: 'y', sha256: 'z' }),
    /HTTP 403/,
  );
  assert.equal(n, 1);
});
