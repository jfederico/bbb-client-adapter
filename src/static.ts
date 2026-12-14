import fs from 'node:fs';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.map': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

/**
 * Serves client builds from ADAPTER_STATIC. A path with no file falls back to the prefix's
 * index.html (single-page app). Returns false when no prefix matches, so the caller proxies.
 */
export function createStatic(dirs: Record<string, string>) {
  const entries = Object.entries(dirs).map(([prefix, dir]) => [prefix, path.resolve(dir)] as const);
  return function serve(req: IncomingMessage, res: ServerResponse): boolean {
    if (req.method !== 'GET' && req.method !== 'HEAD') return false;
    const urlPath = decodeURIComponent((req.url ?? '/').split('?')[0]!);
    const hit = entries.find(([prefix]) => urlPath === prefix.slice(0, -1) || urlPath.startsWith(prefix));
    if (!hit) return false;
    const [prefix, root] = hit;
    if (urlPath === prefix.slice(0, -1)) {
      res.writeHead(301, { location: prefix + ((req.url ?? '').includes('?') ? '?' + req.url!.split('?')[1] : '') });
      res.end();
      return true;
    }
    let file = path.resolve(root, '.' + urlPath.slice(prefix.length - 1));
    if (!file.startsWith(root + path.sep) && file !== root) {
      res.writeHead(403).end();
      return true;
    }
    if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(root, 'index.html');
    const type = TYPES[path.extname(file)] ?? 'application/octet-stream';
    const immutable = /\/assets\//.test(file);
    res.writeHead(200, {
      'content-type': type,
      'cache-control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
    });
    if (req.method === 'HEAD') res.end();
    else fs.createReadStream(file).pipe(res);
    return true;
  };
}
