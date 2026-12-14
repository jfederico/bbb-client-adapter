import httpProxy from 'http-proxy';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AdapterConfig } from './config.js';
import { log } from './log.js';

/**
 * Transparent HTTP reverse proxy to the unmodified BBB server. In Phase 1 this
 * carries the join / session-token flow (/bigbluebutton/api/...), the heartbeat
 * (/bigbluebutton/rtt-check) and anything else the client needs, unchanged.
 */
export function createHttpProxy(config: AdapterConfig) {
  const proxy = httpProxy.createProxyServer({
    target: config.upstreamOrigin,
    changeOrigin: true, // set Host to the upstream origin
    secure: !config.insecureTls, // accept self-signed upstream cert (dev)
    xfwd: true,
    cookieDomainRewrite: '', // make Set-Cookie host-only for the adapter host
    proxyTimeout: 30_000,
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
    proxy.web(req, res);
  }

  return { web };
}
