// Pure Chat & Meetings rules: who may do what, input cleaning, previews.
// No DB or network, so all of it is unit-tested in connect.rules.spec.ts.

export const CONNECT_MODULE = 'connect';
export const CONNECT_PERMS = {
  /** Kept for old roles; chat no longer needs it (everyone in the company can chat). */
  use: 'connect.use',
  /** Read every chat in the company, manage any group, delete any message. */
  manage: 'connect.manage',
} as const;

export const MAX_BODY = 4000;
export const MAX_TITLE = 80;
export const MAX_DESCRIPTION = 300;
export const MAX_GROUP_MEMBERS = 256;
export const MAX_FILES_PER_MESSAGE = 10;
export const MAX_FILE_MB = 25;
export const PAGE_SIZE = 40;

export type ConversationKind = 'DIRECT' | 'GROUP';
export type MemberRole = 'OWNER' | 'ADMIN' | 'MEMBER';
export type MessageKind = 'TEXT' | 'SYSTEM' | 'CARD' | 'CALL';

export const GROUP_COLORS = ['indigo', 'blue', 'teal', 'green', 'amber', 'orange', 'rose', 'violet'] as const;

export interface Actor {
  company_id: number;
  user_id: number;
  permissions: string[];
}

/**
 * Everyone signed in to a company that has the add-on may chat (the owner's
 * rule, 8 Dec 2026) — the add-on guard has already checked the company.
 */
export const canUse = (a: Actor) => Number(a.company_id) > 0 && Number(a.user_id) > 0;
export const canManage = (a: Actor) => a.permissions.includes(CONNECT_PERMS.manage);

/** One 1-to-1 chat per pair: "3:12" whoever starts it. */
export const directKey = (a: number, b: number): string => {
  const [x, y] = [Number(a), Number(b)].sort((p, q) => p - q);
  return `${x}:${y}`;
};

/** Trims, drops control characters (keeps new lines and tabs), caps the length. */
export const cleanBody = (raw: unknown): string => {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/\n{4,}/g, '\n\n\n')
    .trim();
};

export const cleanLine = (raw: unknown, max: number): string =>
  typeof raw === 'string'
    ? raw
        .replace(/[\u0000-\u001f\u007f]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, max)
        .trim()
    : '';

/** A list of positive whole ids, de-duplicated, at most `max`. */
export const idList = (raw: unknown, max = 500): number[] => {
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(',') : [];
  const out: number[] = [];
  for (const v of list) {
    const n = Number(v);
    if (Number.isInteger(n) && n > 0 && !out.includes(n)) out.push(n);
    if (out.length >= max) break;
  }
  return out;
};

/** A positive whole id or null. */
export const posInt = (raw: unknown): number | null => {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
};

/**
 * Reactions are emoji only: 1–16 characters, no letters, digits, spaces or
 * markup (so nobody can "react" with a word).
 */
