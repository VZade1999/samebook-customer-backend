import { Injectable } from '@nestjs/common';
import { AppLogger } from '../common/logger/logger.service';
import { NotificationsService } from '../notifications/notifications.service';
import { ChatService } from './chat.service';
import { ConnectDb, ConnectError, bad, notFound, parseMeta } from './connect-db';
import { Actor, CallAction, CallInfo, RING_SECONDS, callNow, callOf, isDevice, isLiveCall, nextCall } from './connect.rules';
import { RealtimeService } from './realtime.service';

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

  constructor(
    private readonly db: ConnectDb,
    private readonly chat: ChatService,
    private readonly live: RealtimeService,
    private readonly notifications: NotificationsService,
    private readonly appLogger: AppLogger,
  ) {}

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
      ...(this.live.enabled ? {} : { reason: 'Calls need live updates, which aren’t switched on for this server yet.' }),
    };
  }

  /** Starts ringing the other person of a 1-to-1 chat. */
  async start(a: Actor, convId: number, body: any) {
    if (!this.live.enabled) throw bad('Calls need live updates, which aren’t switched on for this server yet');
    if (!isDevice(body?.device)) throw bad('Refresh the page and try again');
    const kind = body?.kind === 'video' ? 'video' : 'voice';
    const acc = await this.chat.memberAccess(a, convId);
    if (acc.conv.kind !== 'DIRECT') throw bad('Group calls come next — for now, call people one to one');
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
    const row = await this.db.one('SELECT id, conversation_id, kind FROM chat_messages WHERE id = :id AND company_id = :c AND deleted_at IS NULL', {
      id: messageId,
      c: a.company_id,
    });
    if (!row || row.kind !== 'CALL') throw notFound('Call');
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
