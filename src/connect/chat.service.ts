import { Injectable } from '@nestjs/common';
import { NotificationsService } from '../notifications/notifications.service';
import { ConnectDb, ConnectError, bad, forbidden, iso, notFound, parseMeta, personName } from './connect-db';
import {
  Actor,
  MAX_BODY,
  MAX_DESCRIPTION,
  MAX_FILES_PER_MESSAGE,
  MAX_GROUP_MEMBERS,
  MAX_TITLE,
  PAGE_SIZE,
  canDelete,
  canEdit,
  canManage,
  canRemoveMember,
  canRunGroup,
  canUse,
  callNow,
  callOf,
  cleanBody,
  cleanLine,
  colorFor,
  directKey,
  idList,
  isEmoji,
  keepMentions,
  likePattern,
  nextOwner,
  posInt,
  preview,
  refKey,
  refsOf,
} from './connect.rules';
import { ChatFilesService, IncomingFile } from './chat-files.service';
import { ChatRecordsService } from './chat-records.service';
import { ConnectSettingsService } from './connect-settings.service';
import { RealtimeService } from './realtime.service';

interface Member {
  user_id: number;
  role: string;
  last_read_message_id: number;
  joined_order: number;
  name: string;
  designation: string | null;
  is_active: boolean;
}

interface Access {
  conv: any;
  me: Member | null;
  members: Member[];
  /** Reading as company chat Admin without being in the chat (read-only). */
  asAdmin: boolean;
}

/** Everyone in the company may chat (any role), so no extra condition. */
const CAN_CHAT_SQL = '1 = 1';

/** Unread = other people's live, non-system messages after my last read one. */
const UNREAD_SQL = `(SELECT COUNT(*) FROM chat_messages z
  WHERE z.conversation_id = m.conversation_id AND z.id > m.last_read_message_id
    AND (z.sender_id IS NULL OR z.sender_id <> m.user_id) AND z.deleted_at IS NULL AND z.kind <> 'SYSTEM')`;

@Injectable()
export class ChatService {
  /** Run before someone leaves or is taken out of a group (calls hang up for them). Never blocks the removal. */
  readonly beforeRemove: ((a: Actor, convId: number, userId: number) => Promise<void>)[] = [];

  constructor(
    private readonly db: ConnectDb,
    private readonly files: ChatFilesService,
    private readonly live: RealtimeService,
    private readonly notifications: NotificationsService,
    private readonly records: ChatRecordsService,
    private readonly settings: ConnectSettingsService,
  ) {}

  // ── access ──────────────────────────────────────────────────────────────

  assertUse(a: Actor) {
    if (!canUse(a)) throw forbidden('Please sign in again');
  }

  private async members(convId: number, t?: any): Promise<Member[]> {
    const rows = await this.db.sel(
      `SELECT m.user_id, m.role, m.last_read_message_id, m.id AS joined_order,
              u.first_name, u.last_name, u.email, u.designation, u.is_active
       FROM chat_members m JOIN users u ON u.id = m.user_id
       WHERE m.conversation_id = :id AND m.left_at IS NULL
       ORDER BY m.id`,
      { id: convId },
      t,
    );
    return rows.map((r) => ({
      user_id: Number(r.user_id),
      role: r.role,
      last_read_message_id: Number(r.last_read_message_id || 0),
      joined_order: Number(r.joined_order),
      name: personName(r.first_name, r.last_name, r.email),
      designation: r.designation || null,
      is_active: Number(r.is_active) === 1,
    }));
  }

  /** The chat, its members and my place in it; Admins may read any chat of their company. */
  private async access(a: Actor, convId: number, t?: any): Promise<Access> {
    this.assertUse(a);
    const conv = await this.db.one('SELECT * FROM chat_conversations WHERE id = :id AND company_id = :c', { id: convId, c: a.company_id }, t);
    if (!conv) throw notFound('Chat');
    const members = await this.members(convId, t);
    const me = members.find((m) => m.user_id === Number(a.user_id)) || null;
    if (!me && !canManage(a)) throw notFound('Chat');
    return { conv, me, members, asAdmin: !me };
  }

  private async memberOrThrow(a: Actor, convId: number, t?: any): Promise<Access & { me: Member }> {
    const acc = await this.access(a, convId, t);
    if (!acc.me) throw forbidden('Only people in this chat can write in it. As Admin you can read it.');
    return acc as Access & { me: Member };
  }

  /** For calls: the chat, its people and my place in it (people in the chat only). */
  memberAccess(a: Actor, convId: number) {
    return this.memberOrThrow(a, convId);
  }

  /** For calls: these messages in the shape the browser knows. */
  messagesByIds(a: Actor, convId: number, ids: number[]) {
    return this.loadMessages(a, convId, { ids });
  }

  /** People of this company who may chat (for "new chat", groups and @mentions). */
  async people(a: Actor) {
    this.assertUse(a);
    const rows = await this.db.sel(
      `SELECT u.id, u.first_name, u.last_name, u.email, u.designation, u.department
       FROM users u
       WHERE u.company_id = :c AND u.is_active = 1 AND ${CAN_CHAT_SQL}
       ORDER BY u.first_name, u.last_name, u.email`,
      { c: a.company_id },
    );
    return rows.map((u) => ({
      id: Number(u.id),
      name: personName(u.first_name, u.last_name, u.email),
      email: u.email,
      designation: u.designation || null,
      department: u.department || null,
      is_me: Number(u.id) === Number(a.user_id),
    }));
  }

  /** Of these ids, the active people of this company who may chat. */
  private async chatters(a: Actor, ids: number[], t?: any): Promise<Map<number, string>> {
    if (!ids.length) return new Map();
    const rows = await this.db.sel(
      `SELECT u.id, u.first_name, u.last_name, u.email FROM users u
       WHERE u.company_id = :c AND u.is_active = 1 AND u.id IN (:ids) AND ${CAN_CHAT_SQL}`,
      { c: a.company_id, ids },
      t,
    );
    return new Map(rows.map((u) => [Number(u.id), personName(u.first_name, u.last_name, u.email)]));
  }

  private async myName(a: Actor, t?: any): Promise<string> {
    const u = await this.db.one('SELECT first_name, last_name, email FROM users WHERE id = :id', { id: a.user_id }, t);
    return personName(u?.first_name, u?.last_name, u?.email);
  }

  // ── chats list ──────────────────────────────────────────────────────────