export const isEmoji = (raw: unknown): raw is string => {
  if (typeof raw !== 'string') return false;
  const s = raw.trim();
  if (!s || s.length > 16 || s !== raw) return false;
  if (/[\p{L}\p{N}\s<>"'`&]/u.test(s)) return false;
  return /\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(s);
};

/** Mentions are only kept for people in the chat, and never yourself. */
export const keepMentions = (raw: unknown, memberIds: number[], me: number): number[] => {
  const members = new Set(memberIds.map(Number));
  return idList(raw, 50).filter((id) => members.has(id) && id !== Number(me));
};

export interface MessageLike {
  sender_id: number | null;
  kind: string;
  deleted_at: unknown;
}

/** Only your own text messages, while they still exist. */
export const canEdit = (m: MessageLike, a: Actor): boolean =>
  !m.deleted_at && m.kind === 'TEXT' && Number(m.sender_id) === Number(a.user_id);

/** Your own messages; an Admin (connect.manage) may delete anyone's. */
export const canDelete = (m: MessageLike, a: Actor): boolean =>
  !m.deleted_at && m.kind !== 'SYSTEM' && (Number(m.sender_id) === Number(a.user_id) || canManage(a));

export interface MemberLike {
  user_id: number;
  role: MemberRole | string;
}

/** Group owners and group admins run a group; so does a company chat Admin. */
export const canRunGroup = (me: MemberLike | null, a: Actor): boolean =>
  canManage(a) || (!!me && (me.role === 'OWNER' || me.role === 'ADMIN'));

/**
 * Removing someone from a group: yourself (= leaving) always; others only if
 * you run the group, and the owner can only be removed by a company Admin.
 */
export const canRemoveMember = (me: MemberLike | null, target: MemberLike, a: Actor): boolean => {
  if (me && Number(target.user_id) === Number(me.user_id)) return true;
  if (!canRunGroup(me, a)) return false;
  if (target.role === 'OWNER') return canManage(a);
  return true;
};

/** When the owner leaves, the longest-standing admin (else member) takes over. */
export const nextOwner = <T extends MemberLike & { joined_order: number }>(members: T[], leaving: number): T | null => {
  const rest = members.filter((m) => Number(m.user_id) !== Number(leaving));
  if (!rest.length) return null;
  const rank = (m: T) => (m.role === 'ADMIN' ? 0 : 1);
  return [...rest].sort((x, y) => rank(x) - rank(y) || x.joined_order - y.joined_order)[0];
};

// ── Business records in chat (step 2) ───────────────────────────────────────

/** Records a message can point to. Each shows as a card that opens it. */
export const RECORD_TYPES = ['quotation', 'invoice', 'customer', 'task'] as const;
export type RecordType = (typeof RECORD_TYPES)[number];
/** At most this many records on one message. */
export const MAX_REFS = 5;
/** At most this many cards asked for in one go. */
export const MAX_CARDS = 30;

export const RECORD_NAME: Record<RecordType, string> = {
  quotation: 'Quotation',
  invoice: 'Invoice',
  customer: 'Customer',
  task: 'Task',
};

/** What someone needs to see a record of each kind — the same as its own page. */
export const RECORD_PERMISSION: Record<RecordType, string> = {
  quotation: 'quotations.view',
  invoice: 'invoices.view',
  customer: 'customers.view',
  task: 'tasks.view',
};

export interface RecordRef {
  type: RecordType;
  id: number;
  label: string;
}

const isRecordType = (v: unknown): v is RecordType => RECORD_TYPES.includes(v as RecordType);

/** The kinds of record this person may look up and share. */
export const recordTypesFor = (a: Actor): RecordType[] => RECORD_TYPES.filter((t) => a.permissions.includes(RECORD_PERMISSION[t]));

/**
 * Records asked for: [{type, id}] or "quotation:12" strings (or one comma
 * list). Unknown kinds and bad ids are dropped, repeats removed.
 */
export const parseRefs = (raw: unknown, max = MAX_REFS): { type: RecordType; id: number }[] => {
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(',') : [];
  const out: { type: RecordType; id: number }[] = [];
  for (const v of list) {
    let type: unknown;
    let id: unknown;
    if (typeof v === 'string') [type, id] = v.trim().split(':');
    else if (v && typeof v === 'object') ({ type, id } = v as any);
    const n = posInt(id);
    if (!isRecordType(type) || !n || out.some((r) => r.type === type && r.id === n)) continue;
    out.push({ type, id: n });
    if (out.length >= max) break;
  }
  return out;
};

/** The records saved on a message (in its meta), as they were when sent. */
export const refsOf = (meta: Record<string, any> | null | undefined): RecordRef[] =>
  (Array.isArray(meta?.refs) ? meta!.refs : [])
    .filter((r: any) => isRecordType(r?.type) && posInt(r?.id))
    .map((r: any) => ({ type: r.type, id: Number(r.id), label: String(r.label || `#${r.id}`).slice(0, 120) }))
    .slice(0, MAX_REFS);

export const refKey = (r: { type: string; id: number }) => `${r.type}:${r.id}`;

/** Where each record opens in the app (the same links the AI Assistant gives). */
export const recordLink = (type: RecordType, id: number): string =>
  ({
    quotation: `/app/quotation?open=${id}`,
    invoice: `/app/invoice?open=${id}`,
    customer: `/app/customers?open=${id}`,
    task: `/app/tasks?task=${id}`,
  })[type];

/**
 * Tasks follow the Tasks page: managers see every task, everyone else the
 * tasks they made or were given.
 */
export const canSeeTask = (t: { created_by: unknown; assignee_id: unknown }, a: Actor): boolean =>
  a.permissions.includes(RECORD_PERMISSION.task) &&
  (a.permissions.includes('tasks.manage') || Number(t.created_by) === Number(a.user_id) || Number(t.assignee_id) === Number(a.user_id));

// ── Calls (step 3) ──────────────────────────────────────────────────────────
// A call is a chat message of kind CALL; its state lives in meta.call. The
// browsers set up the media between themselves (through the live relay); the
// server only records start → answer/decline → end, so history and missed
// calls are right even when a page closes mid-call.

export type CallKind = 'voice' | 'video';
export type CallStatus = 'ringing' | 'ongoing' | 'ended' | 'missed' | 'declined' | 'cancelled' | 'failed';
/** How long the phone rings before the caller's page gives up. */
export const RING_SECONDS = 45;
/** A call still "ringing" after this long: the caller's page closed, so it was missed. */
export const RING_STALE_SECONDS = 75;
/** A call still "ongoing" after this long: both pages closed without saying so. */
export const ONGOING_STALE_HOURS = 6;
/** A browser tab's id, so call set-up reaches the one tab that took the call. */
export const isDevice = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]{6,40}$/.test(v);

export interface CallInfo {
  kind: CallKind;
  /** p2p = 1-to-1, browser to browser; sfu = group call through Cloudflare's meeting server. */
  mode: 'p2p' | 'sfu';
  status: CallStatus;
  /** Who started it. */
  by: number;
  started_at: string;
  answered_at?: string | null;
  answered_by?: number | null;
  ended_at?: string | null;
  /** Seconds talked (answered → ended). */
  duration?: number | null;
  reason?: string | null;
  /** Which tab on each side, for routing the set-up. */
  devices?: { caller?: string | null; callee?: string | null };
  /** Group calls: who is in the call right now. */
  members?: CallMember[];
  /** Group calls: everyone who joined at some point, in order. */
  joined?: number[];
  /** Group calls: the most people in the call at once. */
  peak?: number;
}

/** Someone in a group call: their tab and their connection on the meeting server. */
export interface CallMember {
  u: number;
  /** Their tab (DEVICE). */
  d: string;
  /** Their session on the meeting server. */
  s: string;
  /** Lets the others in this call receive this session's sound and video (see sfu.ts). */
  t: string;
  /** When they joined. */
  at: string;
  /** Someone outside the company (a meeting guest), with the name they typed. */
  g?: 1;
  n?: string;
}

const CALL_STATUSES: CallStatus[] = ['ringing', 'ongoing', 'ended', 'missed', 'declined', 'cancelled', 'failed'];

/** The call saved on a message, or null. */
export const callOf = (meta: Record<string, any> | null | undefined): CallInfo | null => {
  const c = meta?.call;
  if (!c || typeof c !== 'object' || !CALL_STATUSES.includes(c.status) || !posInt(c.by)) return null;
  const out: CallInfo = { ...c, kind: c.kind === 'video' ? 'video' : 'voice', mode: c.mode === 'sfu' ? 'sfu' : 'p2p', by: Number(c.by) };
  if (out.mode === 'sfu') {
    const members: CallMember[] = (Array.isArray(c.members) ? c.members : [])
      .filter((m: any) => m && posInt(m.u) && isDevice(m.d) && isSession(m.s) && typeof m.t === 'string')
      .map((m: any) => ({ u: Number(m.u), d: m.d, s: m.s, t: m.t, at: String(m.at || ''), ...(m.g ? { g: 1 as const, n: cleanLine(m.n, 80) || 'Guest' } : {}) }));
    out.members = members;
    out.joined = (Array.isArray(c.joined) ? c.joined : []).filter((u: unknown) => posInt(u)).map(Number);
    out.peak = Math.max(Number(c.peak) || 0, members.length);
  }
  return out;
};

const ms = (iso: unknown) => {
  const t = Date.parse(String(iso || ''));
  return Number.isNaN(t) ? null : t;
};

/** The call as it really stands now: a stale "ringing" is missed, a stale "ongoing" is over. */
export const callNow = (c: CallInfo, now = Date.now()): CallInfo => {
  if (c.status === 'ringing' && now - (ms(c.started_at) ?? now) > RING_STALE_SECONDS * 1000) {
    return { ...c, status: 'missed', reason: c.reason || 'no_answer' };
  }
  if (c.status === 'ongoing' && now - (ms(c.answered_at) ?? ms(c.started_at) ?? now) > ONGOING_STALE_HOURS * 3600 * 1000) {
    return { ...c, status: 'ended', reason: c.reason || 'lost', duration: c.duration ?? null, ...(c.mode === 'sfu' ? { members: [] } : {}) };
  }
  // A group call with nobody left in it is over.
  if (c.mode === 'sfu' && c.status === 'ongoing' && !(c.members || []).length) {
    return { ...c, status: 'ended', reason: c.reason || 'lost', duration: c.duration ?? null };
  }
  return c;
};

export const isLiveCall = (c: CallInfo | null, now = Date.now()) => !!c && ['ringing', 'ongoing'].includes(callNow(c, now).status);

export type CallAction = { do: 'answer'; device: string } | { do: 'decline'; busy?: boolean } | { do: 'end'; reason?: string };

/**
 * The next state of a call, or an error in plain words. Only the two people
 * in a 1-to-1 call may act on it: the caller cancels or hangs up; the other
 * person answers, declines or hangs up. Ending an ended call is a no-op.
 */
export const nextCall = (c0: CallInfo, action: CallAction, actor: number, now = Date.now()): CallInfo | string => {
  if (c0.mode === 'sfu') return 'This is a group call — join or leave it instead';
  const c = callNow(c0, now);
  const at = new Date(now).toISOString();
  const caller = Number(actor) === Number(c.by);
  switch (action.do) {
    case 'answer':
      if (caller) return "You can't answer your own call";
      if (c.status === 'ongoing') return Number(c.answered_by) === Number(actor) ? 'You answered this call on another device' : 'Someone else answered this call';
      if (c.status !== 'ringing') return 'This call has ended';
      return { ...c, status: 'ongoing', answered_at: at, answered_by: Number(actor), devices: { ...(c.devices || {}), callee: action.device } };
    case 'decline':
      if (caller) return 'Hang up instead';
      if (c.status !== 'ringing') return c.status === 'ongoing' ? 'This call was answered' : 'This call has ended';
      return { ...c, status: 'declined', ended_at: at, reason: action.busy ? 'busy' : 'declined' };
    case 'end': {
      if (!['ringing', 'ongoing'].includes(c.status)) return c; // already over
      if (c.status === 'ringing') {
        if (!caller) return 'Decline the call instead';
        const noAnswer = action.reason === 'no_answer';
        return { ...c, status: noAnswer ? 'missed' : 'cancelled', ended_at: at, reason: noAnswer ? 'no_answer' : 'cancelled' };
      }
      if (!caller && Number(c.answered_by) !== Number(actor)) return "You're not in this call";
      const from = ms(c.answered_at) ?? now;
      const failed = action.reason === 'failed';
      return {
        ...c,
        status: failed ? 'failed' : 'ended',
        ended_at: at,
        duration: Math.max(0, Math.round((now - from) / 1000)),
        reason: ['failed', 'lost', 'hangup'].includes(String(action.reason)) ? String(action.reason) : 'hangup',
      };
    }
  }
};

/** 45 s → "0:45", 252 s → "4:12", 3723 s → "1:02:03". */
export const durationText = (sec: number | null | undefined): string => {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${r}` : `${m}:${r}`;
};

/** One line for the chats list and notifications, from where the viewer stands. */
export const callLine = (c: CallInfo, viewer: number): string => {
  const n = callNow(c);
  const icon = n.kind === 'video' ? '📹' : '📞';
  const what = n.kind === 'video' ? 'video call' : 'voice call';
  const mine = Number(viewer) === Number(n.by);
  if (n.mode === 'sfu') {
    const Kind = n.kind === 'video' ? 'Video call' : 'Voice call';
    if (n.status === 'ongoing') return `${icon} ${Kind} · ${(n.members || []).length} in call`;
    return `${icon} ${Kind}${n.duration != null ? ` · ${durationText(n.duration)}` : ''}`;
  }
  switch (n.status) {
    case 'ringing':
      return `${icon} ${mine ? 'Calling…' : `Incoming ${what}`}`;
    case 'ongoing':
      return `${icon} ${n.kind === 'video' ? 'Video' : 'Voice'} call · now`;
    case 'ended':
      return `${icon} ${n.kind === 'video' ? 'Video' : 'Voice'} call${n.duration != null ? ` · ${durationText(n.duration)}` : ''}`;
    case 'failed':
      return `${icon} ${n.kind === 'video' ? 'Video' : 'Voice'} call · couldn't connect`;
    case 'declined':
      return mine ? `${icon} ${n.kind === 'video' ? 'Video' : 'Voice'} call · ${n.reason === 'busy' ? 'busy' : 'declined'}` : `${icon} Declined ${what}`;
    case 'missed':
    case 'cancelled':
      return mine ? `${icon} ${n.kind === 'video' ? 'Video' : 'Voice'} call · no answer` : `${icon} Missed ${what}`;
  }
};

