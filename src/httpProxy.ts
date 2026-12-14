import httpProxy from 'http-proxy';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AdapterConfig } from './config.js';
import {
  JOIN_PATH,
  adapterOrigin,
  chooseClient,
  clientUrl,
  invalidClientXml,
  rewriteJoinXml,
  tokenFromLocation,
  tokenFromXml,
} from './enforce/join.js';
import { log } from './log.js';

const API_PREFIX = '/bigbluebutton/api';

/**
 * Transparent HTTP reverse proxy to the unmodified BBB server. In Phase 1 this
 * carries the join / session-token flow (/bigbluebutton/api/...), the heartbeat
 * (/bigbluebutton/rtt-check) and anything else the client needs, unchanged —
 * except that:
 *  - it rewrites the GraphQL URLs the API advertises so a client that follows
 *    them reaches the adapter, not the server directly, and
 *  - a join sends the user to the client it names (#7), on the adapter's origin.
 */
export function createHttpProxy(config: AdapterConfig) {
  const proxy = httpProxy.createProxyServer({
    target: config.upstreamOrigin,
    changeOrigin: true, // set Host to the upstream origin
    secure: !config.insecureTls, // accept self-signed upstream cert (dev)
    xfwd: true,
    selfHandleResponse: true, // headers and bodies are written by the proxyRes handler below
    proxyTimeout: 30_000,
  });

  /** Join requests in flight -> the client target they resolved to. */
  const joinTargets = new WeakMap<IncomingMessage, string>();

  proxy.on('proxyRes', (proxyRes, req, res) => {
    const request = req as IncomingMessage;
    const out = res as ServerResponse;
    const url = request.url ?? '';
    const status = proxyRes.statusCode ?? 502;
    const ct = String(proxyRes.headers['content-type'] ?? '');
    const encoded = Boolean(proxyRes.headers['content-encoding']);
    const joinTarget = joinTargets.get(request);
    const origin = adapterOrigin(request);

    // #7, redirect=true: send the browser to the named client instead of the server's html5.
    if (joinTarget !== undefined && status >= 300 && status < 400 && proxyRes.headers.location) {
      const headers = { ...proxyRes.headers };
      const token = tokenFromLocation(String(proxyRes.headers.location));
      if (token && origin) headers.location = clientUrl(joinTarget, origin, token);
      out.writeHead(status, headers);
      proxyRes.pipe(out);
      return;
    }

    const isApiText = url.startsWith(API_PREFIX) && /(xml|json)/i.test(ct) && !encoded;
    const rewriteJoin = joinTarget !== undefined && isApiText;
    const rewriteUrls = config.rewriteAdvertised && isApiText;
    if (!rewriteJoin && !rewriteUrls) {
      // Stream everything else through untouched.
      out.writeHead(status, proxyRes.headers);
      proxyRes.pipe(out);
      return;
    }

    const chunks: Buffer[] = [];
    proxyRes.on('data', (c: Buffer) => chunks.push(c));
    proxyRes.on('end', () => {
      let body = Buffer.concat(chunks).toString('utf8');
      // #7, redirect=false: the join's <url> names the chosen client, on the adapter's origin.
      if (rewriteJoin && joinTarget !== undefined && origin && /<returncode>SUCCESS<\/returncode>/.test(body)) {
        const token = tokenFromXml(body);
        if (token) body = rewriteJoinXml(body, clientUrl(joinTarget, origin, token));
      }
      if (rewriteUrls) body = rewriteAdvertised(body, request);
      const headers = { ...proxyRes.headers };
      headers['content-length'] = String(Buffer.byteLength(body));
      delete headers['transfer-encoding'];
      out.writeHead(status, headers);
      out.end(body);
    });
    proxyRes.on('error', (e) => {
      log.warn('proxyRes error', (e as Error).message);
      if (!out.headersSent) out.writeHead(502);
      out.end();
    });
  });

  proxy.on('error', (err, _req, res) => {
    log.warn('http proxy error', (err as Error).message);
    const r = res as ServerResponse | undefined;
    if (r && typeof r.writeHead === 'function' && !r.headersSent) {
      r.writeHead(502, { 'content-type': 'text/plain' });
      r.end('bbb-client-adapter: upstream error');
    }
  });

  function web(req: IncomingMessage, res: ServerResponse): void {
    const path = (req.url ?? '').split('?')[0];
    if (path === JOIN_PATH) {
      const choice = chooseClient(req, config);
      if (!choice.ok) {
        // Refused before it reaches the server, so no user is joined for a client it cannot use.
        log.info(`join refused: client "${choice.name}" is not allowed`);
        res.writeHead(200, { 'content-type': 'text/xml;charset=utf-8' });
        res.end(invalidClientXml(choice.name));
        return;
      }
      joinTargets.set(req, choice.target);
    }
    // Force an uncompressed API response so the join URL and advertised URLs can be rewritten.
    if ((req.url ?? '').startsWith(API_PREFIX)) delete req.headers['accept-encoding'];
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