  async conversations(a: Actor) {
    this.assertUse(a);
    const rows = await this.db.sel(
      `SELECT c.id, c.kind, c.title, c.color, c.description, c.last_message_id, c.last_message_at, c.created_at,
              m.role, m.pinned, m.muted, m.last_read_message_id,
              (SELECT COUNT(*) FROM chat_members x WHERE x.conversation_id = c.id AND x.left_at IS NULL) AS member_count,
              ${UNREAD_SQL} AS unread,
              lm.sender_id AS lm_sender, lm.kind AS lm_kind, lm.body AS lm_body, lm.deleted_at AS lm_deleted,
              lm.meta AS lm_meta, lm.created_at AS lm_at,
              ls.first_name AS ls_first, ls.last_name AS ls_last, ls.email AS ls_email,
              ou.id AS o_id, ou.first_name AS o_first, ou.last_name AS o_last, ou.email AS o_email,
              ou.designation AS o_designation, ou.is_active AS o_active
       FROM chat_members m
       JOIN chat_conversations c ON c.id = m.conversation_id
       LEFT JOIN chat_messages lm ON lm.id = c.last_message_id
       LEFT JOIN users ls ON ls.id = lm.sender_id
       LEFT JOIN chat_members o ON c.kind = 'DIRECT' AND o.conversation_id = c.id AND o.user_id <> m.user_id
       LEFT JOIN users ou ON ou.id = o.user_id
       WHERE m.company_id = :c AND m.user_id = :me AND m.left_at IS NULL
       ORDER BY m.pinned DESC, COALESCE(c.last_message_at, c.created_at) DESC, c.id DESC
       LIMIT 500`,
      { c: a.company_id, me: a.user_id },
    );
    return rows.map((r) => this.summary(r, a));
  }

  private summary(r: any, a: Actor) {
    const other = r.kind === 'DIRECT' && r.o_id
      ? {
          id: Number(r.o_id),
          name: personName(r.o_first, r.o_last, r.o_email),
          designation: r.o_designation || null,
          active: Number(r.o_active) === 1,
        }
      : null;
    const meta = parseMeta(r.lm_meta);
    return {
      id: Number(r.id),
      kind: r.kind,
      title: r.kind === 'DIRECT' ? other?.name || 'Chat' : r.title,
      color: r.color || null,
      description: r.description || null,
      other,
      member_count: Number(r.member_count || 0),
      unread: Number(r.unread || 0),
      pinned: Number(r.pinned) === 1,
      muted: Number(r.muted) === 1,
      role: r.role,
      last_read_message_id: Number(r.last_read_message_id || 0),
      last_message: r.last_message_id
        ? {
            id: Number(r.last_message_id),
            kind: r.lm_kind,
            sender_id: r.lm_sender ? Number(r.lm_sender) : null,
            sender_name: r.lm_sender
              ? Number(r.lm_sender) === Number(a.user_id)
                ? 'You'
                : personName(r.ls_first, r.ls_last, r.ls_email)
              : null,
            preview: preview({ kind: r.lm_kind, body: r.lm_body, deleted_at: r.lm_deleted, files: Number(meta.files || 0), refs: refsOf(meta), call: callOf(meta), viewer: a.user_id }),
            created_at: iso(r.lm_at),
          }
        : null,
      last_message_at: iso(r.last_message_at) || iso(r.created_at),
    };
  }

  /** One chat in the list's shape (after it changed). */
  async conversationSummary(a: Actor, convId: number) {
    const all = await this.conversations(a);
    return all.find((c) => c.id === Number(convId)) || null;
  }

  async unread(a: Actor) {
    this.assertUse(a);
    const r = await this.db.one(
      `SELECT COALESCE(SUM(CASE WHEN m.muted = 0 THEN u.n ELSE 0 END), 0) AS total,
              COALESCE(SUM(CASE WHEN u.n > 0 AND m.muted = 0 THEN 1 ELSE 0 END), 0) AS chats
       FROM chat_members m
       JOIN (SELECT m.id, ${UNREAD_SQL} AS n FROM chat_members m
             WHERE m.company_id = :c AND m.user_id = :me AND m.left_at IS NULL) u ON u.id = m.id`,
      { c: a.company_id, me: a.user_id },
    );
    const muted = await this.db.sel(
      'SELECT conversation_id FROM chat_members WHERE company_id = :c AND user_id = :me AND left_at IS NULL AND muted = 1',
      { c: a.company_id, me: a.user_id },
    );
    return { total: Number(r?.total || 0), chats: Number(r?.chats || 0), muted: muted.map((m) => Number(m.conversation_id)) };
  }

  // ── one chat ────────────────────────────────────────────────────────────

  async conversation(a: Actor, convId: number) {
    const acc = await this.access(a, convId);
    const c = acc.conv;
    const other = c.kind === 'DIRECT' && !acc.asAdmin ? acc.members.find((m) => m.user_id !== Number(a.user_id)) || null : null;
    const runs = c.kind === 'GROUP' && canRunGroup(acc.me, a);
    return {
      id: Number(c.id),
      kind: c.kind,
      title: c.kind === 'DIRECT' ? (acc.asAdmin ? acc.members.map((m) => m.name).join(' & ') : other?.name || 'Chat') : c.title,
      description: c.description || null,
      color: c.color || null,
      created_at: iso(c.created_at),
      other: other ? { id: other.user_id, name: other.name, designation: other.designation, active: other.is_active } : null,
      members: acc.members.map((m) => ({
        user_id: m.user_id,
        name: m.name,
        designation: m.designation,
        role: m.role,
        active: m.is_active,
        last_read_message_id: m.last_read_message_id,
        is_me: m.user_id === Number(a.user_id),
      })),
      as_admin: acc.asAdmin,
      can: {
        send: !!acc.me && (c.kind === 'GROUP' || !!other?.is_active),
        run_group: runs,
        leave: !!acc.me && c.kind === 'GROUP',
        delete_any: canManage(a),
      },
      pinned: false,
      muted: false,
      ...(acc.me ? await this.myPrefs(convId, a.user_id) : {}),
      /** This chat belongs to a scheduled meeting (its page shows the time, notes and Join). */
      meeting_id: c.kind === 'GROUP' ? await this.meetingOf(convId) : null,
    };
  }

  private async meetingOf(convId: number): Promise<number | null> {
    const r = await this.db.one('SELECT id FROM meetings WHERE conversation_id = :id ORDER BY cancelled_at IS NULL DESC, id DESC LIMIT 1', { id: convId });
    return r ? Number(r.id) : null;
  }

  private async myPrefs(convId: number, userId: number) {
    const r = await this.db.one('SELECT pinned, muted FROM chat_members WHERE conversation_id = :id AND user_id = :u', { id: convId, u: userId });
    return { pinned: Number(r?.pinned) === 1, muted: Number(r?.muted) === 1 };
  }

