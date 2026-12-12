import { FALLBACK_MAX_IDLE_MS, MAX_IDLE_MS, RETRYABLE, SESSION_WAIT_TIMEOUT_S, isFresh } from './db-pool.rules';

describe('database pool rules', () => {
  const now = 1_000_000;

  it('reuses a connection that has been quiet for less than a minute', () => {
    expect(isFresh({ __releasedAt: now - 30_000, __maxIdleMs: MAX_IDLE_MS }, now)).toBe(true);
    expect(isFresh({ __releasedAt: now - 59_999, __maxIdleMs: MAX_IDLE_MS }, now)).toBe(true);
  });

  it('drops one that sat a minute or more (e.g. the server copy was asleep)', () => {
    expect(isFresh({ __releasedAt: now - 60_000, __maxIdleMs: MAX_IDLE_MS }, now)).toBe(false);
    expect(isFresh({ __releasedAt: now - 30 * 60_000, __maxIdleMs: MAX_IDLE_MS }, now)).toBe(false);
  });

  it('a brand-new connection is fresh; a missing one is not', () => {
    expect(isFresh({}, now)).toBe(true);
    expect(isFresh(null, now)).toBe(false);
  });

  it("without the longer timeout it stays under the host's 20 s", () => {
    expect(isFresh({ __releasedAt: now - 9_000 }, now)).toBe(true);
    expect(isFresh({ __releasedAt: now - FALLBACK_MAX_IDLE_MS }, now)).toBe(false);
  });

  it('the reuse window stays well inside the session timeout', () => {
    expect(MAX_IDLE_MS).toBeLessThanOrEqual((SESSION_WAIT_TIMEOUT_S * 1000) / 2);
  });

  const retries = (message: string, name = 'SequelizeConnectionError') =>
    RETRYABLE.test(message) || RETRYABLE.test(`${name}: ${message}`);

  it('retries brief network problems', () => {
    expect(retries('connect ETIMEDOUT 151.106.124.23:3306')).toBe(true);
    expect(retries('read ECONNRESET')).toBe(true);
    expect(retries('Connection refused', 'SequelizeConnectionRefusedError')).toBe(true);
    expect(retries('Something broke on connect')).toBe(true); // any connection error, as before
  });

  it("never retries the host's hourly limits (error 1226)", () => {
    expect(
      retries("User 'u289886573_samebook' has exceeded the 'max_connections_per_hour' resource (current value: 500)"),
    ).toBe(false);
    expect(retries("User 'x' has exceeded the 'max_questions' resource (current value: 9000)")).toBe(false);
  });

  it('does not retry ordinary SQL errors', () => {
    expect(retries("Unknown column 'foo' in 'field list'", 'SequelizeDatabaseError')).toBe(false);
  });
});