// ── Group calls (step 3, item 15) ───────────────────────────────────────────
// Everyone connects to Cloudflare's meeting server (SFU), not to each other.
// The call is live from the moment someone starts it; others in the group can
// join while anyone is in it, and it ends when the last person leaves.

/** The most people in one group call (each one receives everyone else's video). */
export const GROUP_CALL_MAX = 12;
/** How long other people's tabs ring when a group call starts. */
export const GROUP_RING_SECONDS = 30;
/** A meeting-server session id (32 hex characters; a little leeway). */
export const isSession = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]{16,64}$/.test(v);

/** A new group call with its first person in it. */
export const newGroupCall = (kind: CallKind, me: CallMember, now = Date.now()): CallInfo => ({
  kind,
  mode: 'sfu',
  status: 'ongoing',
  by: me.u,
  started_at: new Date(now).toISOString(),
  members: [me],
  joined: [me.u],
  peak: 1,
});

/**
 * Someone joins. One tab per person: joining from another tab or device
 * takes over from the old one (returned as `replaced`, so it can be cut off).
 */
export const joinCall = (c0: CallInfo, me: CallMember, now = Date.now()): { call: CallInfo; replaced: CallMember | null } | string => {
  if (c0.mode !== 'sfu') return "This isn't a group call";
  const c = callNow(c0, now);
  if (c.status !== 'ongoing') return 'This call has ended';
  const members = c.members || [];
  const replaced = members.find((m) => m.u === me.u) || null;
  const others = members.filter((m) => m.u !== me.u);
  if (others.length >= GROUP_CALL_MAX) return `This call is full — up to ${GROUP_CALL_MAX} people can be in a call`;
  const joined = c.joined || [];
  const next = [...others, me];
  return {
    call: { ...c, members: next, joined: joined.includes(me.u) ? joined : [...joined, me.u], peak: Math.max(c.peak || 0, next.length) },
    replaced,
  };
};