  /** Opens (or makes) the 1-to-1 chat with this person. */
  async openDirect(a: Actor, body: any) {
    this.assertUse(a);
    const other = posInt(body?.user_id);
    if (!other) throw bad('Pick a person');
    if (other === Number(a.user_id)) throw bad('Pick someone other than yourself');
    const key = directKey(a.user_id, other);
    const existing = await this.db.one('SELECT id FROM chat_conversations WHERE company_id = :c AND direct_key = :k', { c: a.company_id, k: key });
    if (existing) {
      // Re-open for me if I somehow left it.
      await this.db.run('UPDATE chat_members SET left_at = NULL WHERE conversation_id = :id AND user_id IN (:ids)', { id: existing.id, ids: [a.user_id, other] });
      return this.conversation(a, Number(existing.id));
    }
    const ok = await this.chatters(a, [other]);
    if (!ok.has(other)) throw bad("This person's account is switched off or isn't in your company");
    let id: number;
    try {
      id = await this.db.tx(async (t) => {
        const cid = await this.db.insert(
          `INSERT INTO chat_conversations (company_id, kind, direct_key, created_by) VALUES (:c, 'DIRECT', :k, :me)`,
          { c: a.company_id, k: key, me: a.user_id },
          t,
        );
        await this.db.run(
          `INSERT INTO chat_members (conversation_id, company_id, user_id, role, added_by) VALUES (:id, :c, :me, 'MEMBER', :me), (:id, :c, :o, 'MEMBER', :me)`,
          { id: cid, c: a.company_id, me: a.user_id, o: other },
          t,
        );
        return cid;
      });
    } catch (e: any) {
      // Both people opened the chat at the same moment: use the one that won.
      if (!isDuplicate(e)) throw e;
      const won = await this.db.one('SELECT id FROM chat_conversations WHERE company_id = :c AND direct_key = :k', { c: a.company_id, k: key });
      if (!won) throw e;
      id = Number(won.id);
    }
    return this.conversation(a, id);
  }

  async createGroup(a: Actor, body: any) {
    this.assertUse(a);
    await this.settings.assert(a, 'groups');
    const title = cleanLine(body?.title, MAX_TITLE);
    if (!title) throw bad('Give the group a name');
    const description = cleanLine(body?.description, MAX_DESCRIPTION) || null;
    const wanted = idList(body?.member_ids, MAX_GROUP_MEMBERS).filter((id) => id !== Number(a.user_id));
    if (!wanted.length) throw bad('Add at least one person');
    if (wanted.length + 1 > MAX_GROUP_MEMBERS) throw bad(`A group can have at most ${MAX_GROUP_MEMBERS} people`);
    const ok = await this.chatters(a, wanted);
    const added = wanted.filter((id) => ok.has(id));
    if (!added.length) throw bad("None of these people are active in your company");
    const me = await this.myName(a);
    const { id, msgId } = await this.db.tx(async (t) => {
      const cid = await this.db.insert(
        `INSERT INTO chat_conversations (company_id, kind, title, description, color, created_by) VALUES (:c, 'GROUP', :title, :d, :color, :me)`,
        { c: a.company_id, title, d: description, color: colorFor(title), me: a.user_id },
        t,
      );
      const values = [a.user_id, ...added].map((_, i) => `(:id, :c, :u${i}, :r${i}, :me)`).join(', ');
      const repl: Record<string, unknown> = { id: cid, c: a.company_id, me: a.user_id };
      [a.user_id, ...added].forEach((u, i) => {
        repl[`u${i}`] = u;
        repl[`r${i}`] = i === 0 ? 'OWNER' : 'MEMBER';
      });
      await this.db.run(`INSERT INTO chat_members (conversation_id, company_id, user_id, role, added_by) VALUES ${values}`, repl, t);
      const mid = await this.systemMessage(a, cid, `${me} created the group "${title}"`, t);
      return { id: cid, msgId: mid };
    });
    await this.db.run('UPDATE chat_members SET last_read_message_id = :m WHERE conversation_id = :id AND user_id = :me', { m: msgId, id, me: a.user_id });
    await this.live.publish(a.company_id, [a.user_id, ...added], { t: 'conv.new', conversation_id: id });
    return this.conversation(a, id);
  }

  // ── meeting chats (step 4) ──────────────────────────────────────────────

  /** Colleagues who can be invited (id → name): active, in this company. */
  peopleByIds(a: Actor, ids: number[]) {
    return this.chatters(a, ids);
  }

  /** The organiser's name. */
  nameOf(a: Actor) {
    return this.myName(a);
  }

  /** A meeting's own chat: the organiser (owner) and the invited colleagues. */
  async meetingChat(a: Actor, title: string, userIds: number[]): Promise<number> {
    const others = [...new Set(userIds.map(Number))].filter((id) => id && id !== Number(a.user_id)).slice(0, MAX_GROUP_MEMBERS - 1);
    const name = cleanLine(title, MAX_TITLE) || 'Meeting';
    const me = await this.myName(a);
    const { id, msgId } = await this.db.tx(async (t) => {
      const cid = await this.db.insert(
        `INSERT INTO chat_conversations (company_id, kind, title, description, color, created_by) VALUES (:c, 'GROUP', :title, 'Meeting chat', :color, :me)`,
        { c: a.company_id, title: name, color: colorFor(name), me: a.user_id },
        t,
      );
      const everyone = [Number(a.user_id), ...others];
      const repl: Record<string, unknown> = { id: cid, c: a.company_id, me: a.user_id };
      everyone.forEach((u, i) => {
        repl[`u${i}`] = u;
        repl[`r${i}`] = i === 0 ? 'OWNER' : 'MEMBER';
      });
      await this.db.run(
        `INSERT INTO chat_members (conversation_id, company_id, user_id, role, added_by) VALUES ${everyone.map((_, i) => `(:id, :c, :u${i}, :r${i}, :me)`).join(', ')}`,
        repl,
        t,
      );
      const mid = await this.systemMessage(a, cid, `${me} scheduled the meeting "${name}"`, t);
      return { id: cid, msgId: mid };
    });
    await this.db.run('UPDATE chat_members SET last_read_message_id = :m WHERE conversation_id = :id AND user_id = :me', { m: msgId, id, me: a.user_id });
    await this.live.publish(a.company_id, [Number(a.user_id), ...others], { t: 'conv.new', conversation_id: id });
    return id;
  }

