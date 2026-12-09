import { Injectable } from '@nestjs/common';
import { AppLogger } from '../common/logger/logger.service';
import { NotificationsService } from '../notifications/notifications.service';
import { ChatService } from './chat.service';
import { ConnectDb, ConnectError, bad, notFound, parseMeta } from './connect-db';
import {
  Actor,
  CallAction,
  CallInfo,
  CallMember,
  GROUP_CALL_MAX,
  GROUP_RING_SECONDS,
  RING_SECONDS,
  callNow,
  callOf,
  isDevice,
  isLiveCall,
  isSession,
  joinCall,
  leaveCall,
  newGroupCall,
  nextCall,
} from './connect.rules';
import { RealtimeService } from './realtime.service';
import { GUEST_ID_BASE } from './meetings.rules';
import { CallPass, SfuClient, SfuError, passKey, readPass, signPass, ticketFor, ticketOk } from './sfu';

/** A group-call member who joined longer ago than this should have sound flowing; if not, their page is gone. */
const PROBE_AFTER_MS = 45_000;
const SDP_MAX = 60_000;
const MID = /^[A-Za-z0-9_-]{1,40}$/;
const TRACK = /^[a-z0-9-]{1,40}$/;
/** Guests in a call (they hear its changes through the relay too). */
const guestsIn = (c: CallInfo | null | undefined): number[] => (c?.members || []).filter((m) => m.g).map((m) => m.u);
const sdpOf = (v: unknown) => (typeof v === 'string' && v.length > 10 && v.length <= SDP_MAX ? v : null);

