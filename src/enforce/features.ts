import http from 'node:http';
import https from 'node:https';
import type { AdapterConfig } from '../config.js';

/**
 * The meeting's disabled features, as the server sees them (#17, #18): read from the server's
 * own `meetingStaticData` (graphqlApiUrl, the same call html5 makes) with the connection's
 * session token and cookie. It reflects the create's `disabledFeatures` and any server default,
 * and survives an adapter restart. Resolves to null when it cannot be read, so callers fail open.
 */
const STATIC_DATA_PATH = process.env.UPSTREAM_GRAPHQL_API_PATH ?? '/api/rest';
const TIMEOUT_MS = 5000;

export function fetchDisabledFeatures(
  config: AdapterConfig,
  sessionToken: string,
  cookie: string | undefined,
): Promise<Set<string> | null> {
  return new Promise((resolve) => {
    let url: URL;
    try {
      url = new URL(`${config.upstreamOrigin}${STATIC_DATA_PATH}/meetingStaticData`);
    } catch {
      resolve(null);
      return;
    }
    const lib = url.protocol === 'https:' ? https : http;
    const req = lib.get(
      url,
      {
        headers: { 'x-session-token': sessionToken, ...(cookie ? { cookie } : {}), accept: 'application/json' },
        rejectUnauthorized: !config.insecureTls,
        timeout: TIMEOUT_MS,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          if (res.statusCode !== 200) return resolve(null);
          try {
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
              meeting?: Array<{ disabledFeatures?: unknown }>;
            };
            const list = body.meeting?.[0]?.disabledFeatures;
            resolve(Array.isArray(list) ? new Set(list.map(String)) : null);
          } catch {
            resolve(null);
          }
        });
        res.on('error', () => resolve(null));
      },
    );
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(null));
  });
}

/** The X-Session-Token of a connection_init frame (header names are case-insensitive), if any. */
export function sessionTokenOf(text: string): string | undefined {
  try {
    const msg = JSON.parse(text) as { type?: unknown; payload?: { headers?: Record<string, unknown> } };
    if (msg.type !== 'connection_init') return undefined;
    for (const [k, v] of Object.entries(msg.payload?.headers ?? {})) {
      if (k.toLowerCase() === 'x-session-token' && typeof v === 'string' && v) return v;
    }
  } catch {
    /* not JSON */
  }
  return undefined;
}