/**
 * People leave (those `gone` picks). The last one out ends the call; its
 * length runs from the start. 'lost' = everyone's page closed without saying
 * so, so we can't know when it really stopped (no length).
 */
export const leaveCall = (c0: CallInfo, gone: (m: CallMember) => boolean, now = Date.now(), how: 'hangup' | 'lost' = 'hangup'): CallInfo => {
  if (c0.mode !== 'sfu' || c0.status !== 'ongoing') return c0;
  const members = c0.members || [];
  const left = members.filter((m) => !gone(m));
  if (left.length === members.length) return c0;
  if (left.length) return { ...c0, members: left };
  const from = ms(c0.started_at) ?? now;
  return {
    ...c0,
    status: 'ended',
    members: [],
    ended_at: new Date(now).toISOString(),
    duration: how === 'lost' ? null : Math.max(0, Math.round((now - from) / 1000)),
    reason: how,
  };
};

/** A short one-line preview for the chats list and notifications. */
export const preview = (
  m: { kind: string; body?: string | null; deleted_at?: unknown; files?: number; refs?: { type: string; label: string }[]; call?: CallInfo | null; viewer?: number },
  max = 90,
): string => {
  if (m.deleted_at) return 'Message deleted';
  if (m.kind === 'CALL' && m.call) return callLine(m.call, Number(m.viewer || 0));
  const text = (m.body || '').replace(/\s+/g, ' ').trim();
  if (text) return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
  if (m.files) return m.files === 1 ? '📎 File' : `📎 ${m.files} files`;
  const refs = m.refs || [];
  if (refs.length === 1) return `🔗 ${RECORD_NAME[refs[0].type as RecordType] || 'Record'} ${refs[0].label}`.slice(0, max);
  if (refs.length > 1) return `🔗 ${refs.length} records`;
  return '';
};

