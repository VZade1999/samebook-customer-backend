import {
  Actor,
  CallInfo,
  CallMember,
  GROUP_CALL_MAX,
  joinCall,
  leaveCall,
  newGroupCall,
  callLine,
  callNow,
  callOf,
  durationText,
  isDevice,
  isLiveCall,
  nextCall,
  canDelete,
  canEdit,
  canSeeTask,
  canUse,
  canRemoveMember,
  canRunGroup,
  cleanBody,
  cleanLine,
  colorFor,
  directKey,
  GROUP_COLORS,
  idList,
  initials,
  isEmoji,
  keepMentions,
  likePattern,
  nextOwner,
  parseRefs,
  preview,
  readBy,
  recordLink,
  recordTypesFor,
  refKey,
  refsOf,
  DEFAULT_SETTINGS,
  cleanSettings,
  mayDo,
  settingsOf,
} from './connect.rules';

const staff = (user_id: number): Actor => ({
  company_id: 1,
  user_id,
  permissions: ['connect.use'],
});
const admin = (user_id: number): Actor => ({
  company_id: 1,
  user_id,
  permissions: ['connect.use', 'connect.manage'],
});

describe('connect rules', () => {
  it('everyone signed in to the company may chat, whatever their role', () => {
    expect(canUse({ company_id: 1, user_id: 9, permissions: [] })).toBe(true);
    expect(canUse({ company_id: 0, user_id: 9, permissions: [] })).toBe(false);
  });

  it('one 1-to-1 chat per pair, whoever starts it', () => {
    expect(directKey(12, 3)).toBe('3:12');
    expect(directKey(3, 12)).toBe('3:12');
  });

  it('cleans message text: keeps lines and emoji, drops control characters', () => {
    expect(cleanBody('  Hi\r\nthere 👋 \u0007 ')).toBe('Hi\nthere 👋');
    expect(cleanBody('a\n\n\n\n\n\nb')).toBe('a\n\n\nb');
    expect(cleanBody(42)).toBe('');
    expect(cleanLine('  Sales\n team  ', 80)).toBe('Sales team');
    expect(cleanLine('x'.repeat(100), 80)).toHaveLength(80);
  });

  it('id lists: whole positive ids, no repeats', () => {
    expect(idList([3, '4', 3, -1, 0, 2.5, 'x'])).toEqual([3, 4]);
    expect(idList('5,6,5')).toEqual([5, 6]);
    expect(idList(null)).toEqual([]);
  });

  it('reactions must be emoji', () => {
    for (const ok of ['👍', '❤️', '😂', '🙏🏽', '🇮🇳', '👨‍👩‍👧'])
      expect(isEmoji(ok)).toBe(true);
    for (const bad of [
      'ok',
      'lol 😂',
      ' 👍',
      '1',
      '<b>',
      '',
      null,
      'x'.repeat(20),
    ])
      expect(isEmoji(bad)).toBe(false);
  });

  it('mentions only people in the chat, never yourself', () => {
    expect(keepMentions([2, 3, 9, 2], [1, 2, 3], 3)).toEqual([2]);
  });

  it('edit only your own live text; delete your own, or anyone as Admin', () => {
    const mine = { sender_id: 5, kind: 'TEXT', deleted_at: null };
    expect(canEdit(mine, staff(5))).toBe(true);
    expect(canEdit(mine, staff(6))).toBe(false);
    expect(canEdit(mine, admin(6))).toBe(false); // Admins delete, they never edit other people's words
    expect(canEdit({ ...mine, deleted_at: '2026-12-08' }, staff(5))).toBe(
      false,
    );
    expect(canDelete(mine, staff(5))).toBe(true);
    expect(canDelete(mine, staff(6))).toBe(false);
    expect(canDelete(mine, admin(6))).toBe(true);
    expect(
      canDelete(
        { sender_id: null, kind: 'SYSTEM', deleted_at: null },
        admin(6),
      ),
    ).toBe(false);
  });

  it('who runs a group and who may remove whom', () => {
    const owner = { user_id: 1, role: 'OWNER' };
    const gadmin = { user_id: 2, role: 'ADMIN' };
    const member = { user_id: 3, role: 'MEMBER' };
    expect(canRunGroup(member, staff(3))).toBe(false);
    expect(canRunGroup(gadmin, staff(2))).toBe(true);
    expect(canRunGroup(null, admin(9))).toBe(true);
    expect(canRemoveMember(member, member, staff(3))).toBe(true); // leaving
    expect(canRemoveMember(member, gadmin, staff(3))).toBe(false);
    expect(canRemoveMember(gadmin, member, staff(2))).toBe(true);
    expect(canRemoveMember(gadmin, owner, staff(2))).toBe(false);
    expect(canRemoveMember(null, owner, admin(9))).toBe(true);
  });

  it('when the owner leaves, the oldest admin takes over, else the oldest member', () => {
    const ms = [
      { user_id: 1, role: 'OWNER', joined_order: 1 },
      { user_id: 2, role: 'MEMBER', joined_order: 2 },
      { user_id: 3, role: 'ADMIN', joined_order: 3 },
      { user_id: 4, role: 'ADMIN', joined_order: 4 },
    ];
    expect(nextOwner(ms, 1)?.user_id).toBe(3);
    expect(
      nextOwner(
        ms.filter((m) => m.role !== 'ADMIN'),
        1,
      )?.user_id,
    ).toBe(2);
    expect(nextOwner([ms[0]], 1)).toBeNull();
  });

  it('previews', () => {
    expect(preview({ kind: 'TEXT', body: 'Hello\n  world' })).toBe(
      'Hello world',
    );
    expect(preview({ kind: 'TEXT', body: 'x'.repeat(200) }, 10)).toBe(
      'xxxxxxxxx…',
    );
    expect(preview({ kind: 'TEXT', body: '', files: 1 })).toBe('📎 File');
    expect(preview({ kind: 'TEXT', body: '', files: 3 })).toBe('📎 3 files');
    expect(
      preview({ kind: 'TEXT', body: 'secret', deleted_at: '2026-12-08' }),
    ).toBe('Message deleted');
  });

  it('initials and group colours', () => {
    expect(initials('Ravi Kumar Sharma')).toBe('RS');
    expect(initials('priya')).toBe('P');
    expect(initials('')).toBe('?');
    expect(GROUP_COLORS).toContain(colorFor('Sales team'));
    expect(colorFor('Sales team')).toBe(colorFor('Sales team'));
  });

  it('read by: other members who read up to the message', () => {
    const members = [
      { user_id: 1, last_read_message_id: 50 },
      { user_id: 2, last_read_message_id: 49 },
      { user_id: 3, last_read_message_id: 60 },
    ];
    expect(readBy(50, 1, members)).toEqual([3]);
    expect(readBy(40, 9, members)).toEqual([1, 2, 3]);
  });

  it('records on a message: known kinds, whole ids, no repeats, at most 5', () => {
    expect(
      parseRefs([
        { type: 'quotation', id: 12 },
        'task:5',
        'quotation:12',
        { type: 'order', id: 1 },
        'invoice:-3',
        'customer:x',
      ]),
    ).toEqual([
      { type: 'quotation', id: 12 },
      { type: 'task', id: 5 },
    ]);
    expect(parseRefs('invoice:1,invoice:2')).toEqual([
      { type: 'invoice', id: 1 },
      { type: 'invoice', id: 2 },
    ]);
    expect(
      parseRefs(Array.from({ length: 9 }, (_, i) => `task:${i + 1}`)),
    ).toHaveLength(5);
    expect(parseRefs(null)).toEqual([]);
  });

  it('saved records are read back safely', () => {
    expect(
      refsOf({
        refs: [
          { type: 'quotation', id: '7', label: 'QT/7' },
          { type: 'hack', id: 1 },
          { type: 'task', id: 0 },
        ],
      }),
    ).toEqual([{ type: 'quotation', id: 7, label: 'QT/7' }]);
    expect(refsOf({ refs: [{ type: 'task', id: 3 }] })).toEqual([
      { type: 'task', id: 3, label: '#3' },
    ]);
    expect(refsOf(null)).toEqual([]);
    expect(refKey({ type: 'task', id: 3 })).toBe('task:3');
    expect(recordLink('quotation', 7)).toBe('/app/quotation?open=7');
    expect(recordLink('task', 3)).toBe('/app/tasks?task=3');
  });

  it('records follow each page’s own permission', () => {
    const sales: Actor = {
      company_id: 1,
      user_id: 4,
      permissions: ['quotations.view', 'customers.view'],
    };
    expect(recordTypesFor(sales)).toEqual(['quotation', 'customer']);
    expect(
      recordTypesFor({ company_id: 1, user_id: 4, permissions: [] }),
    ).toEqual([]);
  });

  it('tasks: managers see all, others only tasks they made or were given', () => {
    const t = { created_by: 1, assignee_id: 2 };
    const staffT = (id: number): Actor => ({
      company_id: 1,
      user_id: id,
      permissions: ['tasks.view'],
    });
    expect(canSeeTask(t, staffT(1))).toBe(true);
    expect(canSeeTask(t, staffT(2))).toBe(true);
    expect(canSeeTask(t, staffT(3))).toBe(false);
    expect(
      canSeeTask(t, {
        company_id: 1,
        user_id: 3,
        permissions: ['tasks.view', 'tasks.manage'],
      }),
    ).toBe(true);
    expect(canSeeTask(t, { company_id: 1, user_id: 1, permissions: [] })).toBe(
      false,
    ); // Tasks switched off
  });

  it('previews of records-only messages', () => {
    expect(
      preview({
        kind: 'TEXT',
        body: '',
        refs: [{ type: 'quotation', label: 'QT/0381' }],
      }),
    ).toBe('🔗 Quotation QT/0381');
    expect(
      preview({
        kind: 'TEXT',
        body: '',
        refs: [
          { type: 'task', label: 'TK-1' },
          { type: 'invoice', label: 'INV-2' },
        ],
      }),
    ).toBe('🔗 2 records');
    expect(
      preview({
        kind: 'TEXT',
        body: 'See #QT/0381',
        refs: [{ type: 'quotation', label: 'QT/0381' }],
      }),
    ).toBe('See #QT/0381');
  });

  describe('calls', () => {
    const T0 = Date.parse('2026-12-08T10:00:00Z');
    const ringing: CallInfo = {
      kind: 'voice',
      mode: 'p2p',
      status: 'ringing',
      by: 1,
      started_at: new Date(T0).toISOString(),
      devices: { caller: 'tabA12345' },
    };
    const at = (sec: number) => T0 + sec * 1000;

    it('the other person answers; it routes to the tab that answered', () => {
      const c = nextCall(
        ringing,
        { do: 'answer', device: 'tabB12345' },
        2,
        at(5),
      ) as CallInfo;
      expect(c.status).toBe('ongoing');
      expect(c.answered_by).toBe(2);
      expect(c.devices).toEqual({ caller: 'tabA12345', callee: 'tabB12345' });
      expect(
        nextCall(ringing, { do: 'answer', device: 'tabB12345' }, 1, at(5)),
      ).toBe("You can't answer your own call");
      expect(nextCall(c, { do: 'answer', device: 'tabC12345' }, 2, at(6))).toBe(
        'You answered this call on another device',
      );
    });

    it('declined, or busy', () => {
      expect(
        (nextCall(ringing, { do: 'decline' }, 2, at(3)) as CallInfo).status,
      ).toBe('declined');
      expect(
        (nextCall(ringing, { do: 'decline', busy: true }, 2, at(3)) as CallInfo)
          .reason,
      ).toBe('busy');
      expect(nextCall(ringing, { do: 'decline' }, 1, at(3))).toBe(
        'Hang up instead',
      );
    });

    it('the caller cancels, or gives up after ringing (missed)', () => {
      expect(
        (nextCall(ringing, { do: 'end' }, 1, at(8)) as CallInfo).status,
      ).toBe('cancelled');
      expect(
        (
          nextCall(
            ringing,
            { do: 'end', reason: 'no_answer' },
            1,
            at(45),
          ) as CallInfo
        ).status,
      ).toBe('missed');
      expect(nextCall(ringing, { do: 'end' }, 2, at(8))).toBe(
        'Decline the call instead',
      );
    });

    it('hanging up records how long they talked; ending twice changes nothing', () => {
      const on = nextCall(
        ringing,
        { do: 'answer', device: 'tabB12345' },
        2,
        at(5),
      ) as CallInfo;
      const done = nextCall(on, { do: 'end' }, 2, at(5 + 252)) as CallInfo;
      expect(done.status).toBe('ended');
      expect(done.duration).toBe(252);
      expect(durationText(done.duration)).toBe('4:12');
      expect(nextCall(done, { do: 'end' }, 1, at(400))).toEqual(done);
      expect(nextCall(on, { do: 'end' }, 3, at(9))).toBe(
        "You're not in this call",
      );
      expect(
        (nextCall(on, { do: 'end', reason: 'failed' }, 1, at(20)) as CallInfo)
          .status,
      ).toBe('failed');
    });

    it('stale calls: ringing with nobody there is missed; a forgotten call is over', () => {
      expect(callNow(ringing, at(60)).status).toBe('ringing');
      expect(callNow(ringing, at(80)).status).toBe('missed');
      expect(isLiveCall(ringing, at(80))).toBe(false);
      const on = nextCall(
        ringing,
        { do: 'answer', device: 'tabB12345' },
        2,
        at(5),
      ) as CallInfo;
      expect(callNow(on, at(3600)).status).toBe('ongoing');
      expect(callNow(on, at(7 * 3600)).status).toBe('ended');
      expect(
        nextCall(ringing, { do: 'answer', device: 'tabB12345' }, 2, at(90)),
      ).toBe('This call has ended');
    });

    it('call lines from each side', () => {
      const ended = { ...ringing, status: 'ended' as const, duration: 45 };
      expect(callLine(ended, 2)).toBe('📞 Voice call · 0:45');
      expect(callLine({ ...ringing, status: 'missed' }, 2)).toBe(
        '📞 Missed voice call',
      );
      expect(callLine({ ...ringing, status: 'missed' }, 1)).toBe(
        '📞 Voice call · no answer',
      );
      expect(
        callLine(
          { ...ringing, kind: 'video', status: 'declined', reason: 'busy' },
          1,
        ),
      ).toBe('📹 Video call · busy');
      expect(callLine({ ...ringing, status: 'cancelled' }, 2)).toBe(
        '📞 Missed voice call',
      );
      expect(preview({ kind: 'CALL', call: ended, viewer: 1 })).toBe(
        '📞 Voice call · 0:45',
      );
      expect(durationText(3723)).toBe('1:02:03');
    });

    it('reads calls back safely', () => {
      expect(
        callOf({
          call: { status: 'ringing', by: '4', kind: 'video', started_at: 'x' },
        })?.by,
      ).toBe(4);
      expect(callOf({ call: { status: 'hacked', by: 4 } })).toBeNull();
      expect(callOf({})).toBeNull();
      expect(isDevice('tab_1234')).toBe(true);
      expect(isDevice('x')).toBe(false);
      expect(isDevice('<script>')).toBe(false);
    });
  });

  describe('group calls', () => {
    const T0 = Date.parse('2026-12-09T10:00:00Z');
    const at = (sec: number) => T0 + sec * 1000;
    const person = (u: number, d = `tab${u}abcdef`): CallMember => ({
      u,
      d,
      s: `sess${u}`.padEnd(32, '0'),
      t: 'ticket',
      at: new Date(T0).toISOString(),
    });

    it('starts with the caller in it and lets others join', () => {
      const c = newGroupCall('voice', person(1), T0);
      expect(c).toMatchObject({
        mode: 'sfu',
        status: 'ongoing',
        by: 1,
        joined: [1],
        peak: 1,
      });
      const j = joinCall(c, person(2), at(10)) as {
        call: CallInfo;
        replaced: CallMember | null;
      };
      expect(j.call.members!.map((m) => m.u)).toEqual([1, 2]);
      expect(j.call.joined).toEqual([1, 2]);
      expect(j.call.peak).toBe(2);
      expect(j.replaced).toBeNull();
      // The chat line reads the clock (old calls count as over), so pin it.
      jest.useFakeTimers({ now: at(20) });
      try {
        expect(callLine(j.call, 3)).toBe('📞 Voice call · 2 in call');
      } finally {
        jest.useRealTimers();
      }
    });

    it('joining again from another tab takes over from the old tab', () => {
      const c = (
        joinCall(newGroupCall('video', person(1), T0), person(2), at(5)) as any
      ).call as CallInfo;
      const again = joinCall(c, person(2, 'phoneTab99'), at(20)) as {
        call: CallInfo;
        replaced: CallMember | null;
      };
      expect(again.call.members!.map((m) => m.d)).toEqual([
        'tab1abcdef',
        'phoneTab99',
      ]);
      expect(again.replaced?.d).toBe('tab2abcdef');
      expect(again.call.joined).toEqual([1, 2]);
    });

    it('is full at the limit, and a finished call cannot be joined', () => {
      let c = newGroupCall('voice', person(1), T0);
      for (let u = 2; u <= GROUP_CALL_MAX; u++)
        c = (joinCall(c, person(u), at(u)) as any).call;
      expect(c.members).toHaveLength(GROUP_CALL_MAX);
      expect(joinCall(c, person(99), at(60))).toMatch(/full/);
      const ended = leaveCall(c, () => true, at(600));
      expect(joinCall(ended, person(99), at(601))).toBe('This call has ended');
      expect(joinCall({ ...c, mode: 'p2p' }, person(99), at(60))).toBe(
        "This isn't a group call",
      );
    });

    it('the last one out ends it, with its length from the start', () => {
      const c = (
        joinCall(newGroupCall('voice', person(1), T0), person(2), at(5)) as any
      ).call as CallInfo;
      const one = leaveCall(c, (m) => m.u === 1, at(100));
      expect(one.status).toBe('ongoing');
      expect(one.members!.map((m) => m.u)).toEqual([2]);
      expect(leaveCall(one, (m) => m.u === 7, at(120))).toBe(one); // not in it: no change
      const done = leaveCall(one, (m) => m.u === 2, at(750));
      expect(done).toMatchObject({
        status: 'ended',
        duration: 750,
        members: [],
        reason: 'hangup',
      });
      expect(callLine(done, 1)).toBe('📞 Voice call · 12:30');
      expect(leaveCall(done, () => true, at(800))).toBe(done);
    });

    it('pages that closed without leaving: no length; a forgotten call is over', () => {
      const c = newGroupCall('video', person(1), T0);
      expect(leaveCall(c, () => true, at(300), 'lost')).toMatchObject({
        status: 'ended',
        duration: null,
        reason: 'lost',
      });
      expect(callNow(c, at(7 * 3600))).toMatchObject({
        status: 'ended',
        members: [],
      });
      expect(callNow({ ...c, members: [] }, at(10)).status).toBe('ended');
      expect(isLiveCall(c, at(60))).toBe(true);
      expect(nextCall(c, { do: 'end' }, 1, at(10))).toMatch(/group call/);
    });

    it('reads group calls back safely (bad members are dropped)', () => {
      const raw = {
        call: {
          mode: 'sfu',
          status: 'ongoing',
          by: 1,
          kind: 'voice',
          started_at: 'x',
          members: [person(1), { u: 2, d: '<bad>', s: 'x', t: 1 }, null],
          joined: [1, 'z', 2],
        },
      };
      const c = callOf(raw)!;
      expect(c.members!.map((m) => m.u)).toEqual([1]);
      expect(c.joined).toEqual([1, 2]);
      expect(callOf({ call: { ...raw.call, mode: 'weird' } })!.mode).toBe(
        'p2p',
      );
    });
  });

  it('search patterns escape LIKE wildcards', () => {
    expect(likePattern('a')).toBeNull();
    expect(likePattern('50%_off')).toBe('%50\\%\\_off%');
    expect(likePattern('  mcb  ')).toBe('%mcb%');
  });
});

