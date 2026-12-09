import { createHash, createHmac, timingSafeEqual } from 'crypto';

/**
 * Group calls go through Cloudflare's meeting server (Realtime SFU). Each
 * person's browser keeps one connection to it (a "session"): it sends its own
 * mic/camera/screen up once, and pulls down everyone else's. Only this server
 * may talk to Cloudflare (the app secret stays here), so the browser asks us
 * and we pass the request on.
 *
 * Those pass-through requests never touch the database. Instead the browser
 * carries a short-lived call pass (signed here when it joins) naming its call
 * and session, and each person in the roster carries a ticket that only works
 * with a pass for the same call — so nobody can listen in on a call they
 * weren't let into, even if they learn a session id.
 *
 * Env: CF_REALTIME_APP_ID and CF_REALTIME_APP_SECRET (Cloudflare dashboard →
 * Realtime → SFU → your app).
 */

const API = 'https://rtc.live.cloudflare.com/v1/apps';
const TIMEOUT_MS = 8000;
/** A call pass lasts this long; the browser gets a fresh one when it runs out. */
export const PASS_TTL_S = 30 * 60;

export interface SfuTrack {
  location?: 'local' | 'remote';
  mid?: string;
  trackName?: string;
  sessionId?: string;
  status?: string;
  errorCode?: string;
  errorDescription?: string;
}

export interface SfuAnswer {
  sessionDescription?: { type: 'offer' | 'answer'; sdp: string };
  tracks?: SfuTrack[];
  requiresImmediateRenegotiation?: boolean;
  errorCode?: string;
  errorDescription?: string;
}

/** Cloudflare refused or didn't answer. `status` is what to tell the browser. */
export class SfuError extends Error {
  constructor(
    message: string,
    public readonly status = 502,
  ) {
    super(message);
  }
}

export interface CallPass {
  /** company */
  c: number;
  /** the call (its chat message id) */
  k: number;
  /** the person */
  u: number;
  /** their session on the meeting server */
  s: string;
  /** expires (unix seconds) */
  e: number;
}

const b64u = (buf: Buffer) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const sameText = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/** The signing key: derived from the app secret, never the secret itself. */
export const passKey = (appSecret: string) => createHash('sha256').update(`samebook-call-pass:${appSecret}`).digest();

export const signPass = (key: Buffer, p: Omit<CallPass, 'e'>, now = Date.now()): { pass: string; expires_in: number } => {
  const body = b64u(Buffer.from(JSON.stringify({ ...p, e: Math.floor(now / 1000) + PASS_TTL_S })));
  return { pass: `${body}.${b64u(createHmac('sha256', key).update(`pass.${body}`).digest())}`, expires_in: PASS_TTL_S };
};

/** The pass, if it's genuine and still valid; null otherwise. */
export const readPass = (key: Buffer, raw: unknown, now = Date.now()): CallPass | null => {
  if (typeof raw !== 'string' || raw.length > 600) return null;
  const [body, sig] = raw.split('.');
  if (!body || !sig || !sameText(sig, b64u(createHmac('sha256', key).update(`pass.${body}`).digest()))) return null;
  try {
    const p = JSON.parse(Buffer.from(body.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
    if (!p || typeof p !== 'object' || !(Number(p.e) * 1000 > now)) return null;
    return { c: Number(p.c), k: Number(p.k), u: Number(p.u), s: String(p.s), e: Number(p.e) };
  } catch {
    return null;
  }
};

/** A session's ticket within one call: only a pass for that same call can use it. */
export const ticketFor = (key: Buffer, callId: number, session: string) =>
  b64u(createHmac('sha256', key).update(`ticket.${Number(callId)}.${session}`).digest()).slice(0, 22);

export const ticketOk = (key: Buffer, callId: number, session: string, ticket: unknown) =>
  typeof ticket === 'string' && sameText(ticket, ticketFor(key, callId, session));

/** Thin client for Cloudflare's meeting-server API (one request each, with a timeout). */
export class SfuClient {
  constructor(
    private readonly appId: string,
    private readonly secret: string,
  ) {}

  private async call(method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown): Promise<SfuAnswer & Record<string, any>> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    let res: Response;
    try {
      res = await fetch(`${API}/${encodeURIComponent(this.appId)}/${path}`, {
        method,
        headers: { authorization: `Bearer ${this.secret}`, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: ctrl.signal,
      });
    } catch (err: any) {
      throw new SfuError(err?.name === 'AbortError' ? "The call server didn't answer in time — try again" : "Couldn't reach the call server — try again", 504);
    } finally {
      clearTimeout(timer);
    }
    const data: any = await res.json().catch(() => ({}));
    // A session whose page has gone answers 410 "session_error" (after waiting ~5 s for it).
    if (res.status === 404 || res.status === 410) throw new SfuError('That call connection has closed — rejoin the call', 410);
    if (!res.ok || data?.errorCode) {
      throw new SfuError(`The call server refused (${data?.errorCode || res.status}${data?.errorDescription ? `: ${String(data.errorDescription).slice(0, 120)}` : ''})`, res.status >= 500 ? 502 : 409);
    }
    return data || {};
  }

  /** A new session (one per person per call). */
  async newSession(): Promise<string> {
    const r = await this.call('POST', 'sessions/new');
    if (typeof r.sessionId !== 'string') throw new SfuError("The call server didn't open a connection — try again");
    return r.sessionId;
  }

  /** Sends this person's own tracks up (their offer → Cloudflare's answer). */
  push(session: string, sdp: string, tracks: { mid: string; trackName: string }[]) {
    return this.call('POST', `sessions/${encodeURIComponent(session)}/tracks/new`, {
      sessionDescription: { type: 'offer', sdp },
      tracks: tracks.map((t) => ({ location: 'local', mid: t.mid, trackName: t.trackName })),
    });
  }

  /** Pulls other people's tracks down (Cloudflare answers with an offer when it needs one). */
  pull(session: string, tracks: { sessionId: string; trackName: string }[]) {
    return this.call('POST', `sessions/${encodeURIComponent(session)}/tracks/new`, {
      tracks: tracks.map((t) => ({ location: 'remote', sessionId: t.sessionId, trackName: t.trackName })),
    });
  }

  /** The browser's answer to Cloudflare's offer. */
  renegotiate(session: string, sdp: string) {
    return this.call('PUT', `sessions/${encodeURIComponent(session)}/renegotiate`, { sessionDescription: { type: 'answer', sdp } });
  }

  /** Stops tracks: with the browser's offer (it gets an answer back), or forced from here (no SDP). */
  close(session: string, mids: string[], sdp: string | null) {
    return this.call('PUT', `sessions/${encodeURIComponent(session)}/tracks/close`, {
      tracks: mids.map((mid) => ({ mid })),
      force: !sdp,
      ...(sdp ? { sessionDescription: { type: 'offer', sdp } } : {}),
    });
  }

  /**
   * What a session has (null when it's gone). Cloudflare answers a session it
   * no longer knows with a 500 "Backend error", not a 404 — so ask this only
   * after another request has just worked (Cloudflare is up), and treat an
   * error answer as "gone". No answer at all (timeout) throws: we can't tell.
   */
  async session(session: string): Promise<{ tracks: SfuTrack[] } | null> {
    try {
      const r = await this.call('GET', `sessions/${encodeURIComponent(session)}`);
      return { tracks: Array.isArray(r.tracks) ? r.tracks : [] };
    } catch (err) {
      if (err instanceof SfuError && (err.status === 410 || err.status === 502)) return null;
      throw err;
    }
  }
}