/** Up to two initials for an avatar: "Ravi Kumar" → "RK". */
export const initials = (name: string): string => {
  const parts = (name || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return '?';
  return (parts[0][0] + (parts.length > 1 ? parts[parts.length - 1][0] : '')).toUpperCase();
};

/** A stable colour for a new group, from its title. */
export const colorFor = (seed: string): string => {
  let h = 0;
  for (const ch of seed) h = (h * 31 + ch.codePointAt(0)!) >>> 0;
  return GROUP_COLORS[h % GROUP_COLORS.length];
};

/**
 * Who has read a message: members (other than the sender) whose last read
 * message is at or after it.
 */
export const readBy = (messageId: number, senderId: number | null, members: { user_id: number; last_read_message_id: number }[]): number[] =>
  members
    .filter((m) => Number(m.user_id) !== Number(senderId) && Number(m.last_read_message_id) >= Number(messageId))
    .map((m) => Number(m.user_id));

/** LIKE pattern for a search, with % and _ escaped. Null when too short. */
export const likePattern = (raw: unknown): string | null => {
  const s = cleanLine(raw, 100);
  if (s.length < 2) return null;
  return `%${s.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
};

// ── Settings (who may create groups / schedule meetings) ────────────────────

export type WhoMay = 'everyone' | 'roles';
export type SettingKey = 'groups' | 'meetings';
export const MAX_SETTING_ROLES = 50;

export interface ConnectSettings {
  groups_by: WhoMay;
  group_role_ids: number[];
  meetings_by: WhoMay;
  meeting_role_ids: number[];
}

/** No row yet: everyone may (the owner's rule, 8 Dec 2026). */
export const DEFAULT_SETTINGS: ConnectSettings = { groups_by: 'everyone', group_role_ids: [], meetings_by: 'everyone', meeting_role_ids: [] };

const roleIdsOf = (raw: unknown): number[] => {
  if (Array.isArray(raw)) return idList(raw, MAX_SETTING_ROLES);
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    return idList(JSON.parse(raw), MAX_SETTING_ROLES);
  } catch {
    return [];
  }
};

/** A connect_settings row (or none) → settings. "Only roles" with no role left falls back to everyone. */
export function settingsOf(row: any): ConnectSettings {
  if (!row) return { ...DEFAULT_SETTINGS };
  const groupRoles = roleIdsOf(row.group_role_ids);
  const meetingRoles = roleIdsOf(row.meeting_role_ids);
  return {
    groups_by: row.groups_by === 'roles' && groupRoles.length ? 'roles' : 'everyone',
    group_role_ids: groupRoles,
    meetings_by: row.meetings_by === 'roles' && meetingRoles.length ? 'roles' : 'everyone',
    meeting_role_ids: meetingRoles,
  };
}

/** An Admin's changes → new settings (only the company's own roles), or a plain error. */
export function cleanSettings(body: any, current: ConnectSettings, companyRoleIds: number[]): ConnectSettings | string {
  const out = { ...current };
  const pick = (byKey: 'groups_by' | 'meetings_by', idsKey: 'group_role_ids' | 'meeting_role_ids', what: string): string | null => {
    const by = body?.[byKey];
    if (by === undefined) return null;
    if (by !== 'everyone' && by !== 'roles') return 'Pick who may do this';
    const ids = by === 'roles' ? idList(body?.[idsKey], MAX_SETTING_ROLES + 1).filter((id) => companyRoleIds.includes(id)) : [];
    if (ids.length > MAX_SETTING_ROLES) return `Pick at most ${MAX_SETTING_ROLES} roles`;
    if (by === 'roles' && !ids.length) return `Pick at least one role that may ${what}, or choose Everyone`;
    out[byKey] = by;
    out[idsKey] = ids;
    return null;
  };
  return pick('groups_by', 'group_role_ids', 'create groups') || pick('meetings_by', 'meeting_role_ids', 'schedule meetings') || out;
}

/** May this person create groups / schedule meetings? Admins (connect.manage) always may. */
export function mayDo(what: SettingKey, s: ConnectSettings, a: Actor, myRoleIds: number[]): boolean {
  if (canManage(a)) return true;
  const [by, ids] = what === 'groups' ? [s.groups_by, s.group_role_ids] : [s.meetings_by, s.meeting_role_ids];
  if (by === 'everyone') return true;
  return myRoleIds.some((r) => ids.includes(Number(r)));
}

export const NOT_ALLOWED: Record<SettingKey, string> = {
  groups: 'In your company only some roles can create groups. Ask an Admin.',
  meetings: 'In your company only some roles can schedule meetings. Ask an Admin.',
};
