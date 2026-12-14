import http from 'node:http';
import type { Duplex } from 'node:stream';
import { loadConfig } from './config.js';
import { createHttpProxy } from './httpProxy.js';
import { createWsGateway } from './wsGateway.js';
import { createStatic } from './static.js';
import { log } from './log.js';

const config = loadConfig();
const httpProxy = createHttpProxy(config);
const wsGateway = createWsGateway(config);
const serveStatic = createStatic(config.staticDirs);

const server = http.createServer((req, res) => {
  if (req.url === '/_adapter/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, upstream: config.upstreamOrigin }));
    return;
  }
  if (serveStatic(req, res)) return;
  httpProxy.web(req, res);
});

server.on('upgrade', (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
  const path = (req.url ?? '').split('?')[0];
  if (path === '/graphql') {
    wsGateway.handleUpgrade(req, socket, head);
  } else {
    // The client contract has no other WebSocket in Phase 1.
    log.warn(`refusing upgrade for ${path}`);
    socket.destroy();
  }
});

server.listen(config.port, () => {
  log.info(
    `bbb-client-adapter on :${config.port} -> ${config.upstreamOrigin} ` +
      `(ws ${config.upstreamWsOrigin}/graphql)`,
  );
  if (config.serverChanges.size) {
    log.info(`left to the server (ADAPTER_SERVER_CHANGES): #${[...config.serverChanges].sort((a, b) => a - b).join(', #')}`);
  }
});
