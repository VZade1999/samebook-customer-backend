// SameBook live relay — Chat & Meetings.
//
// The SameBook backend runs on Vercel, which can't keep connections open. This
// Worker does only that: browsers keep a WebSocket here, and the backend asks
// it to push events ("new message in chat 12") to some people. It never sees
// the database, and every event it pushes was saved by the backend first, so
// if it's down nothing is lost — pages catch up on refresh.
//
// Routes
//   GET  /connect?token=…  WebSocket. token = short-lived HS256 JWT from the
//                          backend (GET /connect/live): { c: company, u: user }.
//   POST /publish          From the backend only, signed with HMAC-SHA256 of
//                          "<x-sb-ts>.<body>" using REALTIME_SECRET.
//                          Body: { company_id, user_ids: number[], event }.
//   GET  /health
//
// One Durable Object per company ("c<id>") holds that company's sockets, so
// companies never see each other. Sockets use the hibernation API: an open
// but quiet connection costs nothing.
//
// From the browser (all optional, all within the company):
//   {"t":"ping"}                                   → {"t":"pong"} (auto, no wake-up)
//   {"t":"typing","conversation_id":12,"to":[3,4],"on":true}
//   {"t":"status","s":"away"|"online"}
//   {"t":"presence"}                               → {"t":"presence","presence":{…}}
//   {"t":"signal","to":4,"data":{…}}               → call set-up (step 3)

import { DurableObject } from 'cloudflare:workers';

export interface Env {
  HUB: DurableObjectNamespace<CompanyHub>;
  REALTIME_SECRET: string;
}

type Status = 'online' | 'away';
interface SocketInfo {
  u: number;
  s: Status;
}

const enc = new TextEncoder();
const MAX_FRAME = 16 * 1024;
const MAX_TARGETS = 256;
/** Messages one socket may send per 10 s before it is closed (protects the free daily limit). */
const MAX_PER_WINDOW = 60;

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });

function b64urlToBytes(s: string): Uint8Array {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function hexToBytes(hex: string): Uint8Array | null {
  if (!/^[0-9a-f]{64}$/i.test(hex)) return null;
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

async function hmacKey(secret: string) {
  return crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
}

/** The backend's connect token: HS256, audience samebook-realtime, not expired. */
async function verifyToken(token: string | null, secret: string): Promise<{ c: number; u: number } | null> {
  if (!token || !secret) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const header = JSON.parse(new TextDecoder().decode(b64urlToBytes(parts[0])));
    if (header.alg !== 'HS256') return null;
    const ok = await crypto.subtle.verify('HMAC', await hmacKey(secret), b64urlToBytes(parts[2]), enc.encode(`${parts[0]}.${parts[1]}`));
    if (!ok) return null;
    const p = JSON.parse(new TextDecoder().decode(b64urlToBytes(parts[1])));
    const now = Math.floor(Date.now() / 1000);
    if (typeof p.exp !== 'number' || p.exp < now) return null;
    if (p.aud !== 'samebook-realtime') return null;
    const c = Number(p.c);
    const u = Number(p.u);
    return Number.isInteger(c) && c > 0 && Number.isInteger(u) && u > 0 ? { c, u } : null;
  } catch {
    return null;
  }
}

/** A publish from the backend: fresh (5 min) and signed with the shared secret. */
async function verifyPublish(req: Request, body: string, secret: string): Promise<boolean> {
  const ts = Number(req.headers.get('x-sb-ts'));
  const sig = hexToBytes(req.headers.get('x-sb-sig') || '');
  if (!secret || !sig || !Number.isFinite(ts) || Math.abs(Date.now() / 1000 - ts) > 300) return false;
  return crypto.subtle.verify('HMAC', await hmacKey(secret), sig, enc.encode(`${ts}.${body}`));
}

const ids = (raw: unknown): number[] =>
  Array.isArray(raw)
    ? [...new Set(raw.map(Number))].filter((n) => Number.isInteger(n) && n > 0).slice(0, MAX_TARGETS)
    : [];

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);

    if (url.pathname === '/health') return json({ ok: true });

    if (url.pathname === '/connect') {
      if (req.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return new Response('Expected a WebSocket', { status: 426 });
      const who = await verifyToken(url.searchParams.get('token'), env.REALTIME_SECRET);
      if (!who) return new Response('Unauthorized', { status: 401 });
      const headers = new Headers(req.headers);
      headers.set('x-sb-user', String(who.u));
      const hub = env.HUB.get(env.HUB.idFromName(`c${who.c}`));
      return hub.fetch(new Request('https://hub/connect', { method: 'GET', headers }));
    }

    if (url.pathname === '/publish' && req.method === 'POST') {
      const body = await req.text();
      if (body.length > 256 * 1024) return json({ error: 'too large' }, 413);
      if (!(await verifyPublish(req, body, env.REALTIME_SECRET))) return json({ error: 'unauthorized' }, 401);
      let p: any;
      try {
        p = JSON.parse(body);
      } catch {
        return json({ error: 'bad json' }, 400);
      }
      const company = Number(p?.company_id);
      if (!Number.isInteger(company) || company <= 0 || !p?.event?.t) return json({ error: 'bad request' }, 400);
      const hub = env.HUB.get(env.HUB.idFromName(`c${company}`));
      return hub.fetch(
        new Request('https://hub/publish', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ user_ids: ids(p.user_ids), event: p.event }),
        }),
      );
    }

    return new Response('Not found', { status: 404 });
  },
} satisfies ExportedHandler<Env>;

