import { deviceLabel, pushPlanFor } from './push.rules';

const text = (over: Record<string, any> = {}, conv: Record<string, any> = { kind: 'DIRECT', title: null }) => ({
  t: 'msg.new',
  conversation_id: 17,
  conversation: conv,
  message: { id: 501, conversation_id: 17, kind: 'TEXT', sender: { id: 4, name: 'Ravi Kumar' }, body: 'Can you send the Pune quotation?', mentions: [], files: [], refs: [], ...over },
});

describe('phone notifications: what each event says', () => {
  it('a 1-to-1 message: the sender as the title, the text as the body', () => {
    const p = pushPlanFor(text())!;
    expect(p.note).toMatchObject({ kind: 'message', title: 'Ravi Kumar', body: 'Can you send the Pune quotation?', tag: 'samebook-chat-17', url: '/app/chat?c=17', urgency: 'high' });
    expect(p.skip).toEqual([4]);
    expect(p.muteChat).toBe(17);
  });

  it('a group message: the group as the title; mentioned people break through mute', () => {
    const p = pushPlanFor(text({ mentions: [7] }, { kind: 'GROUP', title: 'Sales team' }))!;
    expect(p.note.title).toBe('Sales team');
    expect(p.note.body).toBe('Ravi Kumar: Can you send the Pune quotation?');
    expect(p.breakThrough).toEqual([7]);
    expect(p.note.urgency).toBe('high');
    expect(pushPlanFor(text({}, { kind: 'GROUP', title: 'Sales team' }))!.note.urgency).toBe('normal');
  });

  it('files and long text are summed up', () => {
    expect(pushPlanFor(text({ body: null, files: [{}, {}] }))!.note.body).toBe('📎 2 files');
    expect(pushPlanFor(text({ body: 'x'.repeat(400) }))!.note.body.length).toBeLessThanOrEqual(160);
  });

  it('an incoming call rings once, only while it rings, and is gone after 45 s', () => {
    const p = pushPlanFor(text({ kind: 'CALL', body: null, call: { status: 'ringing', kind: 'video', by: 4 } }))!;
    expect(p.note).toMatchObject({ kind: 'call', title: 'Incoming video call', body: 'Ravi Kumar is calling you', ttl: 45, sticky: true, tag: 'samebook-call-501' });
    expect(p.muteChat).toBeUndefined(); // calls ring even in a muted chat
    expect(pushPlanFor(text({ kind: 'CALL', call: { status: 'ended', kind: 'voice' } }))).toBeNull();
  });

  it('a group call starting: "tap to join", muted groups stay quiet', () => {
    const p = pushPlanFor(text({ kind: 'CALL', call: { mode: 'sfu', status: 'ongoing', kind: 'voice' } }, { kind: 'GROUP', title: 'Sales team' }))!;
    expect(p.note).toMatchObject({ kind: 'group-call', title: 'Sales team', body: 'Ravi Kumar started a voice call. Tap to join.' });
    expect(p.muteChat).toBe(17);
  });

  it('a meeting reminder opens the meeting', () => {
    const p = pushPlanFor({ t: 'meeting.soon', meeting_id: 22, title: 'Weekly review', minutes: 10 })!;
    expect(p.note).toMatchObject({ kind: 'meeting', title: 'Meeting in 10 minutes', body: 'Weekly review', url: '/app/meetings?m=22', ttl: 600 });
    expect(pushPlanFor({ t: 'meeting.soon', meeting_id: 22, title: 'X', minutes: 0 })!.note.title).toBe('Meeting starting now');
  });

  it('everything else stays quiet', () => {
    expect(pushPlanFor({ t: 'msg.edit', conversation_id: 1, message: {} })).toBeNull();
    expect(pushPlanFor({ t: 'typing' })).toBeNull();
    expect(pushPlanFor(text({ kind: 'SYSTEM', body: 'Ravi added Priya' }))).toBeNull();
    expect(pushPlanFor(text({ deleted: true }))).toBeNull();
    expect(pushPlanFor(null)).toBeNull();
  });

  it('names the device from the browser', () => {
    const android = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36';
    const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1';
    expect(deviceLabel(undefined, android)).toBe('Chrome on Android');
    expect(deviceLabel(undefined, iphone)).toBe('Safari on iPhone');
    expect(deviceLabel('  My <b>phone</b> ', '')).toBe('My b phone /b');
  });
});
