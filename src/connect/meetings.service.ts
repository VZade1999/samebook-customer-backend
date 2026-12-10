import { Injectable } from '@nestjs/common';
import { createHash, randomBytes } from 'crypto';
import { AppLogger } from '../common/logger/logger.service';
import { MailService } from '../common/mail/mail.service';
import { CompanyModulesService } from '../company-modules/company-modules.service';
import { NotificationsService } from '../notifications/notifications.service';
import { ChatCallsService } from './chat-calls.service';
import { ChatService } from './chat.service';
import {
  ConnectDb,
  ConnectError,
  bad,
  forbidden,
  iso,
  notFound,
  parseMeta,
  personName,
} from './connect-db';
import {
  Actor,
  CONNECT_MODULE,
  callNow,
  callOf,
  canManage,
  cleanLine,
} from './connect.rules';
import {
  GUEST_ID_BASE,
  MAX_NOTES,
  MailKind,
  MeetingInput,
  MeetingTimes,
  cleanMeeting,
  icsFor,
  meetingMail,
  nextStart,
  occurrences,
  rruleFor,
  whenText,
} from './meetings.rules';
import { ConnectSettingsService } from './connect-settings.service';
import { RealtimeService } from './realtime.service';

const MIN = 60_000;
const DAY = 86_400_000;
/** The calendar asks for at most this many days at once. */
const MAX_RANGE_DAYS = 62;
/** Guests waiting in one meeting's lobby at once (a forwarded link can't flood it). */
const MAX_WAITING = 20;
/** A guest's knock is forgotten after this long. */
const LOBBY_HOURS = 6;
const APP_DEFAULT = 'https://samebook-frontend-dev.vercel.app';

/** The app address for links in emails: where the organiser is (a known SameBook address), else APP_URL. */
const appBase = (origin: unknown): string => {
  const o = String(origin || '').replace(/\/+$/, '');
  if (
    /^https:\/\/samebook-frontend[a-z0-9-]*\.vercel\.app$/i.test(o) ||
    /^http:\/\/localhost:\d{2,5}$/.test(o)
  )
    return o;
  const env = (process.env.APP_URL || '').trim().replace(/\/+$/, '');
  return /^https?:\/\//.test(env) ? env : APP_DEFAULT;
};
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const newToken = (bytes = 18) => randomBytes(bytes).toString('base64url');
/** UTC "YYYY-MM-DD HH:MM:SS" for DATETIME columns. */
const sqlTime = (t: number) =>
  new Date(t).toISOString().slice(0, 19).replace('T', ' ');
const msOf = (v: unknown) => Date.parse(iso(v) || '');

interface Person {
  id: number;
  user_id: number | null;
  email: string | null;
  name: string;
  response: string;
  outside: boolean;
  active: boolean;
}

/**
 * Scheduled meetings (step 4). A meeting has its own chat (a group of the
 * invited colleagues) and its call is a group call in that chat. People
 * outside the company are invited by email and join with the guest link,
 * waiting in a lobby until someone in the meeting lets them in. Reminders:
 * the live relay wakes us (a Durable Object alarm) when one is due.
 */
@Injectable()
export class MeetingsService {
  private warnedNoCallback = false;

  constructor(
    private readonly db: ConnectDb,
    private readonly chat: ChatService,
    private readonly calls: ChatCallsService,
    private readonly live: RealtimeService,
    private readonly notifications: NotificationsService,
    private readonly mail: MailService,
    private readonly modules: CompanyModulesService,
    private readonly appLogger: AppLogger,
    private readonly settings: ConnectSettingsService,
  ) {}

  // ── reading ─────────────────────────────────────────────────────────────

  private async row(companyId: number, id: number): Promise<any> {
    const r = await this.db.one(
      `SELECT m.*, DATE_FORMAT(m.repeat_until, '%Y-%m-%d') AS until_s, u.first_name, u.last_name, u.email AS org_email, c.name AS company_name
       FROM meetings m LEFT JOIN users u ON u.id = m.organizer_id LEFT JOIN companies c ON c.id = m.company_id
       WHERE m.id = :id AND m.company_id = :c`,
      { id, c: companyId },
    );
    if (!r) throw notFound('Meeting');
    return r;
  }

  private times(r: any): MeetingTimes {
    return {
      starts_at: iso(r.starts_at) || '',
      duration_min: Number(r.duration_min),
      repeat_rule: r.repeat_rule,
      repeat_until: r.until_s || null,
      tz_offset: Number(r.tz_offset),
    };
  }

  private async people(meetingId: number): Promise<Person[]> {
    const rows = await this.db.sel(
      `SELECT ma.id, ma.user_id, ma.email, ma.name, ma.response, u.first_name, u.last_name, u.email AS user_email, u.is_active
       FROM meeting_attendees ma LEFT JOIN users u ON u.id = ma.user_id WHERE ma.meeting_id = :id ORDER BY ma.id`,
      { id: meetingId },
    );
    return rows.map((r) => ({
      id: Number(r.id),
      user_id: r.user_id ? Number(r.user_id) : null,
      email: (r.user_id ? r.user_email : r.email) || null,
      name: r.user_id
        ? personName(r.first_name, r.last_name, r.user_email)
        : r.name || r.email,
      response: r.response,
      outside: !r.user_id,
      active: r.user_id ? Number(r.is_active) === 1 : true,
    }));
  }

