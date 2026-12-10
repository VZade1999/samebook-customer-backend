import { randomBytes } from 'crypto';
import { ConnectError } from '../../connect/connect-db';
import { CONNECT_MODULE, MAX_BODY, NOT_ALLOWED } from '../../connect/connect.rules';
import { REPEATS, cleanMeeting, whenText } from '../../connect/meetings.rules';
import { isIsoDate } from '../../dashboard/dashboard.rules';
import { intIn, recordLink, textOf } from '../ai-agent.rules';
import { type AiTool, type ToolContext, ToolRefusal } from './types';

// Chat & Meetings (the add-on "connect"): unread chats, reading and sending
// messages, my meetings, scheduling one. Only the person's own chats (never
// an Admin's read-everything view); sending and scheduling wait for Confirm.

const MIN = 60_000;
const DAY = 24 * 60 * MIN;

/** The person, as the Chat & Meetings services take it. */
const who = (ctx: ToolContext) => ({ company_id: ctx.user.company_id, user_id: ctx.user.user_id, permissions: ctx.user.permissions });

/** A Chat & Meetings refusal ("Ravi's account is switched off…") goes back as is. */
async function guard<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof ConnectError) throw new ToolRefusal(e.message);
    throw e;
  }
}

const norm = (s: unknown) => String(s ?? '').toLowerCase().replace(/\s+/g, ' ').trim();

/** Exact name first, then a first name or part of a name; several → ask which. */
function pick<T extends { name: string }>(list: T[], wanted: string, what: string): T {
  const w = norm(wanted);
  if (!w) throw new ToolRefusal(`Which ${what}?`);
  const exact = list.filter((x) => norm(x.name) === w);
  const hits = exact.length ? exact : list.filter((x) => norm(x.name).split(' ')[0] === w || norm(x.name).includes(w));
  if (hits.length === 1) return hits[0];
  if (!hits.length) throw new ToolRefusal(`No ${what} called "${wanted}"`);
  throw new ToolRefusal(`Several match "${wanted}": ${hits.slice(0, 6).map((x) => x.name).join(', ')} — which one?`);
}

/** Midnight of a local day (YYYY-MM-DD) as UTC ms. */
const dayStart = (day: string, tz: number) => Date.parse(`${day}T00:00:00Z`) - tz * MIN;
const localDay = (t: number, tz: number) => new Date(t + tz * MIN).toISOString().slice(0, 10);

/** My chats with a person or a group, by name (only chats I'm in). */
async function chatByName(ctx: ToolContext, name: string) {
  const a = who(ctx);
  const [chats, people] = await Promise.all([guard(() => ctx.s.chat.conversations(a)), guard(() => ctx.s.chat.people(a))]);
  const options = [
    ...people.filter((p) => !p.is_me).map((p) => ({ name: p.name, user_id: p.id, chat: chats.find((c) => c.kind === 'DIRECT' && c.other?.id === p.id) || null })),
    ...chats.filter((c) => c.kind === 'GROUP').map((c) => ({ name: String(c.title), user_id: null as number | null, chat: c })),
  ];
  return pick(options, name, 'colleague or group');
}

const meetingWords: Record<string, string> = { yes: 'going', maybe: 'maybe', no: 'not going', pending: 'not answered' };

