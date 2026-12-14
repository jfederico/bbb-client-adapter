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

function loadClientSettings(): JsonObject | null {
  let out: JsonObject | null = null;
  const json = process.env.ADAPTER_CLIENT_SETTINGS;
  if (json && json.trim()) {
    const parsed: unknown = JSON.parse(json); // fail fast on a bad config
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('ADAPTER_CLIENT_SETTINGS must be a JSON object');
    }
    out = parsed as JsonObject;
  }
  const cs = process.env.ADAPTER_CONNECTION_STATUS;
  if (cs && cs.trim()) out = deepMerge(out ?? {}, connectionStatusSettings(cs));
  return out;
}

export function loadConfig(): AdapterConfig {
  const upstreamOrigin = (process.env.UPSTREAM_ORIGIN ?? 'https://127.0.0.1').replace(/\/+$/, '');
  const upstreamWsOrigin = upstreamOrigin.replace(/^http/, 'ws');
  return {
    port: Number(process.env.ADAPTER_PORT ?? 3100),
    upstreamOrigin,
    upstreamWsOrigin,
    insecureTls: envBool('UPSTREAM_INSECURE_TLS', true),
    logFrames: envBool('LOG_FRAMES', false),
    rewriteAdvertised: envBool('REWRITE_ADVERTISED_URLS', true),
    defaultClientPath: process.env.ADAPTER_DEFAULT_CLIENT ?? '/html5client/',
    clients: parseClients(process.env.ADAPTER_CLIENTS ?? 'conformance=/html5client/?client=conformance'),
    clientSettings: loadClientSettings(),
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
