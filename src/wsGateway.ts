import { WebSocketServer, WebSocket, type RawData } from 'ws';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { AdapterConfig } from './config.js';
import { enforceClientText, applyAliasToUpstream, type ResponseAlias } from './enforce/mutations.js';
import { log } from './log.js';

const SUBPROTOCOL = 'graphql-transport-ws';

/**
 * Terminates the client's graphql-transport-ws connection on /graphql and relays
 * frames to the upstream BBB /graphql, both directions. Milestone 1 is a thin
 * pass-through: frames are forwarded verbatim (bodies are never read or logged).
 * Because the adapter owns both sockets, contract enforcement (pre-join rule,
 * mutation parsing, feature switches, ...) is added here later without changing
 * the transport.
 */
export function createWsGateway(config: AdapterConfig) {
  const wss = new WebSocketServer({
    noServer: true,
    handleProtocols: (protocols) => (protocols.has(SUBPROTOCOL) ? SUBPROTOCOL : false),
  });

  let seq = 0;

  function handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    wss.handleUpgrade(req, socket, head, (client) => {
      const id = ++seq;
      const upstreamUrl = `${config.upstreamWsOrigin}/graphql`;
      const upstream = new WebSocket(upstreamUrl, [SUBPROTOCOL], {
        rejectUnauthorized: !config.insecureTls,
        headers: {
          // Forward the client's bbb-web session cookie; without it an authenticated
          // handshake is refused (the X-Session-Token still travels in the init frame).
          ...(req.headers.cookie ? { cookie: req.headers.cookie } : {}),
          'x-forwarded-for': req.socket.remoteAddress ?? '',
          'x-forwarded-proto': String(req.headers['x-forwarded-proto'] ?? 'http'),
          'user-agent': String(req.headers['user-agent'] ?? 'bbb-client-adapter'),
        },
      });

      const pending: Array<{ data: RawData | string; binary: boolean }> = [];
      const aliasById = new Map<string, ResponseAlias>();
      let upstreamOpen = false;

      const toUpstream = (data: RawData | string, binary: boolean): void => {
        if (upstreamOpen) upstream.send(data, { binary });
        else pending.push({ data, binary });
      };

      log.info(`ws#${id} client connected -> ${upstreamUrl}`);

      upstream.on('open', () => {
        upstreamOpen = true;
        for (const m of pending) upstream.send(m.data, { binary: m.binary });
        pending.length = 0;
      });

      // client -> upstream, with contract enforcement on text (operation) frames
      client.on('message', (data: RawData, isBinary: boolean) => {
        if (config.logFrames) log.info(`ws#${id} c->u ${frameLen(data)}b`);
        if (isBinary) {
          toUpstream(data, true);
          return;
        }
        let decision: ReturnType<typeof enforceClientText>;
        try {
          decision = enforceClientText(data.toString());
        } catch (e) {
          log.warn(`ws#${id} enforce error`, (e as Error).message);
          decision = { type: 'forward' };
        }
        if (decision.type === 'reject') {
          const frame = JSON.stringify({ id: decision.id, type: 'error', payload: [{ message: decision.message }] });
          if (client.readyState === WebSocket.OPEN) client.send(frame);
          log.info(`ws#${id} rejected op ${decision.id}: ${decision.message}`);
          return; // not forwarded
        }
        if (decision.type === 'rewrite') {
          if (decision.response) aliasById.set(decision.response.id, decision.response);
          toUpstream(decision.text, false);
          return;
        }
        toUpstream(data, false);
      });

      // upstream -> client (remap aliased mutation results when any alias is pending)
      upstream.on('message', (data: RawData, isBinary: boolean) => {
        if (config.logFrames) log.info(`ws#${id} u->c ${frameLen(data)}b`);
        if (client.readyState !== WebSocket.OPEN) return;
        if (!isBinary && aliasById.size > 0) {
          client.send(applyAliasToUpstream(data.toString(), aliasById));
        } else {
          client.send(data, { binary: isBinary });
        }
      });

      const closeBoth = (who: string, code: number, reason: Buffer): void => {
        const text = reason.toString();
        log.info(`ws#${id} ${who} closed ${code} ${text}`);
        // Preserve the peer's close code when it is a valid wire code (incl. 4403);
        // fall back to 1011 for codes that cannot be sent (e.g. 1005/1006).
        const forward = code >= 1000 && code <= 4999 && code !== 1005 && code !== 1006 ? code : 1011;
        if (client.readyState === WebSocket.OPEN) client.close(forward, text);
        if (upstream.readyState === WebSocket.OPEN) upstream.close(forward, text);
      };

      client.on('close', (code, reason) => closeBoth('client', code, reason));
      upstream.on('close', (code, reason) => closeBoth('upstream', code, reason));
      client.on('error', (e) => log.warn(`ws#${id} client error`, e.message));
      upstream.on('error', (e) => {
        log.warn(`ws#${id} upstream error`, e.message);
        if (client.readyState === WebSocket.OPEN) client.close(1011, 'upstream error');
      });
    });
  }

  return { handleUpgrade };
}

function frameLen(data: RawData): number {
  if (Buffer.isBuffer(data)) return data.length;
  if (Array.isArray(data)) return data.reduce((n, b) => n + b.length, 0);
  if (data instanceof ArrayBuffer) return data.byteLength;
  return 0;
}
