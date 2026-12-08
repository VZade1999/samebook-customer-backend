import {
  Actor,
  canDelete,
  canEdit,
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
  preview,
  readBy,
} from './connect.rules';

const staff = (user_id: number): Actor => ({ company_id: 1, user_id, permissions: ['connect.use'] });
const admin = (user_id: number): Actor => ({ company_id: 1, user_id, permissions: ['connect.use', 'connect.manage'] });

describe('connect rules', () => {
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
    for (const ok of ['👍', '❤️', '😂', '🙏🏽', '🇮🇳', '👨‍👩‍👧']) expect(isEmoji(ok)).toBe(true);
    for (const bad of ['ok', 'lol 😂', ' 👍', '1', '<b>', '', null, 'x'.repeat(20)]) expect(isEmoji(bad)).toBe(false);
  });

  it('mentions only people in the chat, never yourself', () => {
    expect(keepMentions([2, 3, 9, 2], [1, 2, 3], 3)).toEqual([2]);
  });

  it('edit only your own live text; delete your own, or anyone as Admin', () => {
    const mine = { sender_id: 5, kind: 'TEXT', deleted_at: null };
    expect(canEdit(mine, staff(5))).toBe(true);
    expect(canEdit(mine, staff(6))).toBe(false);
    expect(canEdit(mine, admin(6))).toBe(false); // Admins delete, they never edit other people's words
    expect(canEdit({ ...mine, deleted_at: '2026-12-08' }, staff(5))).toBe(false);
    expect(canDelete(mine, staff(5))).toBe(true);
    expect(canDelete(mine, staff(6))).toBe(false);
    expect(canDelete(mine, admin(6))).toBe(true);
    expect(canDelete({ sender_id: null, kind: 'SYSTEM', deleted_at: null }, admin(6))).toBe(false);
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
    expect(nextOwner(ms.filter((m) => m.role !== 'ADMIN'), 1)?.user_id).toBe(2);
    expect(nextOwner([ms[0]], 1)).toBeNull();
  });

  it('previews', () => {
    expect(preview({ kind: 'TEXT', body: 'Hello\n  world' })).toBe('Hello world');
    expect(preview({ kind: 'TEXT', body: 'x'.repeat(200) }, 10)).toBe('xxxxxxxxx…');
    expect(preview({ kind: 'TEXT', body: '', files: 1 })).toBe('📎 File');
    expect(preview({ kind: 'TEXT', body: '', files: 3 })).toBe('📎 3 files');
    expect(preview({ kind: 'TEXT', body: 'secret', deleted_at: '2026-12-08' })).toBe('Message deleted');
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

  it('search patterns escape LIKE wildcards', () => {
    expect(likePattern('a')).toBeNull();
    expect(likePattern('50%_off')).toBe('%50\\%\\_off%');
    expect(likePattern('  mcb  ')).toBe('%mcb%');
  });
});