  private organizerName(r: any) {
    return personName(r.first_name, r.last_name, r.org_email);
  }

  private canEdit(r: any, a: Actor) {
    return Number(r.organizer_id) === Number(a.user_id) || canManage(a);
  }

  private guestLink(r: any) {
    return r.guest_token
      ? `${r.link_base || APP_DEFAULT}/meet/${r.guest_token}`
      : null;
  }

  private appLink(r: any) {
    return `${r.link_base || APP_DEFAULT}/app/meetings?m=${r.id}`;
  }

  /** One meeting as the page shows it (only for the people in it, or Admins). */
  async detail(a: Actor, id: number) {
    this.chat.assertUse(a);
    const r = await this.row(a.company_id, id);
    const people = await this.people(id);
    const me = people.find((p) => p.user_id === Number(a.user_id)) || null;
    if (!me && !canManage(a)) throw notFound('Meeting');
    const now = Date.now();
    const t = this.times(r);
    const next = r.cancelled_at
      ? null
      : nextStart(t, now - Number(r.duration_min) * MIN);
    const liveCall = r.conversation_id
      ? await this.calls.liveCallIn(Number(r.conversation_id))
      : null;
    const waiting =
      me && r.guest_token
        ? await this.db.sel(
            `SELECT id, name, created_at FROM meeting_guests WHERE meeting_id = :id AND status = 'waiting' AND created_at >= :since ORDER BY id`,
            {
              id,
              since: sqlTime(now - LOBBY_HOURS * 3600_000),
            },
          )
        : [];
    const notesBy = r.notes_by
      ? people.find((p) => p.user_id === Number(r.notes_by))?.name || null
      : null;
    return {
      id: Number(r.id),
      title: r.title,
      agenda: r.agenda || null,
      notes: r.notes || '',
      notes_by: notesBy,
      notes_at: iso(r.notes_at),
      kind: r.kind === 'voice' ? 'voice' : 'video',
      starts_at: iso(r.starts_at),
      duration_min: Number(r.duration_min),
      repeat_rule: r.repeat_rule,
      repeat_until: r.until_s || null,
      tz_offset: Number(r.tz_offset),
      remind_min: Number(r.remind_min),
      organizer: { id: Number(r.organizer_id), name: this.organizerName(r) },
      conversation_id: r.conversation_id ? Number(r.conversation_id) : null,
      cancelled: !!r.cancelled_at,
      next_start: next ? new Date(next).toISOString() : null,
      attendees: people.map((p) => ({
        user_id: p.user_id,
        name: p.name,
        email: p.outside ? p.email : null,
        response: p.response,
        outside: p.outside,
      })),
      my_response: me?.response || null,
      guest_link: me ? this.guestLink(r) : null,
      waiting_guests: waiting.map((g) => ({
        id: Number(g.id),
        name: g.name,
        since: iso(g.created_at),
      })),
      live: liveCall
        ? { call_id: liveCall.id, count: (liveCall.call.members || []).length }
        : null,
      can: {
        edit: this.canEdit(r, a) && !r.cancelled_at,
        notes: !!me && !me.outside,
        join: !!me && !r.cancelled_at,
      },
    };
  }

  /** My meetings in [from, to): each repeat as its own entry, for the calendar. */
  async list(a: Actor, q: any) {
    this.chat.assertUse(a);
    const from = Date.parse(String(q?.from || ''));
    const to = Date.parse(String(q?.to || ''));
    if (Number.isNaN(from) || Number.isNaN(to) || to <= from)
      throw bad('Pick a date range');
    if (to - from > MAX_RANGE_DAYS * DAY)
      throw bad(`Show at most ${MAX_RANGE_DAYS} days at once`);
    const rows = await this.db.sel(
      `SELECT m.id, m.title, m.kind, m.starts_at, m.duration_min, m.repeat_rule, DATE_FORMAT(m.repeat_until, '%Y-%m-%d') AS until_s, m.tz_offset,
              m.organizer_id, m.conversation_id, ma.response, u.first_name, u.last_name, u.email
       FROM meeting_attendees ma
       JOIN meetings m ON m.id = ma.meeting_id
       LEFT JOIN users u ON u.id = m.organizer_id
       WHERE ma.company_id = :c AND ma.user_id = :me AND m.cancelled_at IS NULL AND m.starts_at < :to
         AND (m.repeat_rule <> 'none' OR m.starts_at >= :early)
         AND (m.repeat_until IS NULL OR m.repeat_until >= :fromDay)
       ORDER BY m.starts_at LIMIT 500`,
      {
        c: a.company_id,
        me: a.user_id,
        to: sqlTime(to),
        early: sqlTime(from - DAY),
        fromDay: new Date(from - DAY).toISOString().slice(0, 10),
      },
    );
    if (!rows.length) return { items: [] };
    const ids = rows.map((r) => Number(r.id));
    const counts = new Map<number, number>(
      (
        await this.db.sel(
          'SELECT meeting_id, COUNT(*) AS n FROM meeting_attendees WHERE meeting_id IN (:ids) GROUP BY meeting_id',
          { ids },
        )
      ).map((r) => [Number(r.meeting_id), Number(r.n)]),
    );
    const convs = rows.map((r) => Number(r.conversation_id)).filter(Boolean);
    const live = new Map<number, number>();
    if (convs.length) {
      const calls = await this.db.sel(
        `SELECT x.conversation_id, x.meta FROM chat_messages x
         JOIN (SELECT conversation_id, MAX(id) AS mid FROM chat_messages WHERE conversation_id IN (:convs) AND kind = 'CALL' AND deleted_at IS NULL GROUP BY conversation_id) l ON l.mid = x.id`,
        { convs },
      );
      for (const c of calls) {
        const info = callOf(parseMeta(c.meta));
        const now = info ? callNow(info) : null;
        if (now?.mode === 'sfu' && now.status === 'ongoing')
          live.set(Number(c.conversation_id), (now.members || []).length);
      }
    }
    const items = rows.flatMap((r) =>
      occurrences(this.times(r), from, to).map((t) => ({
        key: `${r.id}:${t}`,
        meeting_id: Number(r.id),
        title: r.title,
        kind: r.kind === 'voice' ? 'voice' : 'video',
        start: new Date(t).toISOString(),
        end: new Date(t + Number(r.duration_min) * MIN).toISOString(),
        repeat_rule: r.repeat_rule,
        organizer: {
          id: Number(r.organizer_id),
          name: personName(r.first_name, r.last_name, r.email),
        },
        my_response: r.response,
        people: counts.get(Number(r.id)) || 1,
        conversation_id: r.conversation_id ? Number(r.conversation_id) : null,
        live: live.get(Number(r.conversation_id)) || 0,
      })),
    );
    items.sort((x, y) => x.start.localeCompare(y.start));
    return { items };
  }