  /** Keeps a meeting's chat in step with the meeting: its name and who is in it. */
  async syncMeetingChat(a: Actor, convId: number, title: string, userIds: number[], organizerId: number) {
    const conv = await this.db.one('SELECT id, title, last_message_id FROM chat_conversations WHERE id = :id AND company_id = :c', { id: convId, c: a.company_id });
    if (!conv) return;
    const members = await this.members(convId);
    const want = new Set([Number(organizerId), ...userIds.map(Number)]);
    const present = new Set(members.map((m) => m.user_id));
    const ok = await this.chatters(a, [...want].filter((id) => !present.has(id)));
    const added = [...ok.keys()];
    const dropped = members.filter((m) => !want.has(m.user_id) && m.user_id !== Number(organizerId));
    const name = cleanLine(title, MAX_TITLE) || conv.title;
    if (!added.length && !dropped.length && name === conv.title) return;
    const me = await this.myName(a);
    const notes: string[] = [];
    if (name !== conv.title) notes.push(`${me} renamed the meeting to "${name}"`);
    if (added.length) notes.push(`${me} invited ${listNames(added.map((id) => ok.get(id)!))}`);
    if (dropped.length) notes.push(`${me} took ${listNames(dropped.map((m) => m.name))} off the meeting`);
    const ids = await this.db.tx(async (t) => {
      if (name !== conv.title) await this.db.run('UPDATE chat_conversations SET title = :title WHERE id = :id', { title: name, id: convId }, t);
      for (const u of added) {
        await this.db.run(
          `INSERT INTO chat_members (conversation_id, company_id, user_id, role, added_by, last_read_message_id)
           VALUES (:id, :c, :u, 'MEMBER', :me, :last)
           ON DUPLICATE KEY UPDATE left_at = NULL, role = 'MEMBER', added_by = :me, joined_at = NOW(), last_read_message_id = :last`,
          { id: convId, c: a.company_id, u, me: a.user_id, last: Number(conv.last_message_id || 0) },
          t,
        );
      }
      for (const m of dropped) {
        await this.db.run('UPDATE chat_members SET left_at = NOW(), pinned = 0 WHERE conversation_id = :id AND user_id = :u', { id: convId, u: m.user_id }, t);
      }
      const out: number[] = [];
      for (const n of notes) out.push(await this.systemMessage(a, convId, n, t));
      return out;
    });
    if (added.length) await this.live.publish(a.company_id, added, { t: 'conv.new', conversation_id: convId });
    if (dropped.length) await this.live.publish(a.company_id, dropped.map((m) => m.user_id), { t: 'conv.removed', conversation_id: convId });
    for (const id of ids) await this.announce(a, convId, id);
  }

  /** A line in a meeting's chat, e.g. "Ravi cancelled the meeting". */
  async meetingNote(a: Actor, convId: number, text: string) {
    const id = await this.systemMessage(a, convId, text);
    await this.announce(a, convId, id);
  }

  /** "Ravi added Priya" — a line in the chat, not from anyone. */
  private async systemMessage(a: Actor, convId: number, text: string, t?: any): Promise<number> {
    const id = await this.db.insert(
      `INSERT INTO chat_messages (company_id, conversation_id, sender_id, kind, body, meta) VALUES (:c, :id, NULL, 'SYSTEM', :b, :meta)`,
      { c: a.company_id, id: convId, b: text.slice(0, 500), meta: JSON.stringify({ actor: Number(a.user_id) }) },
      t,
    );
    await this.db.run('UPDATE chat_conversations SET last_message_id = :m, last_message_at = NOW() WHERE id = :id', { m: id, id: convId }, t);
    return id;
  }

  /** Tells everyone in the chat about a new system line and the change. */
  private async announce(a: Actor, convId: number, msgId: number | null, extra: number[] = []) {
    const members = await this.members(convId);
    const to = [...members.map((m) => m.user_id), ...extra];
    if (msgId) {
      const [msg] = await this.loadMessages(a, convId, { ids: [msgId] });
      if (msg) await this.live.publish(a.company_id, to, { t: 'msg.new', conversation_id: convId, message: msg });
    }
    await this.live.publish(a.company_id, to, { t: 'conv.update', conversation_id: convId });
  }

  async updateGroup(a: Actor, convId: number, body: any) {
    const acc = await this.access(a, convId);
    if (acc.conv.kind !== 'GROUP') throw bad('Only groups have a name');
    if (!canRunGroup(acc.me, a)) throw forbidden('Only group admins can change the group');
    const sets: string[] = [];
    const repl: Record<string, unknown> = { id: convId };
    const notes: string[] = [];
    const me = await this.myName(a);
    if (body?.title !== undefined) {
      const title = cleanLine(body.title, MAX_TITLE);
      if (!title) throw bad('Give the group a name');
      if (title !== acc.conv.title) {
        sets.push('title = :title');
        repl.title = title;
        notes.push(`${me} renamed the group to "${title}"`);
      }
    }
    if (body?.description !== undefined) {
      const d = cleanLine(body.description, MAX_DESCRIPTION) || null;
      if (d !== (acc.conv.description || null)) {
        sets.push('description = :d');
        repl.d = d;
        notes.push(`${me} changed the group description`);
      }
    }
    if (!sets.length) return this.conversation(a, convId);
    let msgId: number | null = null;
    await this.db.tx(async (t) => {
      await this.db.run(`UPDATE chat_conversations SET ${sets.join(', ')} WHERE id = :id`, repl, t);
      for (const n of notes) msgId = await this.systemMessage(a, convId, n, t);
    });
    await this.announce(a, convId, msgId);
    return this.conversation(a, convId);
  }

  async addMembers(a: Actor, convId: number, body: any) {
    const acc = await this.access(a, convId);
    if (acc.conv.kind !== 'GROUP') throw bad('People can only be added to groups');
    if (!canRunGroup(acc.me, a)) throw forbidden('Only group admins can add people');
    const present = new Set(acc.members.map((m) => m.user_id));
    const wanted = idList(body?.user_ids, MAX_GROUP_MEMBERS).filter((id) => !present.has(id));
    if (!wanted.length) throw bad('Pick people who are not in the group yet');
    if (present.size + wanted.length > MAX_GROUP_MEMBERS) throw bad(`A group can have at most ${MAX_GROUP_MEMBERS} people`);
    const ok = await this.chatters(a, wanted);
    const added = wanted.filter((id) => ok.has(id));
    if (!added.length) throw bad("These people aren't active in your company");
    const me = await this.myName(a);
    const names = added.map((id) => ok.get(id)!);
    const msgId = await this.db.tx(async (t) => {
      for (const u of added) {
        await this.db.run(
          `INSERT INTO chat_members (conversation_id, company_id, user_id, role, added_by, last_read_message_id)
           VALUES (:id, :c, :u, 'MEMBER', :me, :last)
           ON DUPLICATE KEY UPDATE left_at = NULL, role = 'MEMBER', added_by = :me, joined_at = NOW(), last_read_message_id = :last`,
          { id: convId, c: a.company_id, u, me: a.user_id, last: Number(acc.conv.last_message_id || 0) },
          t,
        );
      }
      return this.systemMessage(a, convId, `${me} added ${listNames(names)}`, t);
    });
    await this.live.publish(a.company_id, added, { t: 'conv.new', conversation_id: convId });
    await this.announce(a, convId, msgId);
    return this.conversation(a, convId);
  }

