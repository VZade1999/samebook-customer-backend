import {
  cleanMeeting,
  icsFor,
  meetingMail,
  nextStart,
  occurrences,
  repeatText,
  rruleFor,
  whenText,
} from './meetings.rules';

const IST = 330;
const H = 3_600_000;
const D = 24 * H;
/** 10:00 IST on a date → UTC ms. */
const ist = (day: string, hh = 10, mm = 0) =>
  Date.parse(
    `${day}T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:00+05:30`,
  );
const days = (ts: number[]) =>
  ts.map((t) => new Date(t + IST * 60_000).toISOString().slice(0, 10));

describe('meeting repeats', () => {
  const base = {
    starts_at: new Date(ist('2026-12-14')).toISOString(),
    duration_min: 30,
    tz_offset: IST,
  }; // a Monday

  it('a one-off meeting shows up only in its own slot', () => {
    const m = { ...base, repeat_rule: 'none' };
    expect(occurrences(m, ist('2026-12-14', 0), ist('2026-12-15', 0))).toEqual([
      ist('2026-12-14'),
    ]);
    expect(occurrences(m, ist('2026-12-15', 0), ist('2026-12-16', 0))).toEqual(
      [],
    );
    // Still on while it's running.
    expect(
      occurrences(m, ist('2026-12-14', 10, 15), ist('2026-12-14', 11)),
    ).toEqual([ist('2026-12-14')]);
  });

  it('daily, weekly and weekdays (Mon–Fri on the organiser’s calendar)', () => {
    const week = [ist('2026-12-14', 0), ist('2026-12-21', 0)] as const;
    expect(
      days(occurrences({ ...base, repeat_rule: 'daily' }, ...week)),
    ).toHaveLength(7);
    expect(
      days(
        occurrences(
          { ...base, repeat_rule: 'weekly' },
          ist('2026-12-14', 0),
          ist('2027-01-04', 0),
        ),
      ),
    ).toEqual(['2026-12-14', '2026-12-21', '2026-12-28']);
    expect(
      days(occurrences({ ...base, repeat_rule: 'weekdays' }, ...week)),
    ).toEqual([
      '2026-12-14',
      '2026-12-15',
      '2026-12-16',
      '2026-12-17',
      '2026-12-18',
    ]);
    // 2:00 am IST on Monday is still Sunday in UTC: it counts as a weekday here.
    const early = {
      ...base,
      starts_at: new Date(ist('2026-12-14', 2)).toISOString(),
      repeat_rule: 'weekdays',
    };
    expect(
      days(occurrences(early, ist('2026-12-13', 0), ist('2026-12-15', 0))),
    ).toEqual(['2026-12-14']);
  });

  it('stops at the "until" day (that day included)', () => {
    const m = { ...base, repeat_rule: 'daily', repeat_until: '2026-12-16' };
    expect(
      days(occurrences(m, ist('2026-12-14', 0), ist('2026-12-30', 0))),
    ).toEqual(['2026-12-14', '2026-12-15', '2026-12-16']);
    expect(nextStart(m, ist('2026-12-16', 11))).toBeNull();
  });

  it('monthly keeps the date and skips months without it', () => {
    const m = {
      ...base,
      starts_at: new Date(ist('2027-01-31')).toISOString(),
      repeat_rule: 'monthly',
    };
    expect(
      days(occurrences(m, ist('2027-01-01', 0), ist('2027-06-01', 0))),
    ).toEqual(['2027-01-31', '2027-03-31', '2027-05-31']);
    expect(nextStart(m, ist('2027-02-01', 0))).toBe(ist('2027-03-31'));
  });

  it('a long-running daily meeting is quick to look up far ahead', () => {
    const m = { ...base, repeat_rule: 'daily' };
    expect(occurrences(m, ist('2028-06-01', 0), ist('2028-06-02', 0))).toEqual([
      ist('2028-06-01'),
    ]);
    expect(nextStart(m, ist('2026-12-14', 10, 1))).toBe(ist('2026-12-15'));
  });
});

describe('the meeting form', () => {
  const now = ist('2026-12-09', 9);
  const ok = {
    title: ' Sales review ',
    starts_at: new Date(ist('2026-12-14')).toISOString(),
    duration_min: 45,
  };

  it('fills sensible defaults', () => {
    const m = cleanMeeting(ok, now) as any;
    expect(m).toMatchObject({
      title: 'Sales review',
      duration_min: 45,
      repeat_rule: 'none',
      remind_min: 10,
      kind: 'video',
      tz_offset: 330,
      guests: false,
      user_ids: [],
      outside: [],
    });
  });

  it('says what is wrong in plain words', () => {
    expect(cleanMeeting({ ...ok, title: '  ' }, now)).toBe(
      'Give the meeting a title',
    );
    expect(cleanMeeting({ ...ok, starts_at: 'soon' }, now)).toBe(
      'Pick a date and time',
    );
    expect(
      cleanMeeting(
        { ...ok, starts_at: new Date(now - 2 * D).toISOString() },
        now,
      ),
    ).toBe('That time has already passed');
    expect(cleanMeeting({ ...ok, duration_min: 600 }, now)).toMatch(
      /5 minutes to 8 hours/,
    );
    expect(
      cleanMeeting(
        { ...ok, repeat_rule: 'weekly', repeat_until: '2026-12-01' },
        now,
      ),
    ).toMatch(/before the first/);
    expect(cleanMeeting({ ...ok, remind_min: 7 }, now)).toMatch(/reminder/);
    expect(cleanMeeting({ ...ok, outside: ['not-an-email'] }, now)).toMatch(
      /isn't an email/,
    );
  });

  it('cleans outside emails and drops repeats', () => {
    const m = cleanMeeting(
      {
        ...ok,
        outside: [
          'Client@Example.com ',
          { email: 'client@example.com' },
          { email: 'b@x.in', name: 'Bina' },
        ],
        guests: true,
      },
      now,
    ) as any;
    expect(m.outside).toEqual([
      { email: 'client@example.com', name: null },
      { email: 'b@x.in', name: 'Bina' },
    ]);
    expect(m.guests).toBe(true);
  });
});

