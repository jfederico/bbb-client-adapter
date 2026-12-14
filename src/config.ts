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
}

function envBool(name: string, def: boolean): boolean {
  const v = process.env[name];
  if (v == null || v === '') return def;
  return /^(1|true|yes|on)$/i.test(v);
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
  };
}