  // ── scheduling ──────────────────────────────────────────────────────────

  async create(a: Actor, body: any, origin: unknown) {
    this.chat.assertUse(a);
    await this.settings.assert(a, 'meetings');
    const input = cleanMeeting(body);
    if (typeof input === 'string') throw bad(input);
    const me = Number(a.user_id);
    const ok = await this.chat.peopleByIds(
      a,
      input.user_ids.filter((id) => id !== me),
    );
    const colleagues = [...ok.keys()];
    const convId = await this.chat.meetingChat(a, input.title, colleagues);
    const id = await this.db.tx(async (t) => {
      const mid = await this.db.insert(
        `INSERT INTO meetings (company_id, conversation_id, title, agenda, kind, starts_at, duration_min, repeat_rule, repeat_until, tz_offset, remind_min, organizer_id, guest_token, link_base)
         VALUES (:c, :conv, :title, :agenda, :kind, :start, :dur, :rep, :until, :tz, :remind, :me, :guest, :base)`,
        this.fields(
          a,
          input,
          convId,
          input.guests ? newToken() : null,
          appBase(origin),
        ),
        t,
      );
      await this.db.run(
        `INSERT INTO meeting_attendees (meeting_id, company_id, user_id, response) VALUES (:m, :c, :me, 'yes')`,
        { m: mid, c: a.company_id, me },
        t,
      );
      for (const u of colleagues)
        await this.db.run(
          `INSERT INTO meeting_attendees (meeting_id, company_id, user_id) VALUES (:m, :c, :u)`,
          { m: mid, c: a.company_id, u },
          t,
        );
      for (const o of input.outside) {
        await this.db.run(
          `INSERT INTO meeting_attendees (meeting_id, company_id, email, name) VALUES (:m, :c, :e, :n)`,
          { m: mid, c: a.company_id, e: o.email, n: o.name },
          t,
        );
      }
      return mid;
    });
    const r = await this.row(a.company_id, id);
    const people = await this.people(id);
    await this.bell(
      a,
      r,
      colleagues,
      'meeting_invite',
      `${this.organizerName(r)} invited you to "${r.title}"`,
    );
    const email = await this.send(r, people, 'invite');
    await this.reschedule(a.company_id);
    return { ...(await this.detail(a, id)), email };
  }

  private fields(
    a: Actor,
    input: MeetingInput,
    convId: number | null,
    guest: string | null,
    base: string,
  ) {
    return {
      c: a.company_id,
      conv: convId,
      title: input.title,
      agenda: input.agenda,
      kind: input.kind,
      start: sqlTime(input.starts_at.getTime()),
      dur: input.duration_min,
      rep: input.repeat_rule,
      until: input.repeat_until,
      tz: input.tz_offset,
      remind: input.remind_min,
      me: a.user_id,
      guest,
      base,
    };
  }

