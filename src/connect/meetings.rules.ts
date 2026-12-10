// Pure rules for scheduled meetings (step 4): repeats, checking the form,
// calendar invites (.ics) and the words in emails. No database here.
import { cleanLine, idList } from './connect.rules';

export const REPEATS = [
  'none',
  'daily',
  'weekdays',
  'weekly',
  'monthly',
] as const;
export type Repeat = (typeof REPEATS)[number];
export const RESPONSES = ['pending', 'yes', 'maybe', 'no'] as const;
export type Response = (typeof RESPONSES)[number];
/** Minutes before a meeting its reminder goes out (0 = no reminder). */
export const REMIND_CHOICES = [0, 5, 10, 15, 30, 60];
export const MAX_ATTENDEES = 100;
export const MAX_OUTSIDE = 50;
export const MAX_AGENDA = 4000;
export const MAX_NOTES = 20000;
export const MAX_TITLE_LEN = 120;
/** People outside the company have their own id range in calls (never clashes with a user id). */
export const GUEST_ID_BASE = 1_000_000_000;

const DAY = 86_400_000;
const MIN = 60_000;

export interface MeetingTimes {
  starts_at: string | Date;
  duration_min: number;
  repeat_rule: string;
  repeat_until?: string | Date | null;
  /** The organiser's clock, minutes east of UTC (India = 330). */
  tz_offset: number;
}

const ms = (v: string | Date | null | undefined) =>
  v instanceof Date ? v.getTime() : Date.parse(String(v || ''));
/** "2026-12-31" (from a DATE column or a string). */
const dayStr = (v: string | Date | null | undefined): string | null => {
  if (!v) return null;
  if (v instanceof Date)
    return Number.isNaN(v.getTime()) ? null : v.toISOString().slice(0, 10);
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(String(v));
  return m ? m[1] : null;
};
/** The end of that day on the organiser's clock, as UTC ms. */
const endOfDay = (day: string, tz: number) =>
  Date.parse(`${day}T23:59:59.999Z`) - tz * MIN;

/**
 * When the meetings of a series start (UTC ms), for those that overlap
 * [from, to). A one-off meeting is a series of one. "weekdays" and
 * "monthly" follow the organiser's calendar (tz_offset); a monthly meeting
 * on the 31st skips months without one.
 */
export function occurrences(
  m: MeetingTimes,
  from: number,
  to: number,
  limit = 400,
): number[] {
  const start = ms(m.starts_at);
  if (Number.isNaN(start) || to <= from) return [];
  const dur = Math.max(1, Number(m.duration_min) || 30) * MIN;
  const tz = Number(m.tz_offset) || 0;
  const untilDay = dayStr(m.repeat_until);
  const until = untilDay ? endOfDay(untilDay, tz) : Infinity;
  const rule = (REPEATS as readonly string[]).includes(m.repeat_rule)
    ? (m.repeat_rule as Repeat)
    : 'none';
  const out: number[] = [];
  const take = (t: number) => {
    if (t + dur > from && t < to && t <= until) out.push(t);
  };
  if (rule === 'none') {
    take(start);
    return out;
  }
  if (rule === 'monthly') {
    const local = new Date(start + tz * MIN);
    const y = local.getUTCFullYear();
    const mo = local.getUTCMonth();
    const d = local.getUTCDate();
    const fromLocal = new Date(from + tz * MIN);
    let i = Math.max(
      0,
      (fromLocal.getUTCFullYear() - y) * 12 + fromLocal.getUTCMonth() - mo - 1,
    );
    for (; out.length < limit; i++) {
      const cand = new Date(
        Date.UTC(y, mo + i, d, local.getUTCHours(), local.getUTCMinutes()),
      );
      if (cand.getUTCDate() !== d) continue; // no such day this month
      const t = cand.getTime() - tz * MIN;
      if (t >= to || t > until) break;
      take(t);
    }
    return out;
  }
  const step = rule === 'weekly' ? 7 * DAY : DAY;
  for (
    let k = Math.max(0, Math.floor((from - dur - start) / step));
    out.length < limit;
    k++
  ) {
    const t = start + k * step;
    if (t >= to || t > until) break;
    if (rule === 'weekdays') {
      const wd = new Date(t + tz * MIN).getUTCDay();
      if (wd === 0 || wd === 6) continue;
    }
    take(t);
  }
  return out;
}

/** The first start at or after `after` (null when the series is over). */
export const nextStart = (m: MeetingTimes, after: number): number | null =>
  occurrences(m, after, after + 400 * DAY, 3).find((t) => t >= after) ?? null;