/** Free and unlimited; enough on most networks. */
const STUN = { urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.cloudflare.com:443'] };
/** Relay passwords last this long (a call longer than this keeps its connection). */
const TURN_TTL_S = 4 * 3600;
const TURN_TIMEOUT_MS = 3000;

export interface IceServer {
  urls: string[] | string;
  username?: string;
  credential?: string;
}

/**
 * 1-to-1 voice and video calls. The two browsers connect to each other
 * directly (WebRTC) and set that up through the live relay, so the media
 * never touches this server or the database. Here we only:
 *  - record the call as a chat message (kind CALL): ringing → answered /
 *    declined / missed → ended with how long it lasted, so the history and
 *    missed calls are right even if a page closes mid-call;
 *  - tell both people's tabs about each change (msg.new / msg.edit);
 *  - hand out the network addresses to try: Cloudflare's free STUN, plus a
 *    TURN relay (for strict mobile and office networks) when the company's
 *    Cloudflare TURN key is set (CF_TURN_KEY_ID + CF_TURN_KEY_SECRET).
 */
@Injectable()
export class ChatCallsService {
  private lastTurnFailure = 0;
  private sfuCache: { sig: string; client: SfuClient; key: Buffer } | null = null;

  constructor(
    private readonly db: ConnectDb,
    private readonly chat: ChatService,
    private readonly live: RealtimeService,
    private readonly notifications: NotificationsService,
    private readonly appLogger: AppLogger,
  ) {
    // Someone taken out of a group (or leaving it) drops out of its call too.
    this.chat.beforeRemove.push((a, convId, userId) => this.removedFromChat(a, convId, userId));
  }

  /** The meeting server for group calls, when its app is set (CF_REALTIME_APP_ID + CF_REALTIME_APP_SECRET). */
  private get sfu(): { client: SfuClient; key: Buffer } | null {
    const id = (process.env.CF_REALTIME_APP_ID || '').trim();
    const secret = (process.env.CF_REALTIME_APP_SECRET || '').trim();
    if (!/^[A-Za-z0-9_-]{8,}$/.test(id) || secret.length < 16) return null;
    const sig = `${id}:${secret.length}:${secret.slice(-6)}`;
    if (this.sfuCache?.sig !== sig) this.sfuCache = { sig, client: new SfuClient(id, secret), key: passKey(secret) };
    return this.sfuCache;
  }

  private get turn(): { id: string; secret: string } | null {
    const id = (process.env.CF_TURN_KEY_ID || '').trim();
    const secret = (process.env.CF_TURN_KEY_SECRET || '').trim();
    return /^[A-Za-z0-9_-]{8,}$/.test(id) && secret.length >= 16 ? { id, secret } : null;
  }

  /**
   * STUN always; TURN credentials made fresh for each call when the key is
   * set. If Cloudflare doesn't answer in time the call still tries STUN.
   */
  async iceServers(): Promise<IceServer[]> {
    const turn = this.turn;
    if (!turn) return [STUN];
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TURN_TIMEOUT_MS);
    try {
      const res = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(turn.id)}/credentials/generate-ice-servers`, {
        method: 'POST',
        headers: { authorization: `Bearer ${turn.secret}`, 'content-type': 'application/json' },
        body: JSON.stringify({ ttl: TURN_TTL_S }),
        signal: ctrl.signal,
      });
      if (!res.ok) throw new Error(`Cloudflare answered ${res.status}`);
      const body: any = await res.json();
      const servers: IceServer[] = Array.isArray(body?.iceServers) ? body.iceServers : body?.iceServers ? [body.iceServers] : [];
      if (!servers.length) throw new Error('no servers in the answer');
      return servers;
    } catch (err: any) {
      if (Date.now() - this.lastTurnFailure > 60_000) {
        this.lastTurnFailure = Date.now();
        this.appLogger
          .forContext('ChatCallsService', 'iceServers', {})
          .warn(`Call relay (TURN) unavailable, calls use direct connections only: ${err?.name === 'AbortError' ? 'timeout' : err?.message || err}`);
      }
      return [STUN];
    } finally {
      clearTimeout(timer);
    }
  }

  /** What the page needs to know before offering calls. */
  config(a: Actor) {
    this.chat.assertUse(a);
    return {
      /** Calls need the live relay to set themselves up. */
      available: this.live.enabled,
      /** A TURN relay is set up (calls connect on strict networks too). */
      relay: !!this.turn,
      ring_seconds: RING_SECONDS,
      /** Group calls (the meeting server is set up). */
      group: this.live.enabled && !!this.sfu,
      group_max: GROUP_CALL_MAX,
      group_ring_seconds: GROUP_RING_SECONDS,
      ...(this.live.enabled ? {} : { reason: 'Calls need live updates, which aren’t switched on for this server yet.' }),
    };
  }

  /** Starts ringing the other person of a 1-to-1 chat. */
  async start(a: Actor, convId: number, body: any) {
    if (!this.live.enabled) throw bad('Calls need live updates, which aren’t switched on for this server yet');
    if (!isDevice(body?.device)) throw bad('Refresh the page and try again');
    const kind = body?.kind === 'video' ? 'video' : 'voice';
    const acc = await this.chat.memberAccess(a, convId);
    if (acc.conv.kind !== 'DIRECT') throw bad('Use the group call buttons in a group');
    const other = acc.members.find((m) => m.user_id !== Number(a.user_id));
    if (!other) throw bad('There is nobody else in this chat to call');
    if (!other.is_active) throw bad(`${other.name}'s account is switched off, so they can't take calls`);

    // One call per chat at a time. A call left behind (both pages closed) is closed first.
    const last = await this.db.one(
      `SELECT id, meta FROM chat_messages WHERE conversation_id = :id AND kind = 'CALL' AND deleted_at IS NULL ORDER BY id DESC LIMIT 1`,
      { id: convId },
    );
    const prev = last ? callOf(parseMeta(last.meta)) : null;
    // Saved as still going (whatever it looks like now): settle it before a new call.
    if (prev && (prev.status === 'ringing' || prev.status === 'ongoing')) {
      if (isLiveCall(prev) && callNow(prev).status === 'ringing') {
        throw new ConnectError(409, prev.by === Number(a.user_id) ? 'You are already calling' : `${other.name} is calling you — answer that call instead`);
      }
      await this.closeLeftBehind(Number(last.id), prev);
    }

    const call: CallInfo = { kind, mode: 'p2p', status: 'ringing', by: Number(a.user_id), started_at: new Date().toISOString(), devices: { caller: body.device } };
    const msgId = await this.db.tx(async (t) => {
      const id = await this.db.insert(
        `INSERT INTO chat_messages (company_id, conversation_id, sender_id, kind, body, meta) VALUES (:c, :id, :me, 'CALL', NULL, :meta)`,
        { c: a.company_id, id: convId, me: a.user_id, meta: JSON.stringify({ call }) },
        t,
      );
      await this.db.run('UPDATE chat_conversations SET last_message_id = :m, last_message_at = NOW() WHERE id = :id', { m: id, id: convId }, t);
      await this.db.run('UPDATE chat_members SET last_read_message_id = :m WHERE conversation_id = :id AND user_id = :me', { m: id, id: convId, me: a.user_id }, t);
      return id;
    });
    const [message] = await this.chat.messagesByIds(a, convId, [msgId]);
    // The other person's open tabs ring when this arrives.
    await this.live.publish(a.company_id, acc.members.map((m) => m.user_id), {
      t: 'msg.new',
      conversation_id: convId,
      conversation: { kind: 'DIRECT', title: null },
      message,
    });
    return { message, ice_servers: await this.iceServers() };
  }

  answer(a: Actor, messageId: number, body: any) {
    if (!isDevice(body?.device)) throw bad('Refresh the page and try again');
    return this.act(a, messageId, { do: 'answer', device: body.device });
  }

  decline(a: Actor, messageId: number, body: any) {
    return this.act(a, messageId, { do: 'decline', busy: body?.reason === 'busy' });
  }

  end(a: Actor, messageId: number, body: any) {
    const reason = ['no_answer', 'failed', 'lost', 'hangup'].includes(body?.reason) ? body.reason : undefined;
    return this.act(a, messageId, { do: 'end', reason });
  }

  /** Applies one step to a call, saves it and tells both people. */
  private async act(a: Actor, messageId: number, action: CallAction) {
    const row = await this.db.one('SELECT id, conversation_id, kind, meta FROM chat_messages WHERE id = :id AND company_id = :c AND deleted_at IS NULL', {
      id: messageId,
      c: a.company_id,
    });
    if (!row || row.kind !== 'CALL') throw notFound('Call');
    if (callOf(parseMeta(row.meta))?.mode === 'sfu') throw bad('This is a group call — join or leave it instead');
    const convId = Number(row.conversation_id);
    const acc = await this.chat.memberAccess(a, convId);
    let before: CallInfo | null = null;
    let after: CallInfo | null = null;
    await this.db.tx(async (t) => {
      // Locked, so two devices answering at once can't both win.
      const locked = await this.db.one('SELECT meta FROM chat_messages WHERE id = :id FOR UPDATE', { id: messageId }, t);
      const meta = parseMeta(locked?.meta);
      before = callOf(meta);
      if (!before) throw notFound('Call');
      const next = nextCall(before, action, a.user_id);
      if (typeof next === 'string') throw new ConnectError(409, next);
      after = next;
      if (JSON.stringify(next) !== JSON.stringify(before)) {
        await this.db.run('UPDATE chat_messages SET meta = :meta WHERE id = :id', { meta: JSON.stringify({ ...meta, call: next }), id: messageId }, t);
      }
      // Taking or turning down a call means you've seen it.
      if (action.do !== 'end') {
        await this.db.run(
          'UPDATE chat_members SET last_read_message_id = GREATEST(last_read_message_id, :m) WHERE conversation_id = :id AND user_id = :me',
          { m: messageId, id: convId, me: a.user_id },
          t,
        );
      }
    });
    const was = before as unknown as CallInfo;
    const now = after as unknown as CallInfo;
    const [message] = await this.chat.messagesByIds(a, convId, [messageId]);
    if (JSON.stringify(was) !== JSON.stringify(now)) {
      await this.live.publish(a.company_id, acc.members.map((m) => m.user_id), { t: 'msg.edit', conversation_id: convId, message });
      if (was.status === 'ringing' && (now.status === 'missed' || now.status === 'cancelled')) await this.notifyMissed(a, convId, messageId, now, acc.members);
    }
    return { message, ...(action.do === 'answer' ? { ice_servers: await this.iceServers() } : {}) };
  }

  // ── group calls ─────────────────────────────────────────────────────────

  private needSfu() {
    if (!this.live.enabled) throw bad('Calls need live updates, which aren’t switched on for this server yet');
    const sfu = this.sfu;
    if (!sfu) throw bad('Group calls aren’t set up on this server yet');
    return sfu;
  }

  /** Cloudflare trouble as an answer for the browser. */
  private sfuFailed(err: unknown): never {
    if (err instanceof SfuError) throw new ConnectError(err.status, err.message);
    throw err;
  }

  /**
   * Starts a call in a group, or joins the one already going there (two
   * people pressing "call" at once end up in the same call).
   */
  startGroup(a: Actor, convId: number, body: any) {
    return this.enter(a, convId, null, body);
  }

  /** Joins this group call (from its card in the chat or the ringing pop-up). */
  async joinGroup(a: Actor, messageId: number, body: any) {
    const row = await this.db.one(`SELECT conversation_id FROM chat_messages WHERE id = :id AND company_id = :c AND kind = 'CALL' AND deleted_at IS NULL`, {
      id: messageId,
      c: a.company_id,
    });
    if (!row) throw notFound('Call');
    return this.enter(a, Number(row.conversation_id), messageId, body);
  }

  private async enter(a: Actor, convId: number, callId: number | null, body: any) {
    if (!isDevice(body?.device)) throw bad('Refresh the page and try again');
    const acc = await this.chat.memberAccess(a, convId);
    if (acc.conv.kind !== 'GROUP') throw bad('Group calls are for groups — use the call button in a 1-to-1 chat');
    return this.enterCall({
      actor: a,
      convId,
      callId,
      device: body.device,
      me: Number(a.user_id),
      kind: body?.kind === 'video' ? 'video' : 'voice',
      everyone: acc.members.map((m) => m.user_id),
      title: acc.conv.title || null,
      guestName: null,
    });
  }

  /**
   * Someone outside the company, admitted from a meeting's lobby, into the
   * meeting's call. A guest never starts a call: when nobody is in it, the
   * answer is "ended". `actor` = the organiser (for the message's shape).
   */
  async enterAsGuest(actor: Actor, convId: number, callId: number, guest: { u: number; name: string }, device: unknown) {
    if (!isDevice(device)) throw bad('Refresh the page and try again');
    const rows = await this.db.sel('SELECT user_id FROM chat_members WHERE conversation_id = :id AND left_at IS NULL', { id: convId });
    return this.enterCall({
      actor,
      convId,
      callId,
      device,
      me: guest.u,
      kind: 'video',
      everyone: rows.map((r) => Number(r.user_id)),
      title: null,
      guestName: guest.name,
    });
  }

  private async enterCall(o: {
    actor: Actor;
    convId: number;
    callId: number | null;
    device: string;
    me: number;
    kind: 'voice' | 'video';
    everyone: number[];
    title: string | null;
    guestName: string | null;
  }) {
    const sfu = this.needSfu();
    const { actor: a, convId, callId, device, me } = o;
    const target = await this.db.one(
      callId
        ? `SELECT id, meta FROM chat_messages WHERE id = :k AND conversation_id = :id AND kind = 'CALL' AND deleted_at IS NULL`
        : `SELECT id, meta FROM chat_messages WHERE conversation_id = :id AND kind = 'CALL' AND deleted_at IS NULL ORDER BY id DESC LIMIT 1`,
      { id: convId, k: callId },
    );
    if (callId && !target) throw notFound('Call');

    // My connection first: it also proves Cloudflare is answering, so an error
    // about someone else's session below really means that session is gone.
    let session: string;
    try {
      session = await sfu.client.newSession();
    } catch (err) {
      this.sfuFailed(err);
    }
    // Before locking anything: whose pages have quietly gone (closed without leaving)?
    const seen = target ? callOf(parseMeta(target.meta)) : null;
    const dead = seen?.mode === 'sfu' && isLiveCall(seen) ? await this.goneSessions(sfu.client, (seen.members || []).filter((m) => m.u !== me)) : new Set<string>();

    type Outcome = { id: number; created: boolean; ended: boolean; changed: boolean; replaced: CallMember | null };
    /** A call found empty on the way to starting a new one (its card should say it ended). */
    const closed: { old: number | null } = { old: null };
    const out: Outcome = await this.db.tx(async (t) => {
      // Starting: one at a time per group, so two starts can't make two calls.
      if (!callId) await this.db.one('SELECT id FROM chat_conversations WHERE id = :id FOR UPDATE', { id: convId }, t);
      const row = await this.db.one(
        callId
          ? `SELECT id, meta FROM chat_messages WHERE id = :k FOR UPDATE`
          : `SELECT id, meta FROM chat_messages WHERE conversation_id = :id AND kind = 'CALL' AND deleted_at IS NULL ORDER BY id DESC LIMIT 1 FOR UPDATE`,
        { id: convId, k: callId },
        t,
      );
      const meta = parseMeta(row?.meta);
      const saved = row ? callOf(meta) : null;
      const now = Date.now();
      const mine: CallMember = { u: me, d: device, s: session, t: '', at: new Date(now).toISOString(), ...(o.guestName ? { g: 1 as const, n: o.guestName } : {}) };
      const save = async (id: number, c: CallInfo) =>
        this.db.run('UPDATE chat_messages SET meta = :meta WHERE id = :id', { meta: JSON.stringify({ ...meta, call: c }), id }, t);

      if (row && saved?.mode === 'sfu' && saved.status === 'ongoing') {
        const id = Number(row.id);
        mine.t = ticketFor(sfu.key, id, session);
        // Drop the people whose pages have gone; the call may turn out to be over.
        const pruned = leaveCall(callNow(saved, now), (m) => dead.has(m.s), now, 'lost');
        if (pruned.status === 'ongoing') {
          const joined = joinCall(pruned, mine, now);
          if (typeof joined === 'string') throw new ConnectError(409, joined);
          await save(id, joined.call);
          if (!o.guestName) await this.markSeen(convId, me, id, t);
          return { id, created: false, ended: false, changed: true, replaced: joined.replaced };
        }
        await save(id, pruned);
        if (callId) return { id, created: false, ended: true, changed: true, replaced: null };
        closed.old = id;
        // Nobody was really there: start afresh below.
      } else if (callId) {
        return { id: callId, created: false, ended: true, changed: false, replaced: null };
      }
      if (o.guestName) return { id: Number(row?.id || 0), created: false, ended: true, changed: false, replaced: null };

      const id = await this.db.insert(
        `INSERT INTO chat_messages (company_id, conversation_id, sender_id, kind, body, meta) VALUES (:c, :id, :me, 'CALL', NULL, '{}')`,
        { c: a.company_id, id: convId, me },
        t,
      );
      mine.t = ticketFor(sfu.key, id, session);
      await this.db.run('UPDATE chat_messages SET meta = :meta WHERE id = :id', { meta: JSON.stringify({ call: newGroupCall(o.kind, mine, now) }), id }, t);
      await this.db.run('UPDATE chat_conversations SET last_message_id = :m, last_message_at = NOW() WHERE id = :id', { m: id, id: convId }, t);
      await this.markSeen(convId, me, id, t);
      return { id, created: true, ended: false, changed: true, replaced: null };
    });

    const [message] = out.id ? await this.chat.messagesByIds(a, convId, [out.id]) : [null];
    const everyone = o.everyone;
    if (closed.old) {
      const [old] = await this.chat.messagesByIds(a, convId, [closed.old]);
      if (old) await this.live.publish(a.company_id, everyone, { t: 'msg.edit', conversation_id: convId, message: old });
    }
    // Guests in the call hear about changes too (their call screen follows the roster).
    const listeners = [...everyone, ...guestsIn(message?.call)];
    if (out.created) {
      // The others' open tabs ring when this arrives.
      await this.live.publish(a.company_id, everyone, {
        t: 'msg.new',
        conversation_id: convId,
        conversation: { kind: 'GROUP', title: o.title },
        message,
      });
    } else if (out.changed) {
      await this.live.publish(a.company_id, listeners, { t: 'msg.edit', conversation_id: convId, message });
    }
    if (out.ended) return { ended: true, message };
    // Joined again from another tab: the old one stops receiving at once.
    if (out.replaced && out.replaced.s !== session) await this.cutOff(sfu.client, out.replaced.s);
    return { ended: false, message, session_id: session, ...signPass(sfu.key, { c: a.company_id, k: out.id, u: me, s: session }), ice_servers: await this.iceServers() };
  }

  /** Leaving a group call (this tab, or every tab of mine when no device is given). */
  async leaveGroup(a: Actor, messageId: number, body: any) {
    const row = await this.db.one(`SELECT conversation_id FROM chat_messages WHERE id = :id AND company_id = :c AND kind = 'CALL' AND deleted_at IS NULL`, {
      id: messageId,
      c: a.company_id,
    });
    if (!row) throw notFound('Call');
    const convId = Number(row.conversation_id);
    const acc = await this.chat.memberAccess(a, convId);
    const device = isDevice(body?.device) ? body.device : null;
    return this.leaveAs(a, convId, messageId, Number(a.user_id), device, acc.members.map((m) => m.user_id), body?.reason === 'lost' ? 'lost' : 'hangup');
  }

  /** A guest leaving (their page closed, or they pressed Leave). */
  async leaveAsGuest(actor: Actor, convId: number, callId: number, guestU: number, device: unknown) {
    const rows = await this.db.sel('SELECT user_id FROM chat_members WHERE conversation_id = :id AND left_at IS NULL', { id: convId });
    return this.leaveAs(actor, convId, callId, guestU, isDevice(device) ? device : null, rows.map((r) => Number(r.user_id)), 'hangup');
  }

  private async leaveAs(a: Actor, convId: number, messageId: number, who: number, device: string | null, everyone: number[], how: 'hangup' | 'lost') {
    let gone: CallMember[] = [];
    const changed = await this.db.tx(async (t) => {
      const locked = await this.db.one('SELECT meta FROM chat_messages WHERE id = :id FOR UPDATE', { id: messageId }, t);
      const meta = parseMeta(locked?.meta);
      const c = callOf(meta);
      if (!c || c.mode !== 'sfu') throw notFound('Group call');
      const mine = (m: CallMember) => m.u === who && (!device || m.d === device);
      gone = (c.members || []).filter(mine);
      // Only the last person's "lost" counts as lost; anyone else leaving is just leaving.
      const next = leaveCall(c, mine, Date.now(), how === 'lost' && (c.members || []).every(mine) ? 'lost' : 'hangup');
      if (next === c) return false;
      await this.db.run('UPDATE chat_messages SET meta = :meta WHERE id = :id', { meta: JSON.stringify({ ...meta, call: next }), id: messageId }, t);
      return true;
    });
    const [message] = await this.chat.messagesByIds(a, convId, [messageId]);
    if (changed) await this.live.publish(a.company_id, [...everyone, ...guestsIn(message?.call)], { t: 'msg.edit', conversation_id: convId, message });
    // Gone means gone: a page that "left" can't keep listening.
    const sfu = this.sfu;
    if (sfu) for (const m of gone) await this.cutOff(sfu.client, m.s);
    return { message };
  }

  /** A fresh call pass (they last 30 minutes) — only while this tab is still in the call. */
  async renewPass(a: Actor, messageId: number, body: any) {
    const row = await this.db.one(`SELECT conversation_id FROM chat_messages WHERE id = :id AND company_id = :c AND kind = 'CALL' AND deleted_at IS NULL`, {
      id: messageId,
      c: a.company_id,
    });
    if (!row) throw notFound('Call');
    await this.chat.memberAccess(a, Number(row.conversation_id));
    return this.passFor(a.company_id, messageId, Number(a.user_id), body?.device);
  }

  /** The same for a guest (their secret was checked by the caller). */
  passFor = async (companyId: number, messageId: number, who: number, device: unknown) => {
    const sfu = this.needSfu();
    const row = await this.db.one(`SELECT meta FROM chat_messages WHERE id = :id AND company_id = :c AND kind = 'CALL' AND deleted_at IS NULL`, { id: messageId, c: companyId });
    const c = row ? callOf(parseMeta(row.meta)) : null;
    const mine = c && c.mode === 'sfu' && isLiveCall(c) ? (c.members || []).find((m) => m.u === who && m.d === device) : null;
    if (!mine) throw new ConnectError(410, "You're no longer in this call");
    return signPass(sfu.key, { c: companyId, k: messageId, u: who, s: mine.s });
  };

  /**
   * The browser's requests for the meeting server, passed on. No database:
   * the call pass says which call and session this is, and a ticket from the
   * roster says each session pulled from is in that same call.
   */
  async media(a: Actor, op: string, body: any) {
    const sfu = this.needSfu();
    const pass = readPass(sfu.key, body?.pass);
    if (!pass || pass.c !== Number(a.company_id) || pass.u !== Number(a.user_id) || !isSession(pass.s)) {
      // 419, not 401: a 401 would make the page refresh its sign-in.
      throw new ConnectError(419, 'Your call pass has run out — reconnecting');
    }
    return this.mediaStep(sfu, pass, op, body);
  }

  /** The same for a guest: their call pass is all they have (and all they need). */
  async mediaAsGuest(op: string, body: any) {
    const sfu = this.needSfu();
    const pass = readPass(sfu.key, body?.pass);
    if (!pass || pass.u < GUEST_ID_BASE || !isSession(pass.s)) throw new ConnectError(419, 'Your call pass has run out — reconnecting');
    return this.mediaStep(sfu, pass, op, body);
  }

  private async mediaStep(sfu: { client: SfuClient; key: Buffer }, pass: CallPass, op: string, body: any) {
    try {
      switch (op) {
        case 'push': {
          const sdp = sdpOf(body?.sdp);
          const tracks = Array.isArray(body?.tracks) ? body.tracks : [];
          if (!sdp || !tracks.length || tracks.length > 4 || !tracks.every((t: any) => MID.test(String(t?.mid)) && TRACK.test(String(t?.name)))) {
            throw bad('Bad call set-up — refresh the page');
          }
          const r = await sfu.client.push(pass.s, sdp, tracks.map((t: any) => ({ mid: String(t.mid), trackName: String(t.name) })));
          return { sdp: r.sessionDescription?.sdp || null, tracks: (r.tracks || []).map((t) => ({ mid: t.mid, name: t.trackName, error: t.errorCode || null })) };
        }
        case 'pull': {
          const want = Array.isArray(body?.tracks) ? body.tracks : [];
          if (!want.length || want.length > GROUP_CALL_MAX * 3) throw bad('Bad call set-up — refresh the page');
          for (const t of want) {
            if (!isSession(t?.session) || t.session === pass.s || !TRACK.test(String(t?.name))) throw bad('Bad call set-up — refresh the page');
            if (!ticketOk(sfu.key, pass.k, t.session, t.ticket)) throw new ConnectError(403, 'That person isn’t in your call');
          }
          const r = await sfu.client.pull(
            pass.s,
            want.map((t: any) => ({ sessionId: t.session, trackName: String(t.name) })),
          );
          return {
            renegotiate: !!r.requiresImmediateRenegotiation,
            sdp: r.sessionDescription?.type === 'offer' ? r.sessionDescription.sdp : null,
            tracks: (r.tracks || []).map((t) => ({ mid: t.mid || null, session: t.sessionId || null, name: t.trackName || null, error: t.errorCode || null })),
          };
        }
        case 'answer': {
          const sdp = sdpOf(body?.sdp);
          if (!sdp) throw bad('Bad call set-up — refresh the page');
          await sfu.client.renegotiate(pass.s, sdp);
          return {};
        }
        case 'close': {
          const sdp = sdpOf(body?.sdp);
          const mids = Array.isArray(body?.mids) ? body.mids.map(String) : [];
          if (!sdp || !mids.length || mids.length > 64 || !mids.every((m: string) => MID.test(m))) throw bad('Bad call set-up — refresh the page');
          const r = await sfu.client.close(pass.s, mids, sdp);
          return { sdp: r.sessionDescription?.sdp || null };
        }
        default:
          throw notFound('Call step');
      }
    } catch (err) {
      return this.sfuFailed(err);
    }
  }

  /** The live group call in a chat right now (its message id), or null. */
  async liveCallIn(convId: number): Promise<{ id: number; call: CallInfo } | null> {
    const row = await this.db.one(`SELECT id, meta FROM chat_messages WHERE conversation_id = :id AND kind = 'CALL' AND deleted_at IS NULL ORDER BY id DESC LIMIT 1`, { id: convId });
    const c = row ? callOf(parseMeta(row.meta)) : null;
    return c && c.mode === 'sfu' && isLiveCall(c) ? { id: Number(row.id), call: callNow(c) } : null;
  }

  /** Sessions (of these people) that have stopped: nothing live on the meeting server any more. */
  private async goneSessions(client: SfuClient, members: CallMember[]): Promise<Set<string>> {
    const now = Date.now();
    const old = members.filter((m) => now - (Date.parse(m.at) || now) > PROBE_AFTER_MS);
    const gone = new Set<string>();
    await Promise.all(
      old.map(async (m) => {
        try {
          const s = await client.session(m.s);
          if (!s || !s.tracks.some((t) => t.location === 'local' && t.status === 'active')) gone.add(m.s);
        } catch {
          // Cloudflare didn't answer: keep them (better a stale face than cutting someone off).
        }
      }),
    );
    return gone;
  }

  /** Stops everything a session sends and receives (it left, or was replaced or removed). Never throws. */
  private async cutOff(client: SfuClient, session: string) {
    try {
      const s = await client.session(session);
      const mids = (s?.tracks || []).filter((t) => t.mid && t.status !== 'inactive').map((t) => String(t.mid));
      if (mids.length) await client.close(session, mids, null);
    } catch {
      // Already gone, or Cloudflare is slow: its tracks stop by themselves within a minute.
    }
  }

  /** Someone leaving a group (or taken out of it) leaves its call too. */
  private async removedFromChat(a: Actor, convId: number, userId: number) {
    const last = await this.db.one(`SELECT id, meta FROM chat_messages WHERE conversation_id = :id AND kind = 'CALL' AND deleted_at IS NULL ORDER BY id DESC LIMIT 1`, { id: convId });
    const c = last ? callOf(parseMeta(last.meta)) : null;
    if (!c || c.mode !== 'sfu' || !isLiveCall(c) || !(c.members || []).some((m) => m.u === Number(userId))) return;
    const id = Number(last.id);
    let gone: CallMember[] = [];
    await this.db.tx(async (t) => {
      const locked = await this.db.one('SELECT meta FROM chat_messages WHERE id = :id FOR UPDATE', { id }, t);
      const meta = parseMeta(locked?.meta);
      const now = callOf(meta);
      if (!now) return;
      gone = (now.members || []).filter((m) => m.u === Number(userId));
      const next = leaveCall(now, (m) => m.u === Number(userId));
      if (next !== now) await this.db.run('UPDATE chat_messages SET meta = :meta WHERE id = :id', { meta: JSON.stringify({ ...meta, call: next }), id }, t);
    });
    const [message] = await this.chat.messagesByIds(a, convId, [id]);
    const members = await this.chat.memberAccess(a, convId).catch(() => null);
    const to = new Set([...(members?.members || []).map((m) => m.user_id), Number(userId)]);
    await this.live.publish(a.company_id, [...to], { t: 'msg.edit', conversation_id: convId, message });
    const sfu = this.sfu;
    if (sfu) for (const m of gone) await this.cutOff(sfu.client, m.s);
  }

  /** Joining or answering means you've seen the call. */
  private markSeen(convId: number, userId: number, messageId: number, t: any) {
    return this.db.run(
      'UPDATE chat_members SET last_read_message_id = GREATEST(last_read_message_id, :m) WHERE conversation_id = :id AND user_id = :me',
      { m: messageId, id: convId, me: userId },
      t,
    );
  }

  /**
   * A call nobody ended properly (pages closed mid-call): saved as finished so
   * a new one can start. A recent one keeps its length; one forgotten for
   * hours gets none (we can't know when it really stopped).
   */
  private async closeLeftBehind(messageId: number, c: CallInfo) {
    const answered = Date.parse(String(c.answered_at || c.started_at)) || Date.now();
    const forgotten = callNow(c).status !== c.status;
    const closed: CallInfo = {
      ...c,
      status: c.status === 'ringing' ? 'missed' : 'ended',
      ended_at: new Date().toISOString(),
      duration: c.status === 'ongoing' && !forgotten ? Math.max(0, Math.round((Date.now() - answered) / 1000)) : null,
      reason: c.status === 'ringing' ? 'no_answer' : 'lost',
    };
    const row = await this.db.one('SELECT meta FROM chat_messages WHERE id = :id', { id: messageId });
    await this.db.run('UPDATE chat_messages SET meta = :meta WHERE id = :id', { meta: JSON.stringify({ ...parseMeta(row?.meta), call: closed }), id: messageId });
  }

  private async notifyMissed(a: Actor, convId: number, messageId: number, c: CallInfo, members: { user_id: number; name: string }[]) {
    const caller = members.find((m) => m.user_id === Number(c.by));
    const missed = members.filter((m) => m.user_id !== Number(c.by)).map((m) => m.user_id);
    await this.notifications.notify({
      companyId: a.company_id,
      userIds: missed,
      module: 'connect',
      type: 'chat_missed_call',
      title: `Missed ${c.kind === 'video' ? 'video' : 'voice'} call from ${caller?.name || 'a colleague'}`,
      body: 'Open the chat to call back.',
      link: `/app/chat?c=${convId}&m=${messageId}`,
      entityType: 'chat_message',
      entityId: messageId,
      actorId: c.by,
    });
  }
}