/** One company's open sockets. Each socket is tagged "u<userId>". */
export class CompanyHub extends DurableObject<Env> {
  /** Messages per socket in the current 10 s window (in memory; resets on hibernation, which is fine). */
  private counts = new WeakMap<WebSocket, { at: number; n: number }>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Keep-alive pings are answered without waking the object up.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"t":"ping"}', '{"t":"pong"}'));
  }

  private info(ws: WebSocket): SocketInfo | null {
    try {
      return (ws.deserializeAttachment() as SocketInfo) || null;
    } catch {
      return null;
    }
  }

  private open(): WebSocket[] {
    return this.ctx.getWebSockets().filter((ws) => ws.readyState === WebSocket.OPEN);
  }

  /** Everyone connected: online if any of their tabs is active, else away. */
  private presence(): Record<string, Status> {
    const out: Record<string, Status> = {};
    for (const ws of this.open()) {
      const i = this.info(ws);
      if (!i) continue;
      if (i.s === 'online' || !out[i.u]) out[i.u] = i.s;
    }
    return out;
  }

  private statusOf(userId: number, skip?: WebSocket): Status | 'offline' {
    let status: Status | 'offline' = 'offline';
    for (const ws of this.ctx.getWebSockets(`u${userId}`)) {
      if (ws === skip || ws.readyState !== WebSocket.OPEN) continue;
      const s = this.info(ws)?.s || 'online';
      if (s === 'online') return 'online';
      status = 'away';
    }
    return status;
  }

  private sendTo(userIds: number[], event: unknown, skip?: WebSocket): number {
    const text = JSON.stringify(event);
    let sent = 0;
    for (const id of userIds) {
      for (const ws of this.ctx.getWebSockets(`u${id}`)) {
        if (ws === skip) continue;
        try {
          ws.send(text);
          sent++;
        } catch {
          // closing socket: skip
        }
      }
    }
    return sent;
  }

  private broadcast(event: unknown, skip?: WebSocket) {
    const text = JSON.stringify(event);
    for (const ws of this.open()) {
      if (ws === skip) continue;
      try {
        ws.send(text);
      } catch {
        // closing socket: skip
      }
    }
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);

    if (url.pathname === '/connect') {
      const u = Number(req.headers.get('x-sb-user'));
      if (!Number.isInteger(u) || u <= 0) return new Response('Unauthorized', { status: 401 });
      const before = this.statusOf(u);
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.ctx.acceptWebSocket(server, [`u${u}`]);
      server.serializeAttachment({ u, s: 'online' } satisfies SocketInfo);
      server.send(JSON.stringify({ t: 'hello', user_id: u, presence: this.presence() }));
      if (before !== 'online') this.broadcast({ t: 'presence.update', user_id: u, status: 'online' }, server);
      return new Response(null, { status: 101, webSocket: client });
    }

    if (url.pathname === '/publish') {
      const p = (await req.json()) as { user_ids: number[]; event: unknown };
      return json({ sent: this.sendTo(ids(p.user_ids), p.event) });
    }

    return new Response('Not found', { status: 404 });
  }

  async webSocketMessage(ws: WebSocket, data: string | ArrayBuffer) {
    if (typeof data !== 'string' || data.length > MAX_FRAME) return;
    // Too chatty: close it (the page reconnects with a fresh token).
    const now = Date.now();
    const c = this.counts.get(ws);
    if (!c || now - c.at > 10_000) this.counts.set(ws, { at: now, n: 1 });
    else if (++c.n > MAX_PER_WINDOW) {
      try {
        ws.close(4008, 'Too many messages');
      } catch {
        // already closing
      }
      return;
    }
    let m: any;
    try {
      m = JSON.parse(data);
    } catch {
      return;
    }
    const me = this.info(ws);
    if (!me) return;

    switch (m?.t) {
      case 'typing': {
        const conv = Number(m.conversation_id);
        if (!Number.isInteger(conv) || conv <= 0) return;
        const to = ids(m.to).filter((id) => id !== me.u);
        this.sendTo(to, { t: 'typing', conversation_id: conv, user_id: me.u, on: m.on !== false });
        return;
      }
      case 'status': {
        const s: Status = m.s === 'away' ? 'away' : 'online';
        if (s === me.s) return;
        const before = this.statusOf(me.u);
        ws.serializeAttachment({ ...me, s } satisfies SocketInfo);
        const after = this.statusOf(me.u);
        if (after !== before) this.broadcast({ t: 'presence.update', user_id: me.u, status: after }, ws);
        return;
      }
      case 'presence': {
        ws.send(JSON.stringify({ t: 'presence', presence: this.presence() }));
        return;
      }
      case 'signal': {
        // Call set-up between two people of this company (offer/answer/ICE).
        const to = Number(m.to);
        if (!Number.isInteger(to) || to <= 0 || to === me.u) return;
        if (JSON.stringify(m.data ?? null).length > MAX_FRAME) return;
        this.sendTo([to], { t: 'signal', from: me.u, data: m.data ?? null });
        return;
      }
      default:
        return;
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string) {
    this.gone(ws);
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code, reason);
    } catch {
      // the runtime already answered the close
    }
  }

  async webSocketError(ws: WebSocket) {
    this.gone(ws);
  }

  /** When someone's last tab goes, tell the company they're offline. */
  private gone(ws: WebSocket) {
    const me = this.info(ws);
    if (!me) return;
    if (this.statusOf(me.u, ws) === 'offline') this.broadcast({ t: 'presence.update', user_id: me.u, status: 'offline' }, ws);
  }
}