  async removeMember(a: Actor, convId: number, userId: number) {
    const acc = await this.access(a, convId);
    if (acc.conv.kind !== 'GROUP') throw bad("You can't leave a 1-to-1 chat");
    const target = acc.members.find((m) => m.user_id === Number(userId));
    if (!target) throw notFound('Person in this group');
    if (!canRemoveMember(acc.me, target, a)) throw forbidden('Only group admins can remove people');
    const me = await this.myName(a);
    const leaving = target.user_id === Number(a.user_id);
    const heir = target.role === 'OWNER' ? nextOwner(acc.members, target.user_id) : null;
    for (const hook of this.beforeRemove) await hook(a, convId, target.user_id).catch(() => undefined);
    const msgId = await this.db.tx(async (t) => {
      await this.db.run('UPDATE chat_members SET left_at = NOW(), pinned = 0 WHERE conversation_id = :id AND user_id = :u', { id: convId, u: target.user_id }, t);
      let m = await this.systemMessage(a, convId, leaving ? `${me} left the group` : `${me} removed ${target.name}`, t);
      if (heir) {
        await this.db.run(`UPDATE chat_members SET role = 'OWNER' WHERE conversation_id = :id AND user_id = :u`, { id: convId, u: heir.user_id }, t);
        m = await this.systemMessage(a, convId, `${heir.name} now owns the group`, t);
      }
      return m;
    });
    await this.live.publish(a.company_id, [target.user_id], { t: 'conv.removed', conversation_id: convId });
    await this.announce(a, convId, msgId);
    return leaving ? { left: true } : this.conversation(a, convId);
  }

  async setRole(a: Actor, convId: number, userId: number, body: any) {
    const acc = await this.access(a, convId);
    if (acc.conv.kind !== 'GROUP') throw bad('Only groups have admins');
    if (!canRunGroup(acc.me, a)) throw forbidden('Only group admins can do this');
    const role = body?.role === 'ADMIN' ? 'ADMIN' : body?.role === 'MEMBER' ? 'MEMBER' : null;
    if (!role) throw bad('Role must be ADMIN or MEMBER');
    const target = acc.members.find((m) => m.user_id === Number(userId));
    if (!target) throw notFound('Person in this group');
    if (target.role === 'OWNER') throw bad("The group owner's role can't be changed");
    if (target.role === role) return this.conversation(a, convId);
    const me = await this.myName(a);
    const msgId = await this.db.tx(async (t) => {
      await this.db.run('UPDATE chat_members SET role = :r WHERE conversation_id = :id AND user_id = :u', { r: role, id: convId, u: target.user_id }, t);
      return this.systemMessage(a, convId, role === 'ADMIN' ? `${me} made ${target.name} a group admin` : `${me} made ${target.name} a member`, t);
    });
    await this.announce(a, convId, msgId);
    return this.conversation(a, convId);
  }

  /** Pin / mute, for me only. */
  async setPrefs(a: Actor, convId: number, body: any) {
    await this.memberOrThrow(a, convId);
    const sets: string[] = [];
    const repl: Record<string, unknown> = { id: convId, u: a.user_id };
    if (typeof body?.pinned === 'boolean') {
      sets.push('pinned = :p');
      repl.p = body.pinned ? 1 : 0;
    }
    if (typeof body?.muted === 'boolean') {
      sets.push('muted = :mu');
      repl.mu = body.muted ? 1 : 0;
    }
    if (!sets.length) throw bad('Nothing to change');
    await this.db.run(`UPDATE chat_members SET ${sets.join(', ')} WHERE conversation_id = :id AND user_id = :u`, repl);
    await this.live.publish(a.company_id, [a.user_id], { t: 'conv.update', conversation_id: convId });
    return this.myPrefs(convId, a.user_id);
  }

  // ── messages ────────────────────────────────────────────────────────────

  async messages(a: Actor, convId: number, q: any) {
    await this.access(a, convId);
    const limit = Math.min(Math.max(Number(q?.limit) || PAGE_SIZE, 1), 100);
    const before = posInt(q?.before);
    const after = posInt(q?.after);
    const around = posInt(q?.around);
    if (around) {
      const older = await this.loadMessages(a, convId, { before: around + 1, limit: Math.ceil(limit / 2) + 1 });
      const newer = await this.loadMessages(a, convId, { after: around, limit: Math.floor(limit / 2) + 1 });
      const hasOlder = older.length > Math.ceil(limit / 2);
      const hasNewer = newer.length > Math.floor(limit / 2);
      return {
        messages: [...(hasOlder ? older.slice(1) : older), ...(hasNewer ? newer.slice(0, -1) : newer)],
        has_older: hasOlder,
        has_newer: hasNewer,
      };
    }
    if (after) {
      const rows = await this.loadMessages(a, convId, { after, limit: limit + 1 });
      return { messages: rows.slice(0, limit), has_older: true, has_newer: rows.length > limit };
    }
    const rows = await this.loadMessages(a, convId, { before: before || undefined, limit: limit + 1 });
    const hasOlder = rows.length > limit;
    return { messages: hasOlder ? rows.slice(1) : rows, has_older: hasOlder, has_newer: false };
  }