  async update(a: Actor, id: number, body: any, origin: unknown) {
    this.chat.assertUse(a);
    const r = await this.row(a.company_id, id);
    if (!this.canEdit(r, a))
      throw forbidden('Only the organiser can change this meeting');
    if (r.cancelled_at) throw bad('This meeting was cancelled');
    const before = msOf(r.starts_at);
    // Editing a series that began long ago keeps its first date.
    const input = cleanMeeting(body, Math.min(Date.now(), before + DAY - 1));
    if (typeof input === 'string') throw bad(input);
    const organizer = Number(r.organizer_id);
    const oldPeople = await this.people(id);
    const ok = await this.chat.peopleByIds(
      a,
      input.user_ids.filter((u) => u !== organizer),
    );
    const colleagues = [...ok.keys()];
    const moved =
      input.starts_at.getTime() !== before ||
      input.duration_min !== Number(r.duration_min) ||
      input.repeat_rule !== r.repeat_rule ||
      (input.repeat_until || null) !== (r.until_s || null) ||
      input.tz_offset !== Number(r.tz_offset);
    const keepUsers = new Set([organizer, ...colleagues]);
    const keepEmails = new Set(input.outside.map((o) => o.email));
    const removed = oldPeople.filter((p) =>
      p.outside
        ? !keepEmails.has(String(p.email))
        : !keepUsers.has(Number(p.user_id)),
    );
    const addedUsers = colleagues.filter(
      (u) => !oldPeople.some((p) => p.user_id === u),
    );
    const guest = input.guests ? r.guest_token || newToken() : null;
    await this.db.tx(async (t) => {
      const f = this.fields(
        a,
        input,
        r.conversation_id,
        guest,
        r.link_base || appBase(origin),
      );
      await this.db.run(
        `UPDATE meetings SET title = :title, agenda = :agenda, kind = :kind, starts_at = :start, duration_min = :dur, repeat_rule = :rep, repeat_until = :until,
           tz_offset = :tz, remind_min = :remind, guest_token = :guest, sequence = sequence + 1${moved ? ', reminded_for = NULL' : ''}
         WHERE id = :id`,
        { ...f, id },
        t,
      );
      for (const p of removed)
        await this.db.run(
          'DELETE FROM meeting_attendees WHERE id = :id',
          { id: p.id },
          t,
        );
      for (const u of addedUsers)
        await this.db.run(
          `INSERT INTO meeting_attendees (meeting_id, company_id, user_id) VALUES (:m, :c, :u)`,
          { m: id, c: a.company_id, u },
          t,
        );
      for (const o of input.outside) {
        if (oldPeople.some((p) => p.outside && p.email === o.email)) continue;
        await this.db.run(
          `INSERT INTO meeting_attendees (meeting_id, company_id, email, name) VALUES (:m, :c, :e, :n)`,
          { m: id, c: a.company_id, e: o.email, n: o.name },
          t,
        );
      }
      // A new time needs everyone's answer again.
      if (moved)
        await this.db.run(
          `UPDATE meeting_attendees SET response = 'pending' WHERE meeting_id = :m AND (user_id IS NULL OR user_id <> :o)`,
          { m: id, o: organizer },
          t,
        );
      if (!guest)
        await this.db.run(
          `UPDATE meeting_guests SET status = 'denied', decided_at = NOW() WHERE meeting_id = :m AND status = 'waiting'`,
          { m: id },
          t,
        );
    });
    const fresh = await this.row(a.company_id, id);
    const people = await this.people(id);
    if (r.conversation_id) {
      await this.chat.syncMeetingChat(
        a,
        Number(r.conversation_id),
        input.title,
        colleagues,
        organizer,
      );
      if (moved) {
        const me = await this.chat.nameOf(a);
        await this.chat.meetingNote(
          a,
          Number(r.conversation_id),
          `${me} moved the meeting to ${whenText(input.starts_at.getTime(), input.duration_min, input.tz_offset)}`,
        );
      }
    }
    await this.bell(
      a,
      fresh,
      addedUsers,
      'meeting_invite',
      `${this.organizerName(fresh)} invited you to "${fresh.title}"`,
    );
    const email = await this.send(fresh, people, 'update');
    if (removed.length) await this.send(fresh, removed, 'cancel');
    await this.tell(a.company_id, [...oldPeople, ...people], {
      t: 'meeting.update',
      meeting_id: id,
    });
    await this.reschedule(a.company_id);
    return { ...(await this.detail(a, id)), email };
  }

  async cancel(a: Actor, id: number) {
    this.chat.assertUse(a);
    const r = await this.row(a.company_id, id);
    if (!this.canEdit(r, a))
      throw forbidden('Only the organiser can cancel this meeting');
    if (r.cancelled_at) return { cancelled: true };
    await this.db.tx(async (t) => {
      await this.db.run(
        'UPDATE meetings SET cancelled_at = :now, sequence = sequence + 1 WHERE id = :id',
        { now: sqlTime(Date.now()), id },
        t,
      );
      await this.db.run(
        `UPDATE meeting_guests SET status = 'denied', decided_at = NOW() WHERE meeting_id = :m AND status = 'waiting'`,
        { m: id },
        t,
      );
    });
    const fresh = await this.row(a.company_id, id);
    const people = await this.people(id);
    const me = await this.chat.nameOf(a);
    if (r.conversation_id)
      await this.chat.meetingNote(
        a,
        Number(r.conversation_id),
        `${me} cancelled the meeting`,
      );
    await this.bell(
      a,
      fresh,
      people.filter((p) => p.user_id).map((p) => Number(p.user_id)),
      'meeting_cancelled',
      `${me} cancelled "${fresh.title}"`,
    );
    const email = await this.send(fresh, people, 'cancel');
    await this.tell(a.company_id, people, {
      t: 'meeting.update',
      meeting_id: id,
    });
    await this.reschedule(a.company_id);
    return { cancelled: true, email };
  }

