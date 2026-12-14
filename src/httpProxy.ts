import httpProxy from 'http-proxy';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AdapterConfig } from './config.js';
import { log } from './log.js';

const API_PREFIX = '/bigbluebutton/api';

/**
 * Transparent HTTP reverse proxy to the unmodified BBB server. In Phase 1 this
 * carries the join / session-token flow (/bigbluebutton/api/...), the heartbeat
 * (/bigbluebutton/rtt-check) and anything else the client needs, unchanged —
 * except that it rewrites the GraphQL URLs the API advertises so a client that
 * follows them reaches the adapter, not the server directly.
 */
export function createHttpProxy(config: AdapterConfig) {
  const proxy = httpProxy.createProxyServer({
    target: config.upstreamOrigin,
    changeOrigin: true, // set Host to the upstream origin
    secure: !config.insecureTls, // accept self-signed upstream cert (dev)
    xfwd: true,
    cookieDomainRewrite: '', // make Set-Cookie host-only for the adapter host
    selfHandleResponse: config.rewriteAdvertised,
    proxyTimeout: 30_000,
  });

  if (config.rewriteAdvertised) {
    proxy.on('proxyRes', (proxyRes, req, res) => {
      const url = (req as IncomingMessage).url ?? '';
      const ct = String(proxyRes.headers['content-type'] ?? '');
      const encoded = Boolean(proxyRes.headers['content-encoding']);
      const rewritable = url.startsWith(API_PREFIX) && /(xml|json)/i.test(ct) && !encoded;
      const out = res as ServerResponse;

      if (!rewritable) {
        // Stream everything else through untouched.
        out.writeHead(proxyRes.statusCode ?? 502, proxyRes.headers);
        proxyRes.pipe(out);
        return;
      }

      const chunks: Buffer[] = [];
      proxyRes.on('data', (c: Buffer) => chunks.push(c));
      proxyRes.on('end', () => {
        const body = rewriteAdvertised(Buffer.concat(chunks).toString('utf8'), req as IncomingMessage);
        const headers = { ...proxyRes.headers };
        headers['content-length'] = String(Buffer.byteLength(body));
        delete headers['transfer-encoding'];
        out.writeHead(proxyRes.statusCode ?? 200, headers);
        out.end(body);
      });
      proxyRes.on('error', (e) => {
        log.warn('proxyRes error', (e as Error).message);
        if (!out.headersSent) out.writeHead(502);
        out.end();
      });
    });
  }

  proxy.on('error', (err, _req, res) => {
    log.warn('http proxy error', (err as Error).message);
    const r = res as ServerResponse | undefined;
    if (r && typeof r.writeHead === 'function' && !r.headersSent) {
      r.writeHead(502, { 'content-type': 'text/plain' });
      r.end('bbb-client-adapter: upstream error');
    }
  });

  function web(req: IncomingMessage, res: ServerResponse): void {
    // Force an uncompressed API response so the advertised URLs can be rewritten.
    if (config.rewriteAdvertised && (req.url ?? '').startsWith(API_PREFIX)) {
      delete req.headers['accept-encoding'];
    }
    proxy.web(req, res);
  }

  return { web };
}

/** Replace the scheme://host of the advertised GraphQL URLs with the adapter's own host. */
function rewriteAdvertised(body: string, req: IncomingMessage): string {
  const host = req.headers.host;
  if (!host) return body;
  const proto = String(req.headers['x-forwarded-proto'] ?? 'http').split(',')[0]!.trim();
  const httpBase = `${proto === 'https' ? 'https' : 'http'}://${host}`;
  const wsBase = `${proto === 'https' ? 'wss' : 'ws'}://${host}`;
  return rewriteField(rewriteField(body, 'graphqlWebsocketUrl', wsBase), 'graphqlApiUrl', httpBase);
}

/** Rewrite one field's scheme://host in both XML (<f>…</f>) and JSON ("f":"…") forms, keeping its path. */
function rewriteField(body: string, field: string, newBase: string): string {
  const xml = new RegExp(`(<${field}>)(?:wss?|https?)://[^/<]+([^<]*)(</${field}>)`, 'g');
  const json = new RegExp(`("${field}"\\s*:\\s*")(?:wss?|https?)://[^/"]+([^"]*)(")`, 'g');
  return body
    .replace(xml, (_m, a: string, path: string, b: string) => `${a}${newBase}${path}${b}`)
    .replace(json, (_m, a: string, path: string, b: string) => `${a}${newBase}${path}${b}`);
}
