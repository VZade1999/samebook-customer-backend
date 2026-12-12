// How SameBook keeps its database connections. The database host allows only
// 500 NEW connections per hour (shared by every request), so the pool reuses
// connections for as long as it safely can instead of opening new ones.

/**
 * The host closes a connection after 20 s of quiet (`wait_timeout` = 20).
 * Each new connection asks for this much instead (a session setting any user
 * may change), so the pool can hold it between requests.
 */
export const SESSION_WAIT_TIMEOUT_S = 120;

/**
 * A quiet connection is reused for up to this long, then closed. Well under
 * the session timeout above, so the server never drops one we still trust.
 */
export const MAX_IDLE_MS = 60_000;

/**
 * The database's version, stated up front. Without it Sequelize opens one
 * extra connection on every fresh server copy just to ask for it (for MySQL it
 * only uses it to warn about engines older than 5.7, so the exact number
 * doesn't matter; the host runs MariaDB 12.3.4).
 */
export const DB_SERVER_VERSION = '12.3.4';

/** If asking for the longer timeout ever fails, keep under the host's 20 s. */
export const FALLBACK_MAX_IDLE_MS = 10_000;

export interface PooledConn {
  /** When the pool last got it back (ms). Unset = never used yet. */
  __releasedAt?: number;
  /** How long this connection may sit quiet and still be reused (ms). */
  __maxIdleMs?: number;
}

/**
 * Checked every time the pool hands out a connection. The pool's own idle
 * timer doesn't run while Vercel has the server copy asleep, so a connection
 * can wake up long past its time; this catches it by the clock instead.
 */
export const isFresh = (conn: PooledConn | null | undefined, now: number): boolean => {
  if (!conn) return false;
  if (conn.__releasedAt == null) return true;
  return now - conn.__releasedAt < (conn.__maxIdleMs ?? FALLBACK_MAX_IDLE_MS);
};

const NETWORK_BLIPS = [
  'ETIMEDOUT',
  'ECONNRESET',
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ENOTFOUND',
  'SequelizeConnectionError',
  'SequelizeConnectionRefusedError',
  'SequelizeHostNotFoundError',
  'SequelizeHostNotReachableError',
  'SequelizeInvalidConnectionError',
  'SequelizeConnectionTimedOutError',
];

/**
 * Which failed queries are tried again (up to 3 times): brief network
 * problems, but never "has exceeded the '…' resource" (error 1226, the host's
 * hourly limits). Retrying can't succeed within that hour; it only makes every
 * failing request slower.
 */
export const RETRYABLE = new RegExp(`^(?![\\s\\S]*has exceeded the '\\w+' resource)[\\s\\S]*(${NETWORK_BLIPS.join('|')})`);