export interface MeetingInput {
  title: string;
  agenda: string | null;
  kind: 'voice' | 'video';
  starts_at: Date;
  duration_min: number;
  repeat_rule: Repeat;
  repeat_until: string | null;
  tz_offset: number;
  remind_min: number;
  user_ids: number[];
  outside: { email: string; name: string | null }[];
  guests: boolean;
}

const EMAIL = /^[^\s@<>()[\],;:"]+@[^\s@<>()[\],;:"]+\.[A-Za-z]{2,}$/;
export const cleanEmail = (raw: unknown): string | null => {
  const s = String(raw ?? '')
    .trim()
    .toLowerCase();
  return s.length <= 190 && EMAIL.test(s) ? s : null;
};

/** The meeting form, checked; a plain-words error when something is wrong. */
export function cleanMeeting(
  body: any,
  now = Date.now(),
): MeetingInput | string {
  const title = cleanLine(body?.title, MAX_TITLE_LEN);
  if (!title) return 'Give the meeting a title';
  const agendaRaw =
    typeof body?.agenda === 'string'
      ? body.agenda.replace(/\r\n/g, '\n').trim()
      : '';
  if (agendaRaw.length > MAX_AGENDA)
    return `The agenda can be up to ${MAX_AGENDA} characters`;
  const start = Date.parse(String(body?.starts_at || ''));
  if (Number.isNaN(start)) return 'Pick a date and time';
  if (start < now - DAY) return 'That time has already passed';
  if (start > now + 2 * 365 * DAY)
    return 'Pick a time within the next two years';
  const duration = Math.round(Number(body?.duration_min ?? 30));
  if (!Number.isFinite(duration) || duration < 5 || duration > 8 * 60)
    return 'A meeting can be 5 minutes to 8 hours long';
  const repeat = (REPEATS as readonly string[]).includes(body?.repeat_rule)
    ? (body.repeat_rule as Repeat)
    : 'none';
  const tz = Math.round(Number(body?.tz_offset ?? 330));
  if (!Number.isFinite(tz) || tz < -720 || tz > 840)
    return 'Refresh the page and try again';
  let until: string | null = null;
  if (repeat !== 'none' && body?.repeat_until) {
    until = dayStr(body.repeat_until);
    if (!until || Number.isNaN(Date.parse(until)))
      return 'Pick a valid "until" date';
    if (endOfDay(until, tz) < start)
      return 'The "until" date is before the first meeting';
    if (Date.parse(until) > start + 3 * 365 * DAY)
      return 'Repeat for at most three years';
  }
  const remind = Number(body?.remind_min ?? 10);
  if (!REMIND_CHOICES.includes(remind))
    return 'Pick a reminder time from the list';
  const userIds = idList(body?.user_ids, MAX_ATTENDEES + 1);
  if (userIds.length > MAX_ATTENDEES)
    return `Invite at most ${MAX_ATTENDEES} colleagues`;
  const rawOutside: unknown[] = Array.isArray(body?.outside)
    ? body.outside
    : [];
  const outside: { email: string; name: string | null }[] = [];
  for (const o of rawOutside) {
    const email = cleanEmail(typeof o === 'string' ? o : (o as any)?.email);
    if (!email)
      return `"${String(typeof o === 'string' ? o : (o as any)?.email || '').slice(0, 60)}" isn't an email address`;
    if (!outside.some((x) => x.email === email))
      outside.push({ email, name: cleanLine((o as any)?.name, 120) || null });
  }
  if (outside.length > MAX_OUTSIDE)
    return `Invite at most ${MAX_OUTSIDE} people from outside`;
  return {
    title,
    agenda: agendaRaw || null,
    kind: body?.kind === 'voice' ? 'voice' : 'video',
    starts_at: new Date(start),
    duration_min: duration,
    repeat_rule: repeat,
    repeat_until: repeat === 'none' ? null : until,
    tz_offset: tz,
    remind_min: remind,
    user_ids: userIds,
    outside,
    guests:
      body?.guests === true || body?.guests === 1 || body?.guests === 'true',
  };
}

// ── words ────────────────────────────────────────────────────────────────────

const WD = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MO = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];

/** 10:00 on the organiser's clock → "10:00 am"; 13:30 → "1:30 pm". */
export const clockText = (t: number, tz: number) => {
  const d = new Date(t + tz * MIN);
  const h = d.getUTCHours();
  return `${h % 12 || 12}:${String(d.getUTCMinutes()).padStart(2, '0')} ${h < 12 ? 'am' : 'pm'}`;
};