export const connectTools: AiTool[] = [
  {
    name: 'list_unread_chats',
    group: 'Chat & Meetings',
    label: 'Check unread messages',
    description: 'Which of my chats have unread messages, with the latest message in each.',
    parameters: { type: 'object', properties: {} },
    permissions: [],
    kind: 'read',
    module: CONNECT_MODULE,
    async run(_args, ctx) {
      const chats = await guard(() => ctx.s.chat.conversations(who(ctx)));
      const unread = chats.filter((c) => c.unread > 0 && !c.muted);
      return {
        ok: true,
        data: {
          total: unread.reduce((n, c) => n + c.unread, 0),
          chats: unread.slice(0, 12).map((c) => ({
            chat: c.title,
            group: c.kind === 'GROUP',
            unread: c.unread,
            latest: c.last_message ? `${c.last_message.sender_name || ''}: ${c.last_message.preview}`.replace(/^: /, '') : null,
            at: c.last_message?.created_at || null,
          })),
          muted_with_unread: chats.filter((c) => c.unread > 0 && c.muted).length,
          link: '/app/chat',
        },
      };
    },
  },
  {
    name: 'find_chat_messages',
    group: 'Chat & Meetings',
    label: 'Read a chat',
    description: "Read the latest messages of my chat with a colleague or a group (e.g. 'what did Ravi say?'). Only the person's own chats.",
    parameters: { type: 'object', properties: { with: { type: 'string', description: 'Colleague or group name' }, count: { type: 'number' } }, required: ['with'] },
    permissions: [],
    kind: 'read',
    module: CONNECT_MODULE,
    async run(args, ctx) {
      const hit = await chatByName(ctx, String(args.with || ''));
      if (!hit.chat) return { ok: true, message: `You haven't chatted with ${hit.name} yet.`, data: { messages: [] } };
      const page = await guard(() => ctx.s.chat.messages(who(ctx), hit.chat!.id, { limit: intIn(args.count, 1, 20, 10) }));
      return {
        ok: true,
        record: { type: 'chat', id: hit.chat.id, label: hit.name },
        data: {
          chat: hit.name,
          messages: page.messages
            .filter((m: any) => !m.deleted && m.kind !== 'SYSTEM')
            .map((m: any) => ({
              from: m.sender?.id === ctx.user.user_id ? 'You' : m.sender?.name || 'Someone',
              text: m.kind === 'CALL' ? '(a call)' : m.body || (m.files?.length ? `(${m.files.length} file${m.files.length === 1 ? '' : 's'})` : m.refs?.length ? '(a shared record)' : ''),
              at: m.created_at ? whenText(Date.parse(m.created_at), 0, ctx.tz).split(' – ')[0] : null,
            })),
        },
      };
    },
  },
  {
    name: 'send_message',
    group: 'Chat & Meetings',
    label: 'Send a chat message',
    description: "Send a chat message as the person to a colleague or a group (e.g. 'message Ravi I'm running late'). Needs the person to press Confirm.",
    parameters: { type: 'object', properties: { to: { type: 'string', description: 'Colleague or group name' }, text: { type: 'string' } }, required: ['to', 'text'] },
    permissions: [],
    kind: 'confirm',
    module: CONNECT_MODULE,
    async prepare(args, ctx) {
      const text = String(args.text ?? '').trim();
      if (!text) throw new ToolRefusal('What should the message say?');
      if (text.length > MAX_BODY) throw new ToolRefusal(`A message can be at most ${MAX_BODY} characters`);
      const hit = await chatByName(ctx, String(args.to || ''));
      return {
        summary: `Message ${hit.name}`,
        details: [`“${text.length > 300 ? `${text.slice(0, 299)}…` : text}”`],
        args: { conversation_id: hit.chat?.id || null, user_id: hit.user_id, name: hit.name, text },
        ...(hit.chat ? { record: { type: 'chat' as const, id: hit.chat.id, label: hit.name } } : {}),
      };
    },
    async run(args, ctx) {
      const a = who(ctx);
      let convId = Number(args.conversation_id) || 0;
      if (!convId) {
        if (!args.user_id) throw new ToolRefusal('Who should get the message?');
        convId = (await guard(() => ctx.s.chat.openDirect(a, { user_id: args.user_id }))).id;
      }
      await guard(() => ctx.s.chat.send(a, convId, { body: String(args.text), client_id: `ai${randomBytes(6).toString('hex')}` }));
      return { ok: true, message: `Sent to ${args.name}`, record: { type: 'chat', id: convId, label: String(args.name) }, data: { link: recordLink('chat', convId) } };
    },
  },
  {
    name: 'list_my_meetings',
    group: 'Chat & Meetings',
    label: 'See my meetings',
    description: "The person's meetings: today (default), tomorrow, this week, next week, or from/to dates (YYYY-MM-DD).",
    parameters: {
      type: 'object',
      properties: { when: { type: 'string', enum: ['today', 'tomorrow', 'this_week', 'next_week'] }, from: { type: 'string' }, to: { type: 'string' } },
    },
    permissions: [],
    kind: 'read',
    module: CONNECT_MODULE,
    async run(args, ctx) {
      const today = dayStart(ctx.today, ctx.tz);
      const weekday = (new Date(`${ctx.today}T00:00:00Z`).getUTCDay() + 6) % 7; // Monday = 0
      let from = today;
      let to = today + DAY;
      if (isIsoDate(args.from)) {
        from = dayStart(args.from, ctx.tz);
        to = (isIsoDate(args.to) ? dayStart(args.to, ctx.tz) : from) + DAY;
      } else if (args.when === 'tomorrow') [from, to] = [today + DAY, today + 2 * DAY];
      else if (args.when === 'this_week') [from, to] = [today - weekday * DAY, today + (7 - weekday) * DAY];
      else if (args.when === 'next_week') [from, to] = [today + (7 - weekday) * DAY, today + (14 - weekday) * DAY];
      if (to <= from) throw new ToolRefusal('The end date is before the start');
      if (to - from > 31 * DAY) throw new ToolRefusal('Ask about at most a month at a time');
      const r = await guard(() => ctx.s.meetings.list(who(ctx), { from: new Date(from).toISOString(), to: new Date(to).toISOString() }));
      return {
        ok: true,
        data: {
          from: localDay(from, ctx.tz),
          to: localDay(to - 1, ctx.tz),
          meetings: r.items.slice(0, 30).map((m: any) => ({
            title: m.title,
            when: whenText(Date.parse(m.start), Math.round((Date.parse(m.end) - Date.parse(m.start)) / MIN), ctx.tz),
            kind: m.kind,
            organiser: m.organizer?.id === ctx.user.user_id ? 'You' : m.organizer?.name,
            people: m.people,
            my_answer: meetingWords[m.my_response] || m.my_response,
            in_call_now: m.live || 0,
            link: recordLink('meeting', m.meeting_id),
          })),
        },
      };
    },
  },
  {
    name: 'schedule_meeting',
    group: 'Chat & Meetings',
    label: 'Schedule a meeting',
    description:
      'Schedule a meeting: title, date (YYYY-MM-DD), time (HH:MM, 24-hour, the person\'s clock), length in minutes (default 30), colleagues by name, outside email addresses (they get a guest link), video or voice, optional agenda and repeat. Everyone gets an invite. Needs the person to press Confirm.',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        date: { type: 'string' },
        time: { type: 'string' },
        duration_min: { type: 'number' },
        with: { type: 'array', items: { type: 'string' } },
        outside_emails: { type: 'array', items: { type: 'string' } },
        kind: { type: 'string', enum: ['video', 'voice'] },
        agenda: { type: 'string' },
        repeat: { type: 'string', enum: [...REPEATS] },
      },
      required: ['title', 'date', 'time'],
    },
    permissions: [],
    kind: 'confirm',
    module: CONNECT_MODULE,
    async prepare(args, ctx) {
      const a = who(ctx);
      if (!(await ctx.s.connectSettings.allowed(a, 'meetings'))) throw new ToolRefusal(NOT_ALLOWED.meetings);
      if (!isIsoDate(args.date)) throw new ToolRefusal('On which date? (YYYY-MM-DD)');
      const tm = /^(\d{1,2}):(\d{2})$/.exec(String(args.time || '').trim());
      if (!tm || Number(tm[1]) > 23 || Number(tm[2]) > 59) throw new ToolRefusal('At what time? (HH:MM, 24-hour)');
      const start = dayStart(args.date, ctx.tz) + (Number(tm[1]) * 60 + Number(tm[2])) * MIN;
      const people = await guard(() => ctx.s.chat.people(a));
      const colleagues = (Array.isArray(args.with) ? args.with.slice(0, 50) : []).map((n: unknown) =>
        pick(
          people.filter((p) => !p.is_me),
          String(n),
          'colleague',
        ),
      );
      const ids = [...new Set(colleagues.map((p) => p.id))];
      const emails = [...new Set((Array.isArray(args.outside_emails) ? args.outside_emails.slice(0, 30) : []).map((e: unknown) => String(e).trim().toLowerCase()).filter(Boolean))];
      const body = {
        title: textOf(args.title, 120),
        agenda: args.agenda ? String(args.agenda).trim().slice(0, 4000) : '',
        kind: args.kind === 'voice' ? 'voice' : 'video',
        starts_at: new Date(start).toISOString(),
        duration_min: intIn(args.duration_min, 5, 600, 30),
        repeat_rule: REPEATS.includes(args.repeat) ? args.repeat : 'none',
        repeat_until: null,
        tz_offset: ctx.tz,
        remind_min: 10,
        user_ids: ids,
        outside: emails.map((email) => ({ email })),
        guests: emails.length > 0,
      };
      const checked = cleanMeeting(body);
      if (typeof checked === 'string') throw new ToolRefusal(checked);
      const names = [...new Set(colleagues.map((p) => p.name))];
      return {
        summary: `Schedule “${body.title}”`,
        details: [
          whenText(start, body.duration_min, ctx.tz),
          `${body.kind === 'voice' ? 'Voice' : 'Video'} meeting${body.repeat_rule !== 'none' ? `, repeats ${body.repeat_rule}` : ''}`,
          names.length ? `With ${names.join(', ')}` : 'Only you so far',
          ...(emails.length ? [`Outside guests: ${emails.join(', ')} (they get a join link)`] : []),
        ],
        args: body,
      };
    },
    async run(args, ctx) {
      const m: any = await guard(() => ctx.s.meetings.create(who(ctx), args, null));
      return {
        ok: true,
        message: `Scheduled “${m.title}”${m.email === 'sent' ? ' and sent the invites' : ''}`,
        record: { type: 'meeting', id: Number(m.id), label: String(m.title) },
        data: { link: recordLink('meeting', Number(m.id)), guest_link: m.guest_link || null },
      };
    },
  },
];
