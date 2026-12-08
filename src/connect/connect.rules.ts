// Pure Chat & Meetings rules: who may do what, input cleaning, previews.
// No DB or network, so all of it is unit-tested in connect.rules.spec.ts.

export const CONNECT_MODULE = 'connect';
export const CONNECT_PERMS = {
  /** Chat, groups, files, calls, meetings. */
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

export const canUse = (a: Actor) => a.permissions.includes(CONNECT_PERMS.use) || canManage(a);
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

/** A short one-line preview for the chats list and notifications. */
export const preview = (m: { kind: string; body?: string | null; deleted_at?: unknown; files?: number }, max = 90): string => {
  if (m.deleted_at) return 'Message deleted';
  const text = (m.body || '').replace(/\s+/g, ' ').trim();
  if (text) return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
  if (m.files) return m.files === 1 ? '📎 File' : `📎 ${m.files} files`;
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