/** "Tue 10 Dec 2026, 10:00 am – 10:30 am (UTC+5:30)". */
export const whenText = (t: number, durationMin: number, tz: number) => {
  const d = new Date(t + tz * MIN);
  const sign = tz < 0 ? '-' : '+';
  const off = Math.abs(tz);
  const zone =
    tz === 330
      ? 'IST'
      : `UTC${sign}${Math.floor(off / 60)}${off % 60 ? `:${String(off % 60).padStart(2, '0')}` : ''}`;
  return `${WD[d.getUTCDay()]} ${d.getUTCDate()} ${MO[d.getUTCMonth()]} ${d.getUTCFullYear()}, ${clockText(t, tz)} – ${clockText(t + durationMin * MIN, tz)} (${zone})`;
};

/** "Every weekday until 31 Dec 2026". */
export const repeatText = (
  rule: string,
  until: string | Date | null | undefined,
): string => {
  const base: Record<string, string> = {
    daily: 'Every day',
    weekdays: 'Every weekday (Mon–Fri)',
    weekly: 'Every week',
    monthly: 'Every month',
  };
  if (!base[rule]) return '';
  const u = dayStr(until);
  if (!u) return base[rule];
  const d = new Date(`${u}T00:00:00Z`);
  return `${base[rule]} until ${d.getUTCDate()} ${MO[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
};

// ── calendar invites (.ics, RFC 5545) ───────────────────────────────────────

const icsText = (s: string) =>
  s
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r?\n/g, '\\n');
const icsTime = (t: number) =>
  new Date(t)
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '');
/** Lines over 75 bytes are folded (CRLF + space). */
const fold = (line: string) => {
  const out: string[] = [];
  let cur = '';
  let bytes = 0;
  for (const ch of line) {
    const b = Buffer.byteLength(ch);
    if (bytes + b > (out.length ? 74 : 75)) {
      out.push(cur);
      cur = '';
      bytes = 0;
    }
    cur += ch;
    bytes += b;
  }
  out.push(cur);
  return out.join('\r\n ');
};

export const rruleFor = (
  rule: string,
  until: string | Date | null | undefined,
  tz: number,
): string | null => {
  const freq: Record<string, string> = {
    daily: 'FREQ=DAILY',
    weekdays: 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR',
    weekly: 'FREQ=WEEKLY',
    monthly: 'FREQ=MONTHLY',
  };
  if (!freq[rule]) return null;
  const u = dayStr(until);
  return u ? `${freq[rule]};UNTIL=${icsTime(endOfDay(u, tz))}` : freq[rule];
};

export interface IcsInput {
  uid: string;
  sequence: number;
  method: 'REQUEST' | 'CANCEL';
  start: number;
  durationMin: number;
  rrule: string | null;
  title: string;
  description: string;
  url: string | null;
  /**
   * Must be the mailbox the email is sent from. Mail apps (Gmail especially)
   * hide or spam an invite whose organiser is someone other than the sender.
   */
  organizer: { name: string; email: string };
  /** The colleague who set the meeting up, shown as its host (already going). */
  host?: { name: string; email: string } | null;
  attendees: { name: string | null; email: string }[];
  now?: number;
}

const cn = (name: string) => icsText(name).replace(/"/g, '');

/** A calendar invite Google, Outlook and Apple add to the calendar. */
export function icsFor(o: IcsInput): string {
  const key = (e: string) => e.trim().toLowerCase();
  const host =
    o.host && key(o.host.email) !== key(o.organizer.email) ? o.host : null;
  const skip = new Set([
    key(o.organizer.email),
    ...(host ? [key(host.email)] : []),
  ]);
  const seen = new Set<string>();
  const guests = o.attendees.filter((a) => {
    const k = key(a.email);
    if (skip.has(k) || seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  const lines = [
    'BEGIN:VCALENDAR',
    'PRODID:-//SameBook//Meetings//EN',
    'VERSION:2.0',
    'CALSCALE:GREGORIAN',
    `METHOD:${o.method}`,
    'BEGIN:VEVENT',
    `UID:${o.uid}`,
    `SEQUENCE:${Math.max(0, Math.floor(o.sequence))}`,
    `DTSTAMP:${icsTime(o.now ?? Date.now())}`,
    `DTSTART:${icsTime(o.start)}`,
    `DTEND:${icsTime(o.start + o.durationMin * MIN)}`,
    ...(o.rrule ? [`RRULE:${o.rrule}`] : []),
    `SUMMARY:${icsText(o.title)}`,
    `DESCRIPTION:${icsText(o.description)}`,
    ...(o.url ? [`LOCATION:${icsText(o.url)}`, `URL:${o.url}`] : []),
    `ORGANIZER;CN=${cn(o.organizer.name)}:mailto:${o.organizer.email}`,
    ...(host
      ? [
          `ATTENDEE;CUTYPE=INDIVIDUAL;ROLE=CHAIR;PARTSTAT=ACCEPTED;CN=${cn(host.name)}:mailto:${host.email}`,
        ]
      : []),
    ...guests.map(
      (a) =>
        `ATTENDEE;CUTYPE=INDIVIDUAL;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE${a.name ? `;CN=${cn(a.name)}` : ''}:mailto:${a.email}`,
    ),
    `STATUS:${o.method === 'CANCEL' ? 'CANCELLED' : 'CONFIRMED'}`,
    'TRANSP:OPAQUE',
    ...(o.method === 'REQUEST'
      ? [
          'BEGIN:VALARM',
          'ACTION:DISPLAY',
          `DESCRIPTION:${icsText(o.title)}`,
          'TRIGGER:-PT10M',
          'END:VALARM',
        ]
      : []),
    'END:VEVENT',
    'END:VCALENDAR',
  ];
  return lines.map(fold).join('\r\n') + '\r\n';
}

// ── emails ──────────────────────────────────────────────────────────────────

export type MailKind = 'invite' | 'update' | 'cancel' | 'reminder';

export interface MailInput {
  kind: MailKind;
  title: string;
  start: number;
  durationMin: number;
  tz: number;
  repeat: string;
  until: string | Date | null;
  organizer: string;
  company: string;
  agenda: string | null;
  /** Colleagues open the meeting in SameBook. */
  appLink: string | null;
  /** People outside join with the guest link (when it's on). */
  guestLink: string | null;
  remindMin?: number;
}

const esc = (s: string) =>
  s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

/** Subject, plain text and simple HTML for a meeting email. */
export function meetingMail(o: MailInput): {
  subject: string;
  text: string;
  html: string;
} {
  const when = whenText(o.start, o.durationMin, o.tz);
  const rep = repeatText(o.repeat, o.until);
  const lead: Record<MailKind, string> = {
    invite: `${o.organizer} invited you to a meeting`,
    update: `${o.organizer} changed this meeting`,
    cancel: `${o.organizer} cancelled this meeting`,
    reminder: `Starting ${o.remindMin ? `in ${o.remindMin} minutes` : 'now'}`,
  };
  const prefix: Record<MailKind, string> = {
    invite: 'Invitation',
    update: 'Updated',
    cancel: 'Cancelled',
    reminder: 'Reminder',
  };
  const subject = `${prefix[o.kind]}: ${o.title} — ${when.split(' – ')[0]}`;
  const links =
    o.kind === 'cancel'
      ? []
      : [
          o.appLink && `Open in SameBook: ${o.appLink}`,
          o.guestLink && `Join from outside SameBook: ${o.guestLink}`,
        ].filter(Boolean);
  const text = [
    lead[o.kind],
    '',
    o.title,
    when,
    rep,
    `Organiser: ${o.organizer} (${o.company})`,
    ...(o.agenda && o.kind !== 'cancel' ? ['', 'Agenda:', o.agenda] : []),
    ...(links.length ? ['', ...links] : []),
    '',
    '— Sent by SameBook',
  ]
    .filter((l) => l !== null && l !== undefined)
    .join('\n')
    .replace(/\n{3,}/g, '\n\n');
  const button = (href: string, label: string, color: string) =>
    `<a href="${esc(href)}" style="display:inline-block;padding:10px 18px;margin:4px 8px 4px 0;border-radius:8px;background:${color};color:#fff;text-decoration:none;font-weight:600">${esc(label)}</a>`;
  const html = `<div style="font-family:Inter,Segoe UI,Arial,sans-serif;max-width:560px;color:#0f172a">
<p style="color:#64748b;margin:0 0 6px">${esc(lead[o.kind])}</p>
<h2 style="margin:0 0 8px;${o.kind === 'cancel' ? 'text-decoration:line-through;color:#94a3b8' : ''}">${esc(o.title)}</h2>
<p style="margin:0 0 4px"><b>${esc(when)}</b></p>
${rep ? `<p style="margin:0 0 4px">${esc(rep)}</p>` : ''}
<p style="margin:0 0 12px;color:#475569">Organiser: ${esc(o.organizer)} (${esc(o.company)})</p>
${o.agenda && o.kind !== 'cancel' ? `<div style="white-space:pre-wrap;padding:12px;border-radius:8px;background:#f1f5f9;margin:0 0 12px">${esc(o.agenda)}</div>` : ''}
${o.kind !== 'cancel' ? `<p>${o.appLink ? button(o.appLink, 'Open in SameBook', '#0d9488') : ''}${o.guestLink ? button(o.guestLink, 'Join as a guest', '#2563eb') : ''}</p>` : ''}
<p style="color:#94a3b8;font-size:12px;margin-top:20px">Sent by SameBook</p>
</div>`;
  return { subject, text, html };
}