describe('words and calendar invites', () => {
  it('reads times on the organiser’s clock', () => {
    expect(whenText(ist('2026-12-14', 15, 30), 30, IST)).toBe(
      'Mon 14 Dec 2026, 3:30 pm – 4:00 pm (IST)',
    );
    expect(repeatText('weekdays', '2026-12-31')).toBe(
      'Every weekday (Mon–Fri) until 31 Dec 2026',
    );
    expect(repeatText('none', null)).toBe('');
  });

  it('makes a valid invite: repeat rule, escaped text, folded long lines', () => {
    const ics = icsFor({
      uid: 'meeting-12@samebook',
      sequence: 2,
      method: 'REQUEST',
      start: ist('2026-12-14'),
      durationMin: 30,
      rrule: rruleFor('weekdays', '2026-12-31', IST),
      title: 'Review; Q3, Pune',
      description: 'Line one\nLine two ' + 'x'.repeat(120),
      url: 'https://samebook-frontend-dev.vercel.app/meet/abc',
      organizer: { name: 'Ravi Kumar', email: 'ravi@example.com' },
      attendees: [{ name: 'Priya', email: 'priya@example.com' }],
      now: ist('2026-12-09'),
    });
    expect(ics).toContain('METHOD:REQUEST\r\n');
    expect(ics).toContain('DTSTART:20261214T043000Z\r\n');
    expect(ics).toContain('DTEND:20261214T050000Z\r\n');
    expect(ics).toContain(
      'RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;UNTIL=20261231T182959Z',
    );
    expect(ics).toContain('SUMMARY:Review\\; Q3\\, Pune');
    expect(ics).toContain('SEQUENCE:2');
    expect(ics.split('\r\n').every((l) => Buffer.byteLength(l) <= 75)).toBe(
      true,
    );
    expect(ics.endsWith('END:VCALENDAR\r\n')).toBe(true);
    const cancel = icsFor({
      uid: 'meeting-12@samebook',
      sequence: 3,
      method: 'CANCEL',
      start: ist('2026-12-14'),
      durationMin: 30,
      rrule: null,
      title: 'x',
      description: '',
      url: null,
      organizer: { name: 'R', email: 'r@x.in' },
      attendees: [],
    });
    expect(cancel).toContain('STATUS:CANCELLED');
    expect(cancel).not.toContain('VALARM');
  });

  it('the invite comes from the sending mailbox, with the organiser as its host', () => {
    const ics = icsFor({
      uid: 'meeting-22@samebook',
      sequence: 1,
      method: 'REQUEST',
      start: ist('2026-12-14'),
      durationMin: 30,
      rrule: null,
      title: 'Outside meeting',
      description: '',
      url: null,
      organizer: { name: 'Ravi Kumar', email: 'samebook.notify@example.com' },
      host: { name: 'Ravi Kumar', email: 'Ravi@example.com' },
      // Ravi also typed his own address as a guest; Anil was typed twice.
      attendees: [
        { name: null, email: 'ravi@example.com' },
        { name: null, email: 'anil@example.com' },
        { name: 'Anil', email: 'ANIL@example.com' },
      ],
    });
    const flat = ics.replace(/\r\n /g, '');
    expect(flat).toContain(
      'ORGANIZER;CN=Ravi Kumar:mailto:samebook.notify@example.com\r\n',
    );
    expect(flat).toContain(
      'ATTENDEE;CUTYPE=INDIVIDUAL;ROLE=CHAIR;PARTSTAT=ACCEPTED;CN=Ravi Kumar:mailto:Ravi@example.com\r\n',
    );
    expect(flat).toContain('RSVP=TRUE:mailto:anil@example.com\r\n');
    expect(flat.match(/^ATTENDEE/gm)).toHaveLength(2);
    // No separate host line when the organiser sends from their own mailbox.
    const own = icsFor({
      uid: 'u',
      sequence: 0,
      method: 'REQUEST',
      start: 0,
      durationMin: 15,
      rrule: null,
      title: 't',
      description: '',
      url: null,
      organizer: { name: 'R', email: 'r@x.in' },
      host: { name: 'R', email: 'R@x.in' },
      attendees: [],
    });
    expect(own).not.toContain('ROLE=CHAIR');
  });

  it('emails say what happened, with the right links', () => {
    const base = {
      title: 'Sales <review>',
      start: ist('2026-12-14'),
      durationMin: 30,
      tz: IST,
      repeat: 'weekly',
      until: null,
      organizer: 'Ravi Kumar',
      company: 'KD',
      agenda: 'Numbers',
      appLink: 'https://app/x',
      guestLink: 'https://app/meet/t',
    };
    const inv = meetingMail({ ...base, kind: 'invite' });
    expect(inv.subject).toBe(
      'Invitation: Sales <review> — Mon 14 Dec 2026, 10:00 am',
    );
    expect(inv.text).toContain('Every week');
    expect(inv.text).toContain(
      'Join from outside SameBook: https://app/meet/t',
    );
    expect(inv.html).toContain('Sales &lt;review&gt;');
    const can = meetingMail({ ...base, kind: 'cancel' });
    expect(can.subject.startsWith('Cancelled:')).toBe(true);
    expect(can.text).not.toContain('https://app');
    expect(
      meetingMail({ ...base, kind: 'reminder', remindMin: 10 }).text.startsWith(
        'Starting in 10 minutes',
      ),
    ).toBe(true);
  });
});