  /** Yes / Maybe / No. */
  async respond(a: Actor, id: number, body: any) {
    this.chat.assertUse(a);
    const response = ['yes', 'maybe', 'no'].includes(body?.response)
      ? body.response
      : null;
    if (!response) throw bad('Answer yes, maybe or no');
    const r = await this.row(a.company_id, id);
    if (r.cancelled_at) throw bad('This meeting was cancelled');
    const n = await this.db.run(
      'UPDATE meeting_attendees SET response = :r WHERE meeting_id = :m AND user_id = :me',
      { r: response, m: id, me: a.user_id },
    );
    if (
      !n &&
      !(await this.db.one(
        'SELECT id FROM meeting_attendees WHERE meeting_id = :m AND user_id = :me',
        { m: id, me: a.user_id },
      ))
    )
      throw notFound('Meeting');
    await this.live.publish(
      a.company_id,
      [Number(r.organizer_id), Number(a.user_id)],
      { t: 'meeting.update', meeting_id: id },
    );
    return this.detail(a, id);
  }

  /** Shared notes: anyone invited from the company can write them (the last save wins). */
  async saveNotes(a: Actor, id: number, body: any) {
    this.chat.assertUse(a);
    const notes =
      typeof body?.notes === 'string'
        ? body.notes.replace(/\r\n/g, '\n')
        : null;
    if (notes === null) throw bad('Notes must be text');
    if (notes.length > MAX_NOTES)
      throw bad(`Notes can be up to ${MAX_NOTES} characters`);
    const r = await this.row(a.company_id, id);
    const people = await this.people(id);
    const me = people.find((p) => p.user_id === Number(a.user_id));
    if (!me)
      throw forbidden(
        'Only people invited to this meeting can write its notes',
      );
    const at = Date.now();
    await this.db.run(
      'UPDATE meetings SET notes = :n, notes_by = :me, notes_at = :at WHERE id = :id',
      { n: notes, me: a.user_id, at: sqlTime(at), id },
    );
    const out = {
      meeting_id: id,
      notes,
      notes_by: me.name,
      notes_at: new Date(at).toISOString(),
    };
    await this.tell(
      a.company_id,
      people,
      { t: 'meeting.notes', ...out, by: Number(a.user_id) },
      r.conversation_id ? await this.guestIds(Number(r.conversation_id)) : [],
    );
    return out;
  }

  /** The guest link: on, off, or a new one (the old link stops working). */
  async setGuestLink(a: Actor, id: number, body: any) {
    this.chat.assertUse(a);
    const r = await this.row(a.company_id, id);
    if (!this.canEdit(r, a))
      throw forbidden('Only the organiser can change the guest link');
    const action = ['on', 'off', 'new'].includes(body?.action)
      ? body.action
      : null;
    if (!action) throw bad('Say on, off or new');
    const token =
      action === 'off'
        ? null
        : action === 'new' || !r.guest_token
          ? newToken()
          : r.guest_token;
    await this.db.run('UPDATE meetings SET guest_token = :t WHERE id = :id', {
      t: token,
      id,
    });
    if (action !== 'on')
      await this.db.run(
        `UPDATE meeting_guests SET status = 'denied', decided_at = NOW() WHERE meeting_id = :m AND status = 'waiting'`,
        { m: id },
      );
    return {
      guest_link: token ? `${r.link_base || APP_DEFAULT}/meet/${token}` : null,
    };
  }

  // ── the lobby ───────────────────────────────────────────────────────────

  /** Someone in the meeting lets a guest in (or not). */
  async decide(a: Actor, id: number, guestId: number, body: any) {
    this.chat.assertUse(a);
    const r = await this.row(a.company_id, id);
    const people = await this.people(id);
    if (!people.some((p) => p.user_id === Number(a.user_id)))
      throw forbidden('Only people in this meeting can let guests in');
    const admit = body?.admit === true;
    const g = await this.db.one(
      'SELECT id, name, status FROM meeting_guests WHERE id = :g AND meeting_id = :m',
      { g: guestId, m: id },
    );
    if (!g) throw notFound('Guest');
    if (g.status === 'waiting') {
      await this.db.run(
        `UPDATE meeting_guests SET status = :s, decided_by = :me, decided_at = NOW() WHERE id = :g AND status = 'waiting'`,
        {
          s: admit ? 'admitted' : 'denied',
          me: a.user_id,
          g: guestId,
        },
      );
    }
    const now = await this.db.one(
      'SELECT status FROM meeting_guests WHERE id = :g',
      { g: guestId },
    );
    const status = String(now?.status || g.status);
    const me = await this.chat.nameOf(a);
    await this.live.publish(a.company_id, [GUEST_ID_BASE + guestId], {
      t: 'guest.decision',
      meeting_id: id,
      status,
      by: me,
    });
    await this.tell(a.company_id, people, {
      t: 'meeting.guest',
      meeting_id: id,
      guest: { id: guestId, name: g.name, status },
      by: me,
    });
    return { id: guestId, name: g.name, status, title: r.title };
  }

