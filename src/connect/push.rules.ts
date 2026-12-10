// Phone notifications (Web Push): which live events become a notification,
// what it says, and who gets it. Pure, so it's unit-tested in push.rules.spec.ts.

import { preview } from './connect.rules';

export interface PushNote {
  kind: 'message' | 'call' | 'group-call' | 'meeting' | 'test';
  title: string;
  body: string;
  /** One notification per chat / call / meeting: a newer one replaces it. */
  tag: string;
  /** Where tapping it goes. */
  url: string;
  /** Seconds the push service keeps trying (a call is pointless once it stops ringing). */
  ttl: number;
  urgency: 'high' | 'normal';
  /** Calls stay on screen until tapped. */
  sticky?: boolean;
}

export interface PushPlan {
  note: PushNote;
  /** Never to these (the sender, the caller). */
  skip: number[];
  /** Muted chats stay quiet: the chat to check… */
  muteChat?: number;
  /** …except for these people (mentioned by name). */
  breakThrough?: number[];
}

const DAY = 24 * 3600;
const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s);

/** A live event → the notification for people who don't have SameBook open, or null for none. */
export function pushPlanFor(event: any): PushPlan | null {
  if (!event || typeof event !== 'object') return null;

  if (event.t === 'msg.new' && event.message) {
    const m = event.message;
    const convId = Number(event.conversation_id || m.conversation_id);
    if (!convId || m.deleted) return null;
    const group = event.conversation?.kind === 'GROUP';
    const where = clip(String(event.conversation?.title || 'Group'), 60);
    const who = clip(String(m.sender?.name || 'Someone'), 60);
    const sender = Number(m.sender?.id) || 0;
    const url = `/app/chat?c=${convId}`;

    if (m.kind === 'CALL') {
      const c = m.call;
      if (!c) return null;
      const what = c.kind === 'video' ? 'video' : 'voice';
      if (c.mode === 'sfu') {
        if (c.status !== 'ongoing') return null;
        return {
          note: { kind: 'group-call', title: where, body: `${who} started a ${what} call. Tap to join.`, tag: `samebook-call-${m.id}`, url, ttl: 600, urgency: 'high', sticky: true },
          skip: [sender],
          muteChat: convId,
        };
      }
      if (c.status !== 'ringing') return null;
      return {
        note: { kind: 'call', title: `Incoming ${what} call`, body: `${who} is calling you`, tag: `samebook-call-${m.id}`, url, ttl: 45, urgency: 'high', sticky: true },
        skip: [sender],
      };
    }

    if (m.kind !== 'TEXT' && m.kind !== 'CARD') return null;
    const text = preview({ kind: m.kind, body: m.body, files: Array.isArray(m.files) ? m.files.length : 0, refs: m.refs || [] }, 160);
    if (!text) return null;
    const mentions = Array.isArray(m.mentions) ? m.mentions.map(Number).filter((n: number) => n > 0) : [];
    return {
      note: {
        kind: 'message',
        title: group ? where : who,
        body: group ? `${who}: ${text}` : text,
        tag: `samebook-chat-${convId}`,
        url,
        ttl: DAY,
        urgency: group && !mentions.length ? 'normal' : 'high',
      },
      skip: [sender],
      muteChat: convId,
      breakThrough: mentions,
    };
  }

  if (event.t === 'meeting.soon' && event.meeting_id) {
    const mins = Math.max(0, Math.round(Number(event.minutes) || 0));
    return {
      note: {
        kind: 'meeting',
        title: mins > 1 ? `Meeting in ${mins} minutes` : 'Meeting starting now',
        body: clip(String(event.title || 'Meeting'), 120),
        tag: `samebook-meeting-${event.meeting_id}`,
        url: `/app/meetings?m=${Number(event.meeting_id)}`,
        ttl: Math.max(120, mins * 60),
        urgency: 'high',
      },
      skip: [],
    };
  }

  return null;
}

/** The test notification from "Send a test". */
export const TEST_NOTE: PushNote = {
  kind: 'test',
  title: 'Notifications are on',
  body: "You'll get calls, messages and meeting reminders here, even when SameBook is closed.",
  tag: 'samebook-test',
  url: '/app/chat',
  ttl: 300,
  urgency: 'high',
};

/** "Chrome on Android", from what the browser says about itself (shown in the device list). */
export function deviceLabel(raw: unknown, userAgent: unknown): string {
  const given = typeof raw === 'string' ? raw.replace(/[\r\n<>]/g, ' ').replace(/\s+/g, ' ').trim() : '';
  if (given) return given.slice(0, 120);
  const ua = String(userAgent || '');
  const os = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android' : /Windows/.test(ua) ? 'Windows' : /Mac OS X/.test(ua) ? 'Mac' : /Linux/.test(ua) ? 'Linux' : '';
  const browser = /Edg\//.test(ua) ? 'Edge' : /SamsungBrowser/.test(ua) ? 'Samsung Internet' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
  return os ? `${browser} on ${os}` : browser;
}
