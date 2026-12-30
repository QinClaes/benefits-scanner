import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { createTransport } from '../src/http/transport.ts';
import { budgets, memoryLogger } from './http-helpers.ts';

// End-to-end against a real local server with the real fetch (http only via allowInsecureForTests).
describe('transport against a local http server', () => {
  let server: Server;
  let origin = '';
  const seen: { url: string; ua: string | undefined }[] = [];

  before(async () => {
    server = createServer((req, res) => {
      seen.push({ url: req.url ?? '', ua: req.headers['user-agent'] });
      if (req.url === '/redirect') {
        res.writeHead(302, { location: '/target' });
        res.end();
        return;
      }
      if (req.url === '/cookies') {
        res.setHeader('set-cookie', ['a=1; HttpOnly', 'b=2']);
        res.end('ok');
        return;
      }
      if (req.url === '/big') {
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        const chunk = Buffer.alloc(64 * 1024, 1);
        let sent = 0;
        const pump = () => {
          while (sent < 64 && res.write(chunk)) sent++;
          if (sent >= 64) res.end();
          else res.once('drain', pump);
        };
        res.on('error', () => undefined);
        pump();
        return;
      }
      res.end('target');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => {
    server.closeAllConnections();
    server.close();
  });

  const make = () =>
    createTransport({
      platformId: 'demo',
      runUuid: 'r',
      origins: [origin],
      budgets: budgets(),
      log: memoryLogger(),
      allowInsecureForTests: true,
    });

  it('returns redirects without following them', async () => {
    const res = await make().request({ url: `${origin}/redirect` });
    assert.equal(res.status, 302);
    assert.equal(res.headers.location, '/target');
    assert.ok(!seen.some((s) => s.url === '/target'));
    assert.match(seen[0]?.ua ?? '', /^BenefitsScanner\//);
  });

  it('joins multiple set-cookie headers', async () => {
    const res = await make().request({ url: `${origin}/cookies` });
    assert.equal(res.headers['set-cookie'], 'a=1; HttpOnly\nb=2');
  });

  it('caps streaming bodies', async () => {
    await assert.rejects(make().request({ url: `${origin}/big`, maxBytes: 100_000 }), /size/);
  });
});