  /** What the join link shows before the guest says who they are. */
  async publicInfo(token: unknown) {
    const r = await this.byToken(token);
    const now = Date.now();
    const next = nextStart(this.times(r), now - Number(r.duration_min) * MIN);
    const liveCall = r.conversation_id
      ? await this.calls.liveCallIn(Number(r.conversation_id))
      : null;
    return {
      title: r.title,
      company: r.company_name || 'SameBook',
      organizer: this.organizerName(r),
      kind: r.kind === 'voice' ? 'voice' : 'video',
      next_start: next ? new Date(next).toISOString() : null,
      duration_min: Number(r.duration_min),
      tz_offset: Number(r.tz_offset),
      live: !!liveCall,
    };
  }

  private async byToken(token: unknown): Promise<any> {
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{16,48}$/.test(token))
      throw notFound('Meeting');
    const r = await this.db.one(
      `SELECT m.*, DATE_FORMAT(m.repeat_until, '%Y-%m-%d') AS until_s, u.first_name, u.last_name, u.email AS org_email, c.name AS company_name
       FROM meetings m LEFT JOIN users u ON u.id = m.organizer_id LEFT JOIN companies c ON c.id = m.company_id
       WHERE m.guest_token = :t AND m.cancelled_at IS NULL`,
      { t: token },
    );
    if (
      !r ||
      !(await this.modules.isEnabled(Number(r.company_id), CONNECT_MODULE))
    )
      throw notFound('Meeting');
    return r;
  }

  /** A guest types their name and waits; the people in the meeting are told. */
  async knock(token: unknown, body: any) {
    const r = await this.byToken(token);
    const name = cleanLine(body?.name, 60);
    if (name.length < 2)
      throw bad('Type your name so they know who is joining');
    const waiting = await this.db.one(
      `SELECT COUNT(*) AS n FROM meeting_guests WHERE meeting_id = :m AND status = 'waiting' AND created_at >= :since`,
      {
        m: r.id,
        since: sqlTime(Date.now() - LOBBY_HOURS * 3600_000),
      },
    );
    if (Number(waiting?.n) >= MAX_WAITING)
      throw new ConnectError(
        429,
        'Too many people are waiting to join — try again in a little while',
      );
    const secret = newToken(24);
    const gid = await this.db.insert(
      `INSERT INTO meeting_guests (meeting_id, company_id, name, secret_hash) VALUES (:m, :c, :n, :h)`,
      {
        m: r.id,
        c: r.company_id,
        n: name,
        h: sha(secret),
      },
    );
    const people = await this.people(Number(r.id));
    await this.tell(Number(r.company_id), people, {
      t: 'meeting.knock',
      meeting_id: Number(r.id),
      title: r.title,
      conversation_id: r.conversation_id ? Number(r.conversation_id) : null,
      guest: { id: gid, name },
    });
    return {
      secret,
      guest: { id: gid, name, status: 'waiting' },
      live: this.live.connectInfo(
        Number(r.company_id),
        GUEST_ID_BASE + gid,
        true,
      ),
      meeting: await this.publicInfo(token),
    };
  }

  private async guest(secret: unknown): Promise<{ g: any; r: any }> {
    if (typeof secret !== 'string' || secret.length < 20 || secret.length > 64)
      throw notFound('Guest');
    const g = await this.db.one(
      'SELECT * FROM meeting_guests WHERE secret_hash = :h',
      { h: sha(secret) },
    );
    if (!g || Date.now() - msOf(g.created_at) > LOBBY_HOURS * 3600_000)
      throw new ConnectError(
        410,
        'This invitation to join has run out — open the link again',
      );
    const r = await this.row(Number(g.company_id), Number(g.meeting_id));
    if (r.cancelled_at)
      throw new ConnectError(410, 'This meeting was cancelled');
    return { g, r };
  }

  /** The guest page (re)connecting: where they stand, and a fresh live token. */
  async guestStatus(body: any) {
    const { g, r } = await this.guest(body?.secret);
    const liveCall = r.conversation_id
      ? await this.calls.liveCallIn(Number(r.conversation_id))
      : null;
    return {
      guest: { id: Number(g.id), name: g.name, status: g.status },
      live: this.live.connectInfo(
        Number(r.company_id),
        GUEST_ID_BASE + Number(g.id),
        true,
      ),
      call_live: !!liveCall,
    };
  }

  /** An admitted guest joins the meeting's call (only while someone from the company is in it). */
  async guestJoin(body: any) {
    const { g, r } = await this.guest(body?.secret);
    if (g.status !== 'admitted')
      throw forbidden(
        g.status === 'denied'
          ? 'You were not let in to this meeting'
          : 'Wait until someone lets you in',
      );
    const liveCall = r.conversation_id
      ? await this.calls.liveCallIn(Number(r.conversation_id))
      : null;
    if (!liveCall) return { ended: true };
    const out = await this.calls.enterAsGuest(
      this.organizer(r),
      Number(r.conversation_id),
      liveCall.id,
      { u: GUEST_ID_BASE + Number(g.id), name: g.name },
      body?.device,
    );
    return { ...out, me: GUEST_ID_BASE + Number(g.id), title: r.title };
  }

  async guestLeave(body: any) {
    const { g, r } = await this.guest(body?.secret);
    const callId = Number(body?.call_id);
    if (!r.conversation_id || !Number.isInteger(callId)) return { left: true };
    await this.calls.leaveAsGuest(
      this.organizer(r),
      Number(r.conversation_id),
      callId,
      GUEST_ID_BASE + Number(g.id),
      body?.device,
    );
    return { left: true };
  }

  async guestPass(body: any) {
    const { g, r } = await this.guest(body?.secret);
    return this.calls.passFor(
      Number(r.company_id),
      Number(body?.call_id),
      GUEST_ID_BASE + Number(g.id),
      body?.device,
    );
  }

  /** For shaping messages and live events on a guest's behalf. */
  private organizer(r: any): Actor {
    return {
      company_id: Number(r.company_id),
      user_id: Number(r.organizer_id),
      permissions: [],
    };
  }

  private async guestIds(convId: number): Promise<number[]> {
    const live = await this.calls.liveCallIn(convId);
    return (live?.call.members || []).filter((m) => m.g).map((m) => m.u);
  }

  // ── reminders ───────────────────────────────────────────────────────────

  /** Where the relay calls us back when a reminder is due (null = can't be reached from outside). */
  private callbackUrl(): string | null {
    const prefix = (process.env.API_PREFIX || '').replace(/^\/+|\/+$/g, '');
    const explicit = (process.env.PUBLIC_API_URL || '')
      .trim()
      .replace(/\/+$/, '');
    const host = (process.env.VERCEL_PROJECT_PRODUCTION_URL || '').trim();
    const base = /^https?:\/\//.test(explicit)
      ? explicit
      : host
        ? `https://${host}`
        : null;
    if (!base) {
      if (!this.warnedNoCallback) {
        this.warnedNoCallback = true;
        this.appLogger
          .forContext('MeetingsService', 'reminders', {})
          .warn(
            'Meeting reminders are off here: set PUBLIC_API_URL (this server’s public address).',
          );
      }
      return null;
    }
    return `${base}${prefix ? `/${prefix}` : ''}/public/meetings/due`;
  }

  private async companyMeetings(companyId: number, now: number) {
    return this.db.sel(
      `SELECT m.*, DATE_FORMAT(m.repeat_until, '%Y-%m-%d') AS until_s, u.first_name, u.last_name, u.email AS org_email, c.name AS company_name
       FROM meetings m LEFT JOIN users u ON u.id = m.organizer_id LEFT JOIN companies c ON c.id = m.company_id
       WHERE m.company_id = :c AND m.cancelled_at IS NULL AND m.remind_min > 0
         AND ((m.repeat_rule <> 'none' AND (m.repeat_until IS NULL OR m.repeat_until >= :today)) OR m.starts_at >= :soon)`,
      {
        c: companyId,
        today: new Date(now - DAY).toISOString().slice(0, 10),
        soon: sqlTime(now - 5 * MIN),
      },
    );
  }

  /** The next meeting of this one still to be reminded about (null = none). */
  private upcoming(r: any, now: number): number | null {
    const t = this.times(r);
    const reminded = r.reminded_for ? msOf(r.reminded_for) : 0;
    let s = nextStart(t, now - 2 * MIN);
    if (s !== null && s <= reminded) s = nextStart(t, reminded + 1);
    return s;
  }

  /** When this company's next reminder is due (ms), or null. */
  private async nextReminder(
    companyId: number,
    now = Date.now(),
  ): Promise<number | null> {
    let best: number | null = null;
    for (const r of await this.companyMeetings(companyId, now)) {
      const s = this.upcoming(r, now);
      if (s === null) continue;
      const at = Math.max(now, s - Number(r.remind_min) * MIN);
      if (best === null || at < best) best = at;
    }
    return best;
  }

  /** Tells the relay when to wake us for this company's next reminder. */
  async reschedule(companyId: number) {
    const url = this.callbackUrl();
    if (!url) return;
    try {
      await this.live.schedule(
        companyId,
        await this.nextReminder(companyId),
        url,
      );
    } catch {
      // never blocks saving a meeting
    }
  }

  /** The relay's wake-up call: send what's due, say when to come back. */
  async due(ts: unknown, sig: unknown, body: any) {
    const companyId = Number(body?.company_id);
    if (
      !Number.isInteger(companyId) ||
      companyId <= 0 ||
      !this.live.fromRelay(ts, sig, companyId)
    )
      throw new ConnectError(401, 'Not from the relay');
    const now = Date.now();
    let sent = 0;
    for (const r of await this.companyMeetings(companyId, now)) {
      const s = this.upcoming(r, now);
      if (s === null || s - Number(r.remind_min) * MIN > now + 30_000) continue;
      // Only one wake-up wins each reminder.
      const won = await this.db.run(
        'UPDATE meetings SET reminded_for = :s WHERE id = :id AND (reminded_for IS NULL OR reminded_for < :s)',
        { s: sqlTime(s), id: r.id },
      );
      if (!won) continue;
      await this.remind(r, s, now);
      sent++;
    }
    return { sent, next_at: await this.nextReminder(companyId, now) };
  }

  private async remind(r: any, start: number, now: number) {
    const people = (await this.people(Number(r.id))).filter(
      (p) => p.response !== 'no',
    );
    const users = people.filter((p) => p.user_id).map((p) => Number(p.user_id));
    const mins = Math.max(0, Math.round((start - now) / MIN));
    const title =
      mins > 1
        ? `"${r.title}" starts in ${mins} minutes`
        : `"${r.title}" is starting`;
    await this.notifications.notify({
      companyId: Number(r.company_id),
      userIds: users,
      module: 'connect',
      type: 'meeting_reminder',
      title,
      body: whenText(start, Number(r.duration_min), Number(r.tz_offset)),
      link: `/app/meetings?m=${r.id}`,
      entityType: 'meeting',
      entityId: Number(r.id),
    });
    await this.live.publish(Number(r.company_id), users, {
      t: 'meeting.soon',
      meeting_id: Number(r.id),
      title: r.title,
      kind: r.kind,
      start: new Date(start).toISOString(),
      minutes: mins,
      conversation_id: r.conversation_id ? Number(r.conversation_id) : null,
    });
    await this.send(r, people, 'reminder', start, mins);
  }

  // ── telling people ──────────────────────────────────────────────────────

  private async bell(
    a: Actor,
    r: any,
    userIds: number[],
    type: string,
    title: string,
  ) {
    if (!userIds.length) return;
    await this.notifications.notify({
      companyId: a.company_id,
      userIds,
      module: 'connect',
      type,
      title,
      body: whenText(
        nextStart(this.times(r), Date.now() - Number(r.duration_min) * MIN) ??
          msOf(r.starts_at),
        Number(r.duration_min),
        Number(r.tz_offset),
      ),
      link: `/app/meetings?m=${r.id}`,
      entityType: 'meeting',
      entityId: Number(r.id),
      actorId: a.user_id,
    });
  }

  /** A live event to the colleagues among these people (and any guests given). */
  private async tell(
    companyId: number,
    people: Person[],
    event: { t: string; [k: string]: unknown },
    extra: number[] = [],
  ) {
    const ids = [
      ...new Set(people.filter((p) => p.user_id).map((p) => Number(p.user_id))),
      ...extra,
    ];
    if (ids.length) await this.live.publish(companyId, ids, event);
  }

  /**
   * The email for a meeting change, to everyone invited who has an email
   * (one message; a calendar invite rides along except for reminders).
   * 'off' = email isn't set up on this server.
   */
  private async send(
    r: any,
    people: Person[],
    kind: MailKind,
    start?: number,
    minutes?: number,
  ): Promise<'sent' | 'off' | 'failed' | 'none'> {
    const to = [
      ...new Set(
        people.filter((p) => p.email && p.active).map((p) => String(p.email)),
      ),
    ];
    if (!to.length) return 'none';
    if (!this.mail.configured) return 'off';
    const t = this.times(r);
    const first =
      start ??
      nextStart(t, Date.now() - Number(r.duration_min) * MIN) ??
      msOf(r.starts_at);
    const organizer = this.organizerName(r);
    const sender = this.mail.sender;
    const orgEmail = r.org_email ? String(r.org_email) : null;
    const anyOutside = people.some((p) => p.outside);
    const mail = meetingMail({
      kind,
      title: r.title,
      start: first,
      durationMin: Number(r.duration_min),
      tz: Number(r.tz_offset),
      repeat: kind === 'reminder' ? 'none' : r.repeat_rule,
      until: r.until_s,
      organizer,
      company: r.company_name || 'SameBook',
      agenda: r.agenda,
      appLink: this.appLink(r),
      guestLink: anyOutside ? this.guestLink(r) : null,
      remindMin: minutes,
    });
    const ics =
      kind === 'reminder'
        ? undefined
        : {
            method:
              kind === 'cancel' ? ('CANCEL' as const) : ('REQUEST' as const),
            content: icsFor({
              uid: `meeting-${r.id}@samebook`,
              sequence: Number(r.sequence),
              method: kind === 'cancel' ? 'CANCEL' : 'REQUEST',
              start: msOf(r.starts_at),
              durationMin: Number(r.duration_min),
              rrule: rruleFor(r.repeat_rule, r.until_s, Number(r.tz_offset)),
              title: r.title,
              description: [
                r.agenda || '',
                `Open in SameBook: ${this.appLink(r)}`,
                this.guestLink(r)
                  ? `Guests join here: ${this.guestLink(r)}`
                  : '',
              ]
                .filter(Boolean)
                .join('\n\n'),
              url: this.guestLink(r) || this.appLink(r),
              // The invite's organiser is the mailbox it's sent from, or Gmail
              // hides it as a fake; the real organiser is listed as the host.
              organizer: {
                name: organizer,
                email: sender || orgEmail || 'no-reply@samebook.app',
              },
              host: orgEmail ? { name: organizer, email: orgEmail } : null,
              attendees: people
                .filter((p) => p.email)
                .map((p) => ({ name: p.name, email: String(p.email) })),
            }),
          };
    const ok = await this.mail.sendMail({
      to: kind === 'reminder' ? String(sender || to[0]) : to.join(', '),
      ...(kind === 'reminder' ? { bcc: to.join(', ') } : {}),
      fromName: kind === 'reminder' ? 'SameBook' : `${organizer} via SameBook`,
      replyTo: orgEmail || undefined,
      subject: mail.subject,
      text: mail.text,
      html: mail.html,
      icalEvent: ics,
    });
    return ok ? 'sent' : 'failed';
  }
}