  /**
   * Messages in time order with their sender, files, reactions and the
   * message each one replies to. before/after are exclusive message ids.
   */
  private async loadMessages(
    a: Actor,
    convId: number,
    opts: { before?: number; after?: number; limit?: number; ids?: number[] },
  ): Promise<any[]> {
    const where = ['x.conversation_id = :id', 'x.company_id = :c'];
    const repl: Record<string, unknown> = { id: convId, c: a.company_id };
    if (opts.ids?.length) {
      where.push('x.id IN (:ids)');
      repl.ids = opts.ids;
    }
    if (opts.before) {
      where.push('x.id < :before');
      repl.before = opts.before;
    }
    if (opts.after) {
      where.push('x.id > :after');
      repl.after = opts.after;
    }
    const order = opts.after ? 'ASC' : 'DESC';
    const limit = Math.min(Math.max(Number(opts.limit) || PAGE_SIZE, 1), 101);
    const rows = await this.db.sel(
      `SELECT x.id, x.conversation_id, x.sender_id, x.kind, x.body, x.reply_to_id, x.meta, x.client_id,
              x.edited_at, x.deleted_at, x.created_at, u.first_name, u.last_name, u.email
       FROM chat_messages x LEFT JOIN users u ON u.id = x.sender_id
       WHERE ${where.join(' AND ')}
       ORDER BY x.id ${order}
       LIMIT ${limit}`,
      repl,
    );
    if (order === 'DESC') rows.reverse();
    if (!rows.length) return [];
    const live = rows.filter((r) => !r.deleted_at).map((r) => Number(r.id));
    // One query after another, never in parallel: parallel queries open extra
    // database connections, and the database allows only 500 new ones an hour.
    const reactions: any[] = live.length
      ? await this.db.sel('SELECT message_id, emoji, user_id FROM chat_reactions WHERE message_id IN (:ids) ORDER BY created_at', { ids: live })
      : [];
    const files = live.length ? await this.files.forMessages(live) : new Map<number, any[]>();
    const replies = await this.replyPreviews(
      convId,
      rows.map((r) => Number(r.reply_to_id)).filter((n) => n > 0),
      a,
    );
    const byMsg = new Map<number, Map<string, number[]>>();
    for (const r of reactions) {
      const m = byMsg.get(Number(r.message_id)) || new Map<string, number[]>();
      m.set(r.emoji, [...(m.get(r.emoji) || []), Number(r.user_id)]);
      byMsg.set(Number(r.message_id), m);
    }
    return rows.map((r) => {
      const meta = parseMeta(r.meta);
      const deleted = !!r.deleted_at;
      const rx = byMsg.get(Number(r.id));
      return {
        id: Number(r.id),
        conversation_id: Number(r.conversation_id),
        kind: r.kind,
        sender: r.sender_id ? { id: Number(r.sender_id), name: personName(r.first_name, r.last_name, r.email) } : null,
        body: deleted ? null : r.body || '',
        mentions: deleted ? [] : Array.isArray(meta.mentions) ? meta.mentions.map(Number) : [],
        files: deleted ? [] : files.get(Number(r.id)) || [],
        // Only which records, never their details: each reader's browser asks
        // for the cards it may see (/connect/cards), so live events stay safe.
        refs: deleted ? [] : refsOf(meta),
        // A call's state as it stands now (a ringing call nobody ended counts as missed).
        call: !deleted && r.kind === 'CALL' && callOf(meta) ? callNow(callOf(meta)!) : null,
        reactions: rx ? [...rx.entries()].map(([emoji, users]) => ({ emoji, users })) : [],
        reply_to: r.reply_to_id ? replies.get(Number(r.reply_to_id)) || { id: Number(r.reply_to_id), missing: true } : null,
        client_id: r.client_id || null,
        edited: !!r.edited_at,
        deleted,
        created_at: iso(r.created_at),
      };
    });
  }

  private async replyPreviews(convId: number, ids: number[], a: Actor): Promise<Map<number, any>> {
    if (!ids.length) return new Map();
    const rows = await this.db.sel(
      `SELECT x.id, x.sender_id, x.kind, x.body, x.meta, x.deleted_at, u.first_name, u.last_name, u.email
       FROM chat_messages x LEFT JOIN users u ON u.id = x.sender_id
       WHERE x.id IN (:ids) AND x.conversation_id = :id AND x.company_id = :c`,
      { ids: [...new Set(ids)], id: convId, c: a.company_id },
    );
    return new Map(
      rows.map((r) => [
        Number(r.id),
        {
          id: Number(r.id),
          sender_name: r.sender_id ? personName(r.first_name, r.last_name, r.email) : null,
          preview: preview(
            { kind: r.kind, body: r.body, deleted_at: r.deleted_at, files: Number(parseMeta(r.meta).files || 0), refs: refsOf(parseMeta(r.meta)), call: callOf(parseMeta(r.meta)), viewer: a.user_id },
            120,
          ),
          deleted: !!r.deleted_at,
        },
      ]),
    );
  }

  async send(a: Actor, convId: number, body: any) {
    const acc = await this.memberOrThrow(a, convId);
    if (acc.conv.kind === 'DIRECT') {
      const other = acc.members.find((m) => m.user_id !== Number(a.user_id));
      if (!other?.is_active) throw bad(`${other?.name || 'This person'}'s account is switched off, so they can't get messages`);
    }
    const text = cleanBody(body?.body);
    if (text.length > MAX_BODY) throw bad(`A message can be at most ${MAX_BODY} characters`);
    const incoming: IncomingFile[] = Array.isArray(body?.files) ? body.files.slice(0, MAX_FILES_PER_MESSAGE + 1) : [];
    if (incoming.length > MAX_FILES_PER_MESSAGE) throw bad(`Send at most ${MAX_FILES_PER_MESSAGE} files at a time`);
    const hasRefs = Array.isArray(body?.refs) ? body.refs.length > 0 : !!body?.refs;
    if (!text && !incoming.length && !hasRefs) throw bad('Write a message or attach a file');
    const clientId = typeof body?.client_id === 'string' && /^[A-Za-z0-9_-]{6,40}$/.test(body.client_id) ? body.client_id : null;
    if (clientId) {
      // A retry of a message that already arrived: answer with it, don't save it twice.
      const dup = await this.db.one('SELECT id FROM chat_messages WHERE conversation_id = :id AND sender_id = :me AND client_id = :k', {
        id: convId,
        me: a.user_id,
        k: clientId,
      });
      if (dup) return (await this.loadMessages(a, convId, { ids: [Number(dup.id)] }))[0];
    }
    let replyTo: number | null = posInt(body?.reply_to_id);
    if (replyTo) {
      const r = await this.db.one('SELECT id FROM chat_messages WHERE id = :r AND conversation_id = :id', { r: replyTo, id: convId });
      if (!r) replyTo = null;
    }
    const mentions = keepMentions(body?.mentions, acc.members.map((m) => m.user_id), a.user_id);
    // Each record must exist and be the sender's to see (same rules as its page).
    const refs = hasRefs ? await this.records.check(a, body.refs) : [];
    if (!text && !incoming.length && !refs.length) throw bad('Write a message or attach a file');
    const checked = incoming.length ? await this.files.checkIncoming(a, convId, incoming) : [];
    const meta: Record<string, unknown> = {};
    if (mentions.length) meta.mentions = mentions;
    if (checked.length) meta.files = checked.length;
    if (refs.length) meta.refs = refs;

    const save = () => this.db.tx(async (t) => {
      const id = await this.db.insert(
        `INSERT INTO chat_messages (company_id, conversation_id, sender_id, kind, body, reply_to_id, meta, client_id)
         VALUES (:c, :id, :me, 'TEXT', :b, :r, :meta, :k)`,
        {
          c: a.company_id,
          id: convId,
          me: a.user_id,
          b: text || null,
          r: replyTo,
          meta: Object.keys(meta).length ? JSON.stringify(meta) : null,
          k: clientId,
        },
        t,
      );
      if (checked.length) await this.files.attach(a, convId, id, checked, t);
      await this.db.run('UPDATE chat_conversations SET last_message_id = :m, last_message_at = NOW() WHERE id = :id', { m: id, id: convId }, t);
      await this.db.run('UPDATE chat_members SET last_read_message_id = :m WHERE conversation_id = :id AND user_id = :me', { m: id, id: convId, me: a.user_id }, t);
      return id;
    });
    let msgId: number;
    try {
      msgId = await save();
    } catch (e) {
      // The same message sent twice at once (a retry): the first one wins.
      if (!clientId || !isDuplicate(e)) throw e;
      const dup = await this.db.one('SELECT id FROM chat_messages WHERE conversation_id = :id AND sender_id = :me AND client_id = :k', { id: convId, me: a.user_id, k: clientId });
      if (!dup) throw e;
      return (await this.loadMessages(a, convId, { ids: [Number(dup.id)] }))[0];
    }
    const [message] = await this.loadMessages(a, convId, { ids: [msgId] });
    const to = acc.members.map((m) => m.user_id);
    await this.live.publish(a.company_id, to, {
      t: 'msg.new',
      conversation_id: convId,
      conversation: { kind: acc.conv.kind, title: acc.conv.kind === 'GROUP' ? acc.conv.title : null },
      message,
    });
    if (mentions.length) {
      const where = acc.conv.kind === 'GROUP' ? ` in ${acc.conv.title}` : '';
      await this.notifications.notify({
        companyId: a.company_id,
        userIds: mentions,
        module: 'connect',
        type: 'chat_mention',
        title: `${message.sender?.name || 'Someone'} mentioned you${where}`,
        body: preview({ kind: 'TEXT', body: text, files: checked.length, refs }, 200),
        link: `/app/chat?c=${convId}&m=${msgId}`,
        entityType: 'chat_message',
        entityId: msgId,
        actorId: a.user_id,
      });
    }
    return message;
  }