describe('settings: who may create groups / schedule meetings', () => {
  const admin: Actor = { company_id: 1, user_id: 9, permissions: ['connect.manage'] };
  const priya: Actor = { company_id: 1, user_id: 4, permissions: [] };
  const SALES = 11;
  const STAFF = 12;

  it('everyone may until an Admin says otherwise', () => {
    expect(settingsOf(null)).toEqual(DEFAULT_SETTINGS);
    expect(mayDo('groups', DEFAULT_SETTINGS, priya, [])).toBe(true);
    expect(mayDo('meetings', DEFAULT_SETTINGS, priya, [])).toBe(true);
  });

  it('"only these roles" lets those roles (and Admins) in, nobody else', () => {
    const s = settingsOf({ groups_by: 'roles', group_role_ids: '[11]', meetings_by: 'everyone', meeting_role_ids: null });
    expect(s.groups_by).toBe('roles');
    expect(mayDo('groups', s, priya, [STAFF])).toBe(false);
    expect(mayDo('groups', s, priya, [STAFF, SALES])).toBe(true);
    expect(mayDo('groups', s, admin, [])).toBe(true);
    expect(mayDo('meetings', s, priya, [STAFF])).toBe(true);
  });

  it('a stored "only roles" with no roles left (all deleted) falls back to everyone', () => {
    expect(settingsOf({ groups_by: 'roles', group_role_ids: '[]' }).groups_by).toBe('everyone');
    expect(settingsOf({ meetings_by: 'roles', meeting_role_ids: 'not json' }).meetings_by).toBe('everyone');
  });

  it('cleans what an Admin sends: only the company’s roles, at least one, changes only what was sent', () => {
    const roles = [SALES, STAFF];
    const out = cleanSettings({ groups_by: 'roles', group_role_ids: [SALES, 999, SALES] }, DEFAULT_SETTINGS, roles);
    expect(out).toEqual({ ...DEFAULT_SETTINGS, groups_by: 'roles', group_role_ids: [SALES] });
    expect(cleanSettings({ meetings_by: 'roles', meeting_role_ids: [999] }, DEFAULT_SETTINGS, roles)).toBe(
      'Pick at least one role that may schedule meetings, or choose Everyone',
    );
    expect(cleanSettings({ groups_by: 'admins' }, DEFAULT_SETTINGS, roles)).toBe('Pick who may do this');
    const back = cleanSettings({ groups_by: 'everyone', group_role_ids: [SALES] }, out as any, roles);
    expect(back).toEqual(DEFAULT_SETTINGS);
  });
});
