/**
 * Dev-only static server for dist/feeds on http://127.0.0.1:8787 (CORS *), mimicking the R2 contract:
 * GET/HEAD only, strong ETag + If-None-Match → 304, JSON content type, no directory listing.
 *
 *   node scripts/feeds-serve.ts [--dir=dist/feeds] [--port=8787]
 */
import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { join, normalize, resolve, sep } from 'node:path';

const ROOT = join(import.meta.dirname, '..');

export function createFeedServer(dir: string): Server {
  const base = resolve(dir);
  return createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-cache');
    if (req.method === 'OPTIONS') {
      res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD');
      res.setHeader('Access-Control-Allow-Headers', 'If-None-Match, Accept');
      res.writeHead(204).end();
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405).end();
      return;
    }
    const path = decodeURIComponent((req.url ?? '/').split('?')[0] ?? '/');
    const target = normalize(join(base, path));
    if (!target.startsWith(base + sep) || !target.endsWith('.json')) {
      res.writeHead(404).end();
      return;
    }
    try {
      if (!(await stat(target)).isFile()) throw new Error('not a file');
      const body = await readFile(target);
      const etag = `"${createHash('sha256').update(body).digest('hex').slice(0, 32)}"`;
      res.setHeader('ETag', etag);
      res.setHeader('Access-Control-Expose-Headers', 'ETag');
      if (req.headers['if-none-match'] === etag) {
        res.writeHead(304).end();
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': body.length,
      });
      res.end(req.method === 'HEAD' ? undefined : body);
    } catch {
      res.writeHead(404).end();
    }
  });
}

if (import.meta.main) {
  let dir = join(ROOT, 'dist', 'feeds');
  let port = 8787;
  for (const arg of process.argv.slice(2)) {
    if (arg.startsWith('--dir=')) dir = resolve(arg.slice(6));
    else if (arg.startsWith('--port=')) port = Number(arg.slice(7));
    else {
      console.error(`Unknown argument ${arg}`);
      process.exit(1);
    }
  }
  createFeedServer(dir).listen(port, '127.0.0.1', () => {
    console.log(`Serving ${dir} on http://127.0.0.1:${port}/ (e.g. /v2/index.json). Ctrl+C to stop.`);
    console.log(`Build the extension with: node scripts/build.ts --feed-origin=http://127.0.0.1:${port}`);
  });
}
