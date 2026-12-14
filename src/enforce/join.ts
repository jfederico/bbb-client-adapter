import type { IncomingMessage } from 'node:http';
import type { AdapterConfig } from '../config.js';

/**
 * jfederico/bigbluebutton#7 — a join may name the client its user goes to.
 *
 * `join?...&client=<name>` sends the user to the URL the server allows for that name
 * (`allowedClientUrls`), with the same query parameters the default client gets
 * (`sessionToken=...`). No `client`, or `client=html5`, keeps the default client. Any other
 * name is refused with `invalidClient`. The stock server ignores `client`, so the adapter owns
 * the list and rewrites the join's `<url>` (redirect=false) or `Location` (redirect=true).
 */
export const JOIN_PATH = '/bigbluebutton/api/join';
export const CREATE_PATH = '/bigbluebutton/api/create';
export const END_PATH = '/bigbluebutton/api/end';

export type ClientChoice = { ok: true; target: string } | { ok: false; name: string };

/** A query parameter of an API call, or null when absent. */
export function queryParam(req: IncomingMessage, name: string): string | null {
  return new URL(req.url ?? '/', 'http://adapter').searchParams.get(name);
}

/**
 * Resolve a `client` name to a target URL (path or absolute), or refuse it. No name falls back
 * to `fallback` (the meeting's client, #13) or the default; `html5` is always the default.
 */
export function resolveClient(name: string | null, config: AdapterConfig, fallback?: string): ClientChoice {
  if (name == null || name === '') return { ok: true, target: fallback ?? config.defaultClientPath };
  if (name === 'html5') return { ok: true, target: config.defaultClientPath };
  const target = config.clients[name];
  return target ? { ok: true, target } : { ok: false, name };
}

/**
 * jfederico/bigbluebutton#13 — the client each meeting was created with, by external meetingID.
 * Set only when the server confirms the create (a duplicate create keeps the first choice, as the
 * server keeps the first meeting), cleared when an end succeeds; bounded, oldest evicted first.
 */
export class MeetingClients {
  private readonly byMeeting = new Map<string, string>();
  constructor(private readonly max = 10_000) {}
  get(meetingID: string | null): string | undefined {
    return meetingID ? this.byMeeting.get(meetingID) : undefined;
  }
  remember(meetingID: string, target: string): void {
    if (this.byMeeting.has(meetingID)) return;
    if (this.byMeeting.size >= this.max) {
      const oldest = this.byMeeting.keys().next().value;
      if (oldest !== undefined) this.byMeeting.delete(oldest);
    }
    this.byMeeting.set(meetingID, target);
  }
  forget(meetingID: string): void {
    this.byMeeting.delete(meetingID);
  }
}

/** The adapter's own origin as the client sees it (scheme from x-forwarded-proto, host from Host). */
export function adapterOrigin(req: IncomingMessage): string | undefined {
  const host = req.headers.host;
  if (!host) return undefined;
  const proto = String(req.headers['x-forwarded-proto'] ?? 'http').split(',')[0]!.trim();
  return `${proto === 'https' ? 'https' : 'http'}://${host}`;
}

/** The client URL a join hands the user: target (resolved against origin) + sessionToken. */
export function clientUrl(target: string, origin: string, token: string): string {
  const base = /^https?:\/\//i.test(target) ? target : `${origin}${target.startsWith('/') ? '' : '/'}${target}`;
  return `${base}${base.includes('?') ? '&' : '?'}sessionToken=${encodeURIComponent(token)}`;
}

/** The join's refusal for a client the server does not allow, shaped like bbb-web's errors. */
export function invalidClientXml(name: string): string {
  return (
    '<response><returncode>FAILED</returncode><messageKey>invalidClient</messageKey>' +
    `<message>The client ${xmlEscape(name)} is not one this server allows.</message></response>`
  );
}

/** Session token from a redirect=false join response. */
export function tokenFromXml(body: string): string | undefined {
  const m = body.match(/<session_token>([\s\S]*?)<\/session_token>/);
  if (m?.[1]?.trim()) return m[1].trim();
  const url = body.match(/<url>([\s\S]*?)<\/url>/)?.[1];
  return url ? tokenFromLocation(xmlUnescape(url.trim())) : undefined;
}

/** Session token from a redirect=true join's Location. */
export function tokenFromLocation(location: string): string | undefined {
  try {
    return new URL(location, 'http://adapter').searchParams.get('sessionToken') ?? undefined;
  } catch {
    return undefined;
  }
}

/** Replace the join response's `<url>` (XML-escaped). */
export function rewriteJoinXml(body: string, url: string): string {
  return body.replace(/<url>[\s\S]*?<\/url>/, () => `<url>${xmlEscape(url)}</url>`);
}

function xmlEscape(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function xmlUnescape(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}
