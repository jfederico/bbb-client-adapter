import { connectionStatusSettings, deepMerge, type JsonObject } from './enforce/settings.js';

export interface AdapterConfig {
  /** Port the adapter listens on (plain HTTP/WS). */
  port: number;
  /** Origin of the unmodified BBB server, e.g. https://10.127.24.105 (no trailing slash). */
  upstreamOrigin: string;
  /** Same origin as a ws/wss URL, derived from upstreamOrigin. */
  upstreamWsOrigin: string;
  /** Accept a self-signed upstream TLS certificate (dev servers). */
  insecureTls: boolean;
  /** Log WS frame sizes and direction. Never logs frame bodies. */
  logFrames: boolean;
  /**
   * Rewrite the GraphQL URLs the BBB API advertises (graphqlWebsocketUrl,
   * graphqlApiUrl) to point at the adapter, so a contract client that follows
   * them reaches the gateway instead of bypassing it.
   */
  rewriteAdvertised: boolean;
  /**
   * Where a join with no `client` (or client=html5) sends the user. A path is
   * resolved against the adapter's own origin; an absolute URL is used as-is.
   */
  defaultClientPath: string;
  /**
   * The clients a join may name (jfederico/bigbluebutton#7, `allowedClientUrls`):
   * name -> URL (a path resolved against the adapter origin, or an absolute URL).
   * A join naming anything else is refused with invalidClient.
   */
  clients: Record<string, string>;
  /**
   * Client builds the adapter serves itself, from ADAPTER_STATIC
   * (`/meet/=/path/to/dist,...`): URL prefix -> directory. Lets a separate client be same-origin
   * with the API it uses, with no change to the server's nginx.
   */
  staticDirs: Record<string, string>;
  /**
   * Client settings the server owns (#8, #15, #21), put in every create's
   * clientSettingsOverride so the unmodified server enforces them; null = leave
   * html5's settings alone. From ADAPTER_CLIENT_SETTINGS (JSON) with
   * ADAPTER_CONNECTION_STATUS (interval,warning,danger,critical) on top.
   */
  clientSettings: JsonObject | null;
  /**
   * The proposals the upstream server implements itself (jfederico/bigbluebutton issue numbers),
   * from ADAPTER_SERVER_CHANGES (`5,6,7` or `all`). The adapter leaves each of these to the
   * server instead of enforcing it a second time. Empty for an unmodified server.
   */
  serverChanges: ReadonlySet<number>;
  /**
   * Seconds a user waits between breakout "call moderator" calls (#20), from
   * ADAPTER_CALL_MODERATOR_COOLDOWN_SEC; 30 as html5; 0 disables it.
   */
  callModeratorCooldownSec: number;
}

/** The proposals the adapter can enforce, by issue number. */
export const KNOWN_CHANGES = [5, 6, 7, 8, 13, 15, 17, 18, 19, 20, 21] as const;

/** Parse ADAPTER_SERVER_CHANGES: issue numbers (with or without `#`), or `all`. */
export function parseServerChanges(spec: string): Set<number> {
  const out = new Set<number>();
  for (const part of spec.split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean)) {
    if (part.toLowerCase() === 'all') {
      KNOWN_CHANGES.forEach((n) => out.add(n));
      continue;
    }
    const n = Number(part.replace(/^#/, ''));
    if (!(KNOWN_CHANGES as readonly number[]).includes(n)) {
      throw new Error(`ADAPTER_SERVER_CHANGES: unknown change "${part}" (known: ${KNOWN_CHANGES.join(', ')}, all)`);
    }
    out.add(n);
  }
  return out;
}

function envBool(name: string, def: boolean): boolean {
  const v = process.env[name];
  if (v == null || v === '') return def;
  return /^(1|true|yes|on)$/i.test(v);
}

/**
 * Parse `name=url` entries separated by `,` or `;` (the shape of bbb-web's allowedClientUrls).
 * Only the first `=` splits, so a URL's own query string survives.
 */
function parseClients(spec: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of spec.split(/[,;]/)) {
    const e = entry.trim();
    const i = e.indexOf('=');
    if (i <= 0) continue;
    const name = e.slice(0, i).trim();
    const url = e.slice(i + 1).trim();
    if (name && url) out[name] = url;
  }
  return out;
}

/**
 * The settings the adapter puts in every create. A server with #15 and #21 owns its limits and
 * behaviours, and one with #8 its connection status, so those parts are left out for it.
 */
function loadClientSettings(serverChanges: ReadonlySet<number>): JsonObject | null {
  let out: JsonObject | null = null;
  const json = serverChanges.has(15) && serverChanges.has(21) ? '' : process.env.ADAPTER_CLIENT_SETTINGS;
  if (json && json.trim()) {
    const parsed: unknown = JSON.parse(json); // fail fast on a bad config
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('ADAPTER_CLIENT_SETTINGS must be a JSON object');
    }
    out = parsed as JsonObject;
  }
  const cs = process.env.ADAPTER_CONNECTION_STATUS;
  if (cs && cs.trim() && !serverChanges.has(8)) out = deepMerge(out ?? {}, connectionStatusSettings(cs));
  return out;
}

export function loadConfig(): AdapterConfig {
  const upstreamOrigin = (process.env.UPSTREAM_ORIGIN ?? 'https://127.0.0.1').replace(/\/+$/, '');
  const upstreamWsOrigin = upstreamOrigin.replace(/^http/, 'ws');
  const serverChanges = parseServerChanges(process.env.ADAPTER_SERVER_CHANGES ?? '');
  return {
    port: Number(process.env.ADAPTER_PORT ?? 3100),
    upstreamOrigin,
    upstreamWsOrigin,
    insecureTls: envBool('UPSTREAM_INSECURE_TLS', true),
    logFrames: envBool('LOG_FRAMES', false),
    rewriteAdvertised: envBool('REWRITE_ADVERTISED_URLS', true),
    defaultClientPath: process.env.ADAPTER_DEFAULT_CLIENT ?? '/html5client/',
    clients: parseClients(process.env.ADAPTER_CLIENTS ?? 'conformance=/html5client/?client=conformance'),
    clientSettings: loadClientSettings(serverChanges),
    serverChanges,
    callModeratorCooldownSec: Number(process.env.ADAPTER_CALL_MODERATOR_COOLDOWN_SEC ?? 30),
    staticDirs: parseStatic(process.env.ADAPTER_STATIC ?? ''),
  };
}

function parseStatic(spec: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of spec.split(',').map((x) => x.trim()).filter(Boolean)) {
    const i = part.indexOf('=');
    const prefix = part.slice(0, i).trim();
    const dir = part.slice(i + 1).trim();
    if (i <= 0 || !prefix.startsWith('/') || !prefix.endsWith('/') || !dir) {
      throw new Error(`ADAPTER_STATIC: expected /prefix/=directory, got "${part}"`);
    }
    out[prefix] = dir;
  }
  return out;
}
