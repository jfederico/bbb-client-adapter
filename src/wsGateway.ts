import { WebSocketServer, WebSocket, type RawData } from 'ws';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { AdapterConfig } from './config.js';
import { enforceClientText, applyAliasToUpstream, type ResponseAlias } from './enforce/mutations.js';
import { fetchDisabledFeatures, sessionTokenOf } from './enforce/features.js';

/** Mutations whose decision depends on the meeting's disabled features (#17, #18). */
const FEATURE_GATED = /\b(pollCreate|userSetSpeechLocale)\b/;
import { log } from './log.js';
import { CallModeratorCooldown } from './enforce/cooldown.js';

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
  // #20: one cooldown for every connection, since a user may call from several.
  const callModerator = new CallModeratorCooldown(config.callModeratorCooldownSec * 1000);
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

      const server = config.serverChanges;
      // The watch also gives the userId the unmute answer (#19) and the call-moderator cooldown (#20) need.
      const needJoinWatch = !server.has(5) || !server.has(19) || !server.has(20);
      const needFeatures = !server.has(17) || !server.has(18);
      const pending: Array<{ data: RawData | string; binary: boolean }> = [];
      const aliasById = new Map<string, ResponseAlias>();
      const held: string[] = [];
      const MAX_HELD = 100;
      const JOIN_WATCH_ID = '_adapter_joinwatch';
      let joined = false;
      let joinWatching = false;
      /** The connection's own userId, from the join watch (#19). */
      let userId: string | undefined;
      /** The meeting's disabled features from the server (#17, #18); null until read or unreadable. */
      let disabledFeatures: Set<string> | null = null;
      let featuresRead: Promise<void> | null = null;
      /** Client frames are handled one after another, so a frame that waits keeps its place. */
      let chain: Promise<void> = Promise.resolve();
      let upstreamOpen = false;

      const toUpstream = (data: RawData | string, binary: boolean): void => {
        if (upstreamOpen) upstream.send(data, { binary });
        else pending.push({ data, binary });
      };

      const markJoined = (): void => {
        if (joined) return;
        joined = true;
        if (held.length) log.info(`ws#${id} joined; releasing ${held.length} held op(s)`);
        for (const frame of held) toUpstream(frame, false);
        held.length = 0;
      };

      // When the client joins, watch the user's own user_current.joined upstream so held
      // operations are released only once the user is actually in the meeting (not merely when
      // the join mutation is accepted) — a held `user` subscription evaluated too early errors.
      // The watch is the adapter's own subscription; its frames never reach the client.
      const injectJoinWatch = (): void => {
        // The watch releases held pre-join ops (#5) and learns the userId (#19): not needed when
        // the server does both itself.
        if (!needJoinWatch) return;
        if (joined || joinWatching) return;
        joinWatching = true;
        toUpstream(
          JSON.stringify({
            id: JOIN_WATCH_ID,
            type: 'subscribe',
            payload: {
              query: 'subscription userCurrentSubscription { user_current { userId joined } }',
              variables: {},
              operationName: 'userCurrentSubscription',
            },
          }),
          false,
        );
        log.info(`ws#${id} watching user_current for actual join`);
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
        chain = chain
          .then(() => handleClientFrame(data, isBinary))
          .catch((e: unknown) => log.warn(`ws#${id} client frame error`, (e as Error).message));
      });

      const handleClientFrame = async (data: RawData, isBinary: boolean): Promise<void> => {
        if (isBinary) {
          toUpstream(data, true);
          return;
        }
        const text = data.toString();
        if (needFeatures && !featuresRead) {
          // connection_init carries the session token: read the meeting's disabled features with it.
          const token = sessionTokenOf(text);
          if (token) {
            featuresRead = fetchDisabledFeatures(config, token, req.headers.cookie).then((f) => {
              disabledFeatures = f;
              if (!f) log.warn(`ws#${id} could not read the meeting's disabled features; not enforcing them`);
            });
          }
        }
        if (featuresRead && disabledFeatures === null && FEATURE_GATED.test(text)) await featuresRead;
        let decision: ReturnType<typeof enforceClientText>;
        try {
          decision = enforceClientText(text, { joined, userId, disabledFeatures, serverChanges: server, callModerator });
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
        if (decision.type === 'answer') {
          // Accepted and ignored, as the server would for a disabled feature: never forwarded.
          if (client.readyState === WebSocket.OPEN) {
            client.send(JSON.stringify({ id: decision.id, type: 'next', payload: { data: decision.data } }));
            client.send(JSON.stringify({ id: decision.id, type: 'complete' }));
          }
          log.info(`ws#${id} answered op ${decision.id} itself: its feature is disabled for the meeting`);
          return;
        }
        if (decision.type === 'hold') {
          if (held.length < MAX_HELD) {
            held.push(text);
            log.info(`ws#${id} holding pre-join op (${held.length})`);
          } else {
            toUpstream(data, false); // safety valve: never buffer without bound
          }
          return;
        }
        if (decision.type === 'rewrite') {
          if (decision.response) aliasById.set(decision.response.id, decision.response);
          toUpstream(decision.text, false);
        } else {
          toUpstream(data, false);
        }
        if (decision.joinId && !joined && !joinWatching) injectJoinWatch();
      };

      // upstream -> client: remap aliased mutation results, and release held pre-join
      // operations once the injected watch reports the user is actually joined.
      upstream.on('message', (data: RawData, isBinary: boolean) => {
        if (config.logFrames) log.info(`ws#${id} u->c ${frameLen(data)}b`);
        if (client.readyState !== WebSocket.OPEN) return;
        // A client that reconnects (a reload, a dropped socket) may already be joined and never send
        // userJoinMeeting again: start the join watch once the connection is acknowledged, so held
        // operations are released whenever the server says the user is in the meeting.
        if (!joined && !joinWatching && !isBinary && data.toString().includes('"connection_ack"')) {
          client.send(data.toString()); // as text: a Buffer would go out as a binary frame
          injectJoinWatch();
          return;
        }
        if (isBinary || (aliasById.size === 0 && !joinWatching)) {
          client.send(data, { binary: isBinary });
          return;
        }
        const text = data.toString();
        if (joinWatching) {
          let m:
            | {
              id?: unknown;
              type?: unknown;
              payload?: { data?: { user_current?: Array<{ joined?: boolean; userId?: string }> } };
            }
            | null = null;
          try {
            m = JSON.parse(text);
          } catch {
            m = null;
          }
          if (m && String(m.id) === JOIN_WATCH_ID) {
            const me = m.payload?.data?.user_current?.[0];
            if (m.type === 'next' && typeof me?.userId === 'string') userId = me.userId;
            if (m.type === 'next' && m.payload?.data?.user_current?.[0]?.joined === true) {
              joinWatching = false;
              toUpstream(JSON.stringify({ id: JOIN_WATCH_ID, type: 'complete' }), false);
              markJoined();
            } else if (m.type === 'error' || m.type === 'complete') {
              joinWatching = false; // watch ended unexpectedly: release best-effort
              markJoined();
            }
            return; // the adapter's own watch frames never reach the client
          }
        }
        client.send(aliasById.size > 0 ? applyAliasToUpstream(text, aliasById) : text);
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
