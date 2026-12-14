import httpProxy from 'http-proxy';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import type { AdapterConfig } from './config.js';
import {
  CREATE_PATH,
  END_PATH,
  JOIN_PATH,
  MeetingClients,
  adapterOrigin,
  clientUrl,
  queryParam,
  resolveClient,
  invalidClientXml,
  rewriteJoinXml,
  tokenFromLocation,
  tokenFromXml,
} from './enforce/join.js';
import { injectClientSettings, type JsonObject } from './enforce/settings.js';
import { log } from './log.js';

const API_PREFIX = '/bigbluebutton/api';

/**
 * Transparent HTTP reverse proxy to the unmodified BBB server. In Phase 1 this
 * carries the join / session-token flow (/bigbluebutton/api/...), the heartbeat
 * (/bigbluebutton/rtt-check) and anything else the client needs, unchanged —
 * except that:
 *  - it rewrites the GraphQL URLs the API advertises so a client that follows
 *    them reaches the adapter, not the server directly, and
 *  - a join sends the user to the client it names (#7), or else to the client its
 *    meeting was created with (#13), on the adapter's origin, and
 *  - a create carries the client settings the server owns (#8), in its
 *    clientSettingsOverride module, so the unmodified server enforces them.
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
  /** Create requests in flight that named a client -> the meeting and its client (#13). */
  const createChoices = new WeakMap<IncomingMessage, { meetingID: string; target: string }>();
  /** End requests in flight -> the meeting whose client choice to forget once it ends. */
  const endRequests = new WeakMap<IncomingMessage, string>();
  const meetingClients = new MeetingClients();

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
    const createChoice = isApiText ? createChoices.get(request) : undefined;
    const endedMeeting = isApiText ? endRequests.get(request) : undefined;
    if (!rewriteJoin && !rewriteUrls && !createChoice && endedMeeting === undefined) {
      // Stream everything else through untouched.
      out.writeHead(status, proxyRes.headers);
      proxyRes.pipe(out);
      return;
    }

    const chunks: Buffer[] = [];
    proxyRes.on('data', (c: Buffer) => chunks.push(c));
    proxyRes.on('end', () => {
      let body = Buffer.concat(chunks).toString('utf8');
      const success = /<returncode>SUCCESS<\/returncode>/.test(body);
      // #13: remember the meeting's client only once the server has created the meeting, and
      // forget it only once the server has ended it (a forged call cannot change either).
      if (createChoice && success) meetingClients.remember(createChoice.meetingID, createChoice.target);
      if (endedMeeting !== undefined && success) meetingClients.forget(endedMeeting);
      // #7, redirect=false: the join's <url> names the chosen client, on the adapter's origin.
      if (rewriteJoin && joinTarget !== undefined && origin && success) {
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

  /** Forward a create with the server's client settings merged into its POST body (#8). */
  function proxyCreateWithSettings(req: IncomingMessage, res: ServerResponse, settings: JsonObject): void {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('error', (e) => {
      log.warn('create body read error', e.message);
      if (!res.headersSent) res.writeHead(400);
      res.end();
    });
    req.on('end', () => {
      const original = Buffer.concat(chunks);
      const body = injectClientSettings(original.toString('utf8'), settings);
      if (body === null) {
        log.warn('create body is not a <modules> document the adapter can extend; forwarded unchanged');
        proxy.web(req, res, { buffer: Readable.from([original]) });
        return;
      }
      const buf = Buffer.from(body, 'utf8');
      // bbb-web reads modules only from a request body; its checksum covers the query string only.
      req.method = 'POST';
      req.headers['content-type'] = 'application/xml; charset=utf-8';
      req.headers['content-length'] = String(buf.length);
      delete req.headers['transfer-encoding'];
      proxy.web(req, res, { buffer: Readable.from([buf]) });
    });
  }

  function web(req: IncomingMessage, res: ServerResponse): void {
    const path = (req.url ?? '').split('?')[0];
    // Force an uncompressed API response so the join URL and advertised URLs can be rewritten.
    if ((req.url ?? '').startsWith(API_PREFIX)) delete req.headers['accept-encoding'];
    const refuse = (call: string, name: string): void => {
      // Refused before it reaches the server: no user joined, no meeting created, for a client
      // the server cannot use.
      log.info(`${call} refused: client "${name}" is not allowed`);
      res.writeHead(200, { 'content-type': 'text/xml;charset=utf-8' });
      res.end(invalidClientXml(name));
    };
    if (path === JOIN_PATH) {
      // The join's own client wins; with none, the meeting's (#13); else the default.
      const meetingClient = meetingClients.get(queryParam(req, 'meetingID'));
      const choice = resolveClient(queryParam(req, 'client'), config, meetingClient);
      // An empty target is a meeting whose client only the server knows (#13): keep the server's URL.
      if (choice.ok) {
        if (choice.target) joinTargets.set(req, choice.target);
      } else if (!config.serverChanges.has(7)) {
        return refuse('join', choice.name);
      }
      // With #7 the server has its own allowedClientUrls: a name the adapter does not serve goes to
      // it, and the server's answer (its client URL, or invalidClient) reaches the caller unchanged.
    } else if (path === CREATE_PATH) {
      const name = queryParam(req, 'client');
      const meetingID = queryParam(req, 'meetingID');
      if (name) {
        const choice = resolveClient(name, config);
        if (choice.ok) {
          if (meetingID) createChoices.set(req, { meetingID, target: choice.target });
        } else if (!config.serverChanges.has(13)) {
          return refuse('create', choice.name);
        } else if (meetingID) {
          // With #13 the server decides whether the create's client is allowed, and the meeting's
          // joins keep the server's client URL (remembered as an empty target).
          createChoices.set(req, { meetingID, target: '' });
        }
      }
      // A caller's clientSettingsOverrideJsonUrl takes precedence in bbb-web: add nothing then.
      if (config.clientSettings && !queryParam(req, 'clientSettingsOverrideJsonUrl')) {
        proxyCreateWithSettings(req, res, config.clientSettings);
        return;
      }
    } else if (path === END_PATH) {
      const meetingID = queryParam(req, 'meetingID');
      if (meetingID) endRequests.set(req, meetingID);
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