  private async messageAccess(a: Actor, messageId: number) {
    const msg = await this.db.one('SELECT * FROM chat_messages WHERE id = :id AND company_id = :c', { id: messageId, c: a.company_id });
    if (!msg) throw notFound('Message');
    const acc = await this.access(a, Number(msg.conversation_id));
    return { msg, acc };
  }

  async edit(a: Actor, messageId: number, body: any) {
    const { msg, acc } = await this.messageAccess(a, messageId);
    if (!acc.me || !canEdit(msg, a)) throw forbidden('You can only edit your own messages');
    const text = cleanBody(body?.body);
    if (text.length > MAX_BODY) throw bad(`A message can be at most ${MAX_BODY} characters`);
    const meta = parseMeta(msg.meta);
    const files = Number(meta.files || 0);
    const before = refsOf(meta);
    // Records change only when the edit sends a new list.
    const refs = body?.refs === undefined ? before : await this.records.check(a, body.refs);
    if (!text && !files && !refs.length) throw bad("A message can't be empty — delete it instead");
    const sameRefs = refs.map(refKey).join(',') === before.map(refKey).join(',');
    if (text === (msg.body || '') && sameRefs) return (await this.loadMessages(a, Number(msg.conversation_id), { ids: [messageId] }))[0];
    const mentions = keepMentions(body?.mentions ?? meta.mentions, acc.members.map((m) => m.user_id), a.user_id);
    if (mentions.length) meta.mentions = mentions;
    else delete meta.mentions;
    if (refs.length) meta.refs = refs;
    else delete meta.refs;
    await this.db.run('UPDATE chat_messages SET body = :b, meta = :meta, edited_at = NOW() WHERE id = :id', {
      b: text || null,
      meta: Object.keys(meta).length ? JSON.stringify(meta) : null,
      id: messageId,
    });
    const [message] = await this.loadMessages(a, Number(msg.conversation_id), { ids: [messageId] });
    await this.live.publish(a.company_id, acc.members.map((m) => m.user_id), { t: 'msg.edit', conversation_id: Number(msg.conversation_id), message });
    return message;
  }

  async remove(a: Actor, messageId: number) {
    const { msg, acc } = await this.messageAccess(a, messageId);
    if (!canDelete(msg, a)) throw forbidden('You can only delete your own messages');
    const convId = Number(msg.conversation_id);
    await this.db.tx(async (t) => {
      await this.db.run('UPDATE chat_messages SET deleted_at = NOW(), deleted_by = :me, body = NULL, meta = NULL WHERE id = :id', { me: a.user_id, id: messageId }, t);
      await this.db.run('DELETE FROM chat_reactions WHERE message_id = :id', { id: messageId }, t);
    });
    await this.live.publish(a.company_id, acc.members.map((m) => m.user_id), { t: 'msg.delete', conversation_id: convId, message_id: messageId });
    return { id: messageId, deleted: true };
  }

  /** Adds my reaction, or takes it back if I already reacted with it. */
  async react(a: Actor, messageId: number, body: any) {
    const { msg, acc } = await this.messageAccess(a, messageId);
    if (!acc.me) throw forbidden('Only people in this chat can react');
    if (msg.deleted_at || msg.kind === 'SYSTEM') throw bad("You can't react to this message");
    const emoji = body?.emoji;
    if (!isEmoji(emoji)) throw bad('Pick an emoji');
    const removed = await this.db.run('DELETE FROM chat_reactions WHERE message_id = :id AND user_id = :me AND emoji = :e', { id: messageId, me: a.user_id, e: emoji });
    if (!removed) {
      const mine = await this.db.one('SELECT COUNT(*) AS n FROM chat_reactions WHERE message_id = :id AND user_id = :me', { id: messageId, me: a.user_id });
      if (Number(mine?.n || 0) >= 10) throw bad('That is enough reactions on one message');
      await this.db.run('INSERT IGNORE INTO chat_reactions (message_id, user_id, emoji, company_id) VALUES (:id, :me, :e, :c)', {
        id: messageId,
        me: a.user_id,
        e: emoji,
        c: a.company_id,
      });
    }
    const rows = await this.db.sel('SELECT emoji, user_id FROM chat_reactions WHERE message_id = :id ORDER BY created_at', { id: messageId });
    const grouped = new Map<string, number[]>();
    for (const r of rows) grouped.set(r.emoji, [...(grouped.get(r.emoji) || []), Number(r.user_id)]);
    const reactions = [...grouped.entries()].map(([e, users]) => ({ emoji: e, users }));
    const convId = Number(msg.conversation_id);
    await this.live.publish(a.company_id, acc.members.map((m) => m.user_id), { t: 'msg.react', conversation_id: convId, message_id: messageId, reactions });
    return { message_id: messageId, reactions };
  }

  /** I have read up to this message (never moves backwards). */
  async markRead(a: Actor, convId: number, body: any) {
    const acc = await this.access(a, convId);
    if (!acc.me) return { last_read_message_id: 0 }; // an Admin reading along leaves no trace
    const last = Number(acc.conv.last_message_id || 0);
    const upTo = Math.min(posInt(body?.message_id) || last, last);
    if (upTo <= acc.me.last_read_message_id) return { last_read_message_id: acc.me.last_read_message_id };
    await this.db.run('UPDATE chat_members SET last_read_message_id = GREATEST(last_read_message_id, :m) WHERE conversation_id = :id AND user_id = :me', {
      m: upTo,
      id: convId,
      me: a.user_id,
    });
    await this.live.publish(a.company_id, acc.members.map((m) => m.user_id), { t: 'conv.read', conversation_id: convId, user_id: Number(a.user_id), message_id: upTo });
    return { last_read_message_id: upTo };
  }

