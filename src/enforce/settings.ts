/**
 * Server-owned client settings (jfederico/bigbluebutton#8, and the base for #15/#21).
 *
 * On a stock server, akka-apps grades a heartbeat's RTT from the meeting's client settings
 * (`public.stats.rtt.*`), and Postgres decides "not responding" from them too
 * (`public.stats.interval + public.stats.rtt.critical`, trigger on user_connectionStatus).
 * Those settings are html5's settings.yml unless the create call overrides them. The adapter
 * owns the values instead: it puts them in the create's `clientSettingsOverride` module (POST
 * body; bbb-web's checksum covers only the query string), so the unmodified server grades with
 * them and html5 reads them from the meeting's settings like any other value.
 *
 * Needs `allowOverrideClientSettingsOnCreateCall=true` in bbb-web. A caller's own override wins
 * key by key; a caller's `clientSettingsOverrideJsonUrl` takes precedence in bbb-web, so then the
 * adapter adds nothing.
 */
export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
export type JsonObject = { [k: string]: Json };

const MODULE_RE = /<module\s+name\s*=\s*["']clientSettingsOverride["']\s*>([\s\S]*?)<\/module>/;

function isObject(v: unknown): v is JsonObject {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Deep-merge `top` over `base` (objects merge, anything else in `top` replaces). */
export function deepMerge(base: JsonObject, top: JsonObject): JsonObject {
  const out: JsonObject = { ...base };
  for (const [k, v] of Object.entries(top)) {
    const b = out[k];
    out[k] = isObject(b) && isObject(v) ? deepMerge(b, v) : v;
  }
  return out;
}

/** `interval,warning,danger,critical` (ms) -> { public: { stats: { interval, rtt } } }. */
export function connectionStatusSettings(spec: string): JsonObject {
  const parts = spec.split(',').map((p) => Number(p.trim()));
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n) || n <= 0)) {
    throw new Error(`ADAPTER_CONNECTION_STATUS must be interval,warning,danger,critical in ms; got "${spec}"`);
  }
  const [interval, warning, danger, critical] = parts as [number, number, number, number];
  if (!(warning < danger && danger < critical)) {
    throw new Error(`ADAPTER_CONNECTION_STATUS levels must rise: warning < danger < critical; got "${spec}"`);
  }
  return { public: { stats: { interval, rtt: { warning, danger, critical } } } };
}

function cdata(text: string): string {
  return `<![CDATA[${text.replace(/]]>/g, ']]]]><![CDATA[>')}]]>`;
}

function moduleText(raw: string): string {
  const t = raw.trim();
  const m = t.match(/^<!\[CDATA\[([\s\S]*)\]\]>$/);
  if (m) return m[1]!.replace(/]]]]><!\[CDATA\[>/g, ']]>');
  return t
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/**
 * The create's request body with the server's settings in its clientSettingsOverride module,
 * merged under any override the caller already sent. Returns null when the body cannot be
 * changed safely (unparseable caller override, or a body that is not a <modules> document), so
 * the create is forwarded as the caller sent it.
 */
export function injectClientSettings(body: string, server: JsonObject): string | null {
  const trimmed = body.trim();
  if (trimmed === '') {
    return `<?xml version="1.0" encoding="UTF-8"?><modules><module name="clientSettingsOverride">${cdata(
      JSON.stringify(server),
    )}</module></modules>`;
  }
  const existing = trimmed.match(MODULE_RE);
  if (existing) {
    let caller: unknown;
    try {
      caller = JSON.parse(moduleText(existing[1]!));
    } catch {
      return null; // bbb-web will report the caller's own bad JSON
    }
    if (!isObject(caller)) return null;
    const merged = deepMerge(server, caller);
    return trimmed.replace(MODULE_RE, () => `<module name="clientSettingsOverride">${cdata(JSON.stringify(merged))}</module>`);
  }
  if (!/<\/modules>\s*$/.test(trimmed)) return null;
  return trimmed.replace(
    /<\/modules>\s*$/,
    () => `<module name="clientSettingsOverride">${cdata(JSON.stringify(server))}</module></modules>`,
  );
}
