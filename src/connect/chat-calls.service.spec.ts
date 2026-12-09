import { ChatCallsService } from './chat-calls.service';

// The relay (TURN) part of calls: it can only be tried for real with the
// company's Cloudflare key, so here Cloudflare's answer is stood in for.
describe('call network addresses (STUN / TURN)', () => {
  const warn = jest.fn();
  const logger: any = { forContext: () => ({ warn }) };
  const make = () => new ChatCallsService({} as any, { beforeRemove: [] } as any, {} as any, {} as any, logger);
  const env = { ...process.env };
  const realFetch = global.fetch;

  afterEach(() => {
    process.env = { ...env };
    global.fetch = realFetch;
    warn.mockReset();
  });

  it('without a TURN key: Cloudflare STUN only, nothing fetched', async () => {
    delete process.env.CF_TURN_KEY_ID;
    delete process.env.CF_TURN_KEY_SECRET;
    global.fetch = jest.fn() as any;
    const servers = await make().iceServers();
    expect(JSON.stringify(servers)).toContain('stun:stun.cloudflare.com:3478');
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('with a key: asks Cloudflare for fresh relay passwords and passes them on', async () => {
    process.env.CF_TURN_KEY_ID = 'key_abcdef123456';
    process.env.CF_TURN_KEY_SECRET = 'a-long-turn-secret-value';
    const answer = { iceServers: [{ urls: ['stun:stun.cloudflare.com:3478'] }, { urls: ['turn:turn.cloudflare.com:3478?transport=udp'], username: 'u1', credential: 'p1' }] };
    const fetchMock = jest.fn().mockResolvedValue({ ok: true, json: async () => answer });
    global.fetch = fetchMock as any;
    const servers = await make().iceServers();
    expect(servers).toEqual(answer.iceServers);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://rtc.live.cloudflare.com/v1/turn/keys/key_abcdef123456/credentials/generate-ice-servers');
    expect(init.method).toBe('POST');
    expect(init.headers.authorization).toBe('Bearer a-long-turn-secret-value');
    expect(JSON.parse(init.body)).toEqual({ ttl: 4 * 3600 });
  });

  it('if Cloudflare fails, calls still try STUN (and it says so once in the log)', async () => {
    process.env.CF_TURN_KEY_ID = 'key_abcdef123456';
    process.env.CF_TURN_KEY_SECRET = 'a-long-turn-secret-value';
    global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 401, json: async () => ({}) }) as any;
    const s = make();
    expect(JSON.stringify(await s.iceServers())).toContain('stun:stun.cloudflare.com');
    await s.iceServers();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('401');
  });

  it('a half-set key is treated as not set', async () => {
    process.env.CF_TURN_KEY_ID = 'key_abcdef123456';
    process.env.CF_TURN_KEY_SECRET = 'short';
    global.fetch = jest.fn() as any;
    await make().iceServers();
    expect(global.fetch).not.toHaveBeenCalled();
  });
});