  // ── search & admin ──────────────────────────────────────────────────────

  async search(a: Actor, q: any) {
    this.assertUse(a);
    const like = likePattern(q?.q);
    if (!like) return { messages: [], conversations: [], people: [] };
    // Sequential on purpose (one database connection per request).
    const messages = await this.db.sel(
        `SELECT x.id, x.conversation_id, x.body, x.created_at, x.sender_id, u.first_name, u.last_name, u.email,
                c.kind, c.title, ou.first_name AS o_first, ou.last_name AS o_last, ou.email AS o_email
         FROM chat_members m
         JOIN chat_messages x ON x.conversation_id = m.conversation_id
         JOIN chat_conversations c ON c.id = m.conversation_id
         LEFT JOIN users u ON u.id = x.sender_id
         LEFT JOIN chat_members o ON c.kind = 'DIRECT' AND o.conversation_id = c.id AND o.user_id <> m.user_id
         LEFT JOIN users ou ON ou.id = o.user_id
         WHERE m.company_id = :c AND m.user_id = :me AND m.left_at IS NULL
           AND x.deleted_at IS NULL AND x.kind = 'TEXT' AND x.body LIKE :q
         ORDER BY x.id DESC LIMIT 40`,
        { c: a.company_id, me: a.user_id, q: like },
      );
    const conversations = await this.db.sel(
        `SELECT c.id, c.title, c.color FROM chat_members m JOIN chat_conversations c ON c.id = m.conversation_id
         WHERE m.company_id = :c AND m.user_id = :me AND m.left_at IS NULL AND c.kind = 'GROUP' AND c.title LIKE :q
         ORDER BY c.last_message_at DESC LIMIT 10`,
        { c: a.company_id, me: a.user_id, q: like },
      );
    const people = await this.db.sel(
        `SELECT u.id, u.first_name, u.last_name, u.email, u.designation FROM users u
         WHERE u.company_id = :c AND u.is_active = 1 AND u.id <> :me
           AND (CONCAT_WS(' ', u.first_name, u.last_name) LIKE :q OR u.email LIKE :q) AND ${CAN_CHAT_SQL}
         ORDER BY u.first_name LIMIT 10`,
        { c: a.company_id, me: a.user_id, q: like },
      );
    return {
      messages: messages.map((r) => ({
        id: Number(r.id),
        conversation_id: Number(r.conversation_id),
        conversation_title: r.kind === 'DIRECT' ? personName(r.o_first, r.o_last, r.o_email) : r.title,
        sender_name: Number(r.sender_id) === Number(a.user_id) ? 'You' : personName(r.first_name, r.last_name, r.email),
        snippet: snippetAround(r.body || '', String(q.q || '').trim()),
        created_at: iso(r.created_at),
      })),
      conversations: conversations.map((r) => ({ id: Number(r.id), title: r.title, color: r.color })),
      people: people.map((u) => ({ id: Number(u.id), name: personName(u.first_name, u.last_name, u.email), designation: u.designation || null })),
    };
  }

  /** Every chat in the company, for Admins (connect.manage). */
  async adminConversations(a: Actor, q: any) {
    this.assertUse(a);
    if (!canManage(a)) throw forbidden('Only Admins can see every chat');
    const like = likePattern(q?.q);
    const rows = await this.db.sel(
      `SELECT c.id, c.kind, c.title, c.color, c.last_message_at, c.created_at,
              (SELECT COUNT(*) FROM chat_messages z WHERE z.conversation_id = c.id AND z.kind <> 'SYSTEM') AS messages,
              (SELECT GROUP_CONCAT(CONCAT_WS(' ', u.first_name, u.last_name) ORDER BY m.id SEPARATOR ', ')
                 FROM chat_members m JOIN users u ON u.id = m.user_id
                 WHERE m.conversation_id = c.id AND m.left_at IS NULL) AS people,
              (SELECT COUNT(*) FROM chat_members m WHERE m.conversation_id = c.id AND m.left_at IS NULL) AS member_count
       FROM chat_conversations c
       WHERE c.company_id = :c AND c.last_message_id IS NOT NULL
       ${like ? `AND (c.title LIKE :q OR EXISTS (SELECT 1 FROM chat_members m JOIN users u ON u.id = m.user_id
                 WHERE m.conversation_id = c.id AND CONCAT_WS(' ', u.first_name, u.last_name, u.email) LIKE :q))` : ''}
       ORDER BY c.last_message_at DESC
       LIMIT 300`,
      { c: a.company_id, q: like },
    );
    return rows.map((r) => ({
      id: Number(r.id),
      kind: r.kind,
      title: r.kind === 'DIRECT' ? (r.people || '').split(', ').join(' & ') : r.title,
      color: r.color || null,
      people: r.people || '',
      member_count: Number(r.member_count || 0),
      messages: Number(r.messages || 0),
      last_message_at: iso(r.last_message_at),
    }));
  }

  /** Where the browser connects for live updates (null = off; the page polls). */
  liveInfo(a: Actor) {
    this.assertUse(a);
    const live = this.live.connectInfo(a.company_id, a.user_id);
    // Without live updates the page refreshes on a timer. Kept slow: each
    // refresh can cost a new database connection (500 an hour, shared).
    return { live, poll_seconds: 90, ...(live ? {} : { reason: this.live.problem }) };
  }
}

/** MariaDB said a unique key is already taken (two requests raced). */
const isDuplicate = (e: any): boolean =>
  e?.name === 'SequelizeUniqueConstraintError' || e?.parent?.errno === 1062 || e?.original?.errno === 1062 || e?.parent?.code === 'ER_DUP_ENTRY';

const listNames = (names: string[]): string =>
  names.length <= 1 ? names[0] || '' : names.length <= 4 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : `${names.slice(0, 3).join(', ')} and ${names.length - 3} others`;

/** The words around the first match, so search results show why they matched. */
const snippetAround = (text: string, q: string, width = 120): string => {
  const flat = text.replace(/\s+/g, ' ').trim();
  const i = q ? flat.toLowerCase().indexOf(q.toLowerCase()) : -1;
  if (i < 0 || flat.length <= width) return flat.slice(0, width);
  const start = Math.max(0, i - Math.floor((width - q.length) / 2));
  const s = flat.slice(start, start + width);
  return `${start > 0 ? '…' : ''}${s}${start + width < flat.length ? '…' : ''}`;
};

export { ConnectError };
