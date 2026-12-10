import { Injectable } from '@nestjs/common';
import { createHmac, timingSafeEqual } from 'crypto';
import * as jwt from 'jsonwebtoken';
import { AppLogger } from '../common/logger/logger.service';

/**
 * The live side of Chat & Meetings. The backend runs on Vercel, which can't
 * hold open connections, so a small Cloudflare Worker (realtime-worker/)
 * keeps everyone's WebSocket and this service only:
 *  - hands the browser a short-lived token to connect with, and
 *  - asks the Worker to push an event to some people of one company.
 * The database stays the truth: if the Worker is unset, down or over its
 * free daily limit, nothing is lost; the page just catches up on refresh.
 *
 * Env: REALTIME_URL (https://…workers.dev) and REALTIME_SECRET (shared with
 * the Worker: `wrangler secret put REALTIME_SECRET`).
 */
export interface RealtimeEvent {
  t: string;
  [k: string]: unknown;
}

const TOKEN_TTL_S = 10 * 60;
const PUBLISH_TIMEOUT_MS = 2500;

/**
 * Who didn't have SameBook open on screen when an event went out: a list from
 * the Worker, 'all' when the relay is off or failed (nobody got it live), or
 * null when the Worker didn't say (an older Worker).
 */
export type Away = number[] | 'all' | null;
export type AfterPublish = (companyId: number, userIds: number[], event: RealtimeEvent, away: Away) => Promise<void>;

@Injectable()
export class RealtimeService {
  private lastFailureLog = 0;
  private readonly after: AfterPublish[] = [];

  constructor(private readonly appLogger: AppLogger) {}

  /** Runs after every publish (phone notifications for people who are away). */
  afterPublish(fn: AfterPublish) {
    this.after.push(fn);
  }

  private async runAfter(companyId: number, userIds: number[], event: RealtimeEvent, away: Away) {
    for (const fn of this.after) {
      try {
        await fn(companyId, userIds, event, away);
      } catch (err) {
        this.appLogger.forContext('RealtimeService', 'afterPublish', { companyId, type: event.t }).warn(`After-publish step failed: ${(err as any)?.message || err}`);
      }
    }
  }

  private warnedBadUrl = false;

  private get base(): string | null {
    const url = (process.env.REALTIME_URL || '').trim().replace(/\/+$/, '');
    if (!/^https?:\/\//.test(url)) return null;
    // A common slip: pasting the Cloudflare dashboard link instead of the
    // Worker's own address (https://<name>.<account>.workers.dev). Browsers
    // would retry a dead address forever; treat it as "not set" and say so.
    if (/^https?:\/\/(dash|www)\.cloudflare\.com/i.test(url)) {
      if (!this.warnedBadUrl) {
        this.warnedBadUrl = true;
        this.appLogger
          .forContext('RealtimeService', 'config', {})
          .warn('REALTIME_URL is the Cloudflare dashboard link — set it to the Worker address (https://…workers.dev). Live chat is off until then.');
      }
      return null;
    }
    return url;
  }

  private get secret(): string | null {
    const s = (process.env.REALTIME_SECRET || '').trim();
    return s.length >= 16 ? s : null;
  }

  get enabled(): boolean {
    return !!(this.base && this.secret);
  }

  /**
   * Why live updates are off on this server, in plain words (never shows a
   * value) — so whoever sets up the server can see what to fix. Null when on.
   */
  get problem(): string | null {
    const raw = (process.env.REALTIME_URL || '').trim();
    const secret = (process.env.REALTIME_SECRET || '').trim();
    if (!raw) return 'REALTIME_URL is not set on this server (or the server was not redeployed after adding it).';
    if (/^REALTIME_URL\s*=/i.test(raw)) return 'REALTIME_URL contains "REALTIME_URL=" — put only the address in the value box.';
    if (/^["']/.test(raw)) return 'REALTIME_URL is wrapped in quotes — remove them.';
    if (!/^https?:\/\//.test(raw)) return 'REALTIME_URL must start with https://';
    if (/^https?:\/\/(dash|www)\.cloudflare\.com/i.test(raw)) return 'REALTIME_URL is the Cloudflare dashboard link — use the Worker address (https://…workers.dev).';
    if (!secret) return 'REALTIME_SECRET is not set on this server (or the server was not redeployed after adding it).';
    if (/^REALTIME_SECRET\s*=/i.test(secret)) return 'REALTIME_SECRET contains "REALTIME_SECRET=" — put only the password in the value box.';
    if (secret.length < 16) return 'REALTIME_SECRET is shorter than 16 characters.';
    return null;
  }

  /**
   * Where and how the browser connects; null when live updates are off.
   * A guest (someone outside the company in a meeting) gets a token marked
   * g: the relay shows them nobody's presence and lets them only set up calls.
   */
  connectInfo(companyId: number, userId: number, guest = false): { url: string; token: string; expires_in: number } | null {
    if (!this.enabled) return null;
    const token = jwt.sign({ c: Number(companyId), u: Number(userId), ...(guest ? { g: 1 } : {}) }, this.secret!, {
      algorithm: 'HS256',
      expiresIn: TOKEN_TTL_S,
      audience: 'samebook-realtime',
    });
    const url = `${this.base!.replace(/^http/, 'ws')}/connect`;
    return { url, token, expires_in: TOKEN_TTL_S };
  }

  /**
   * Asks the relay to call us back at `at` (ms) for this company's meeting
   * reminders (a Durable Object alarm). `url` is where to call. Never throws.
   */
  async schedule(companyId: number, at: number | null, url: string): Promise<boolean> {
    if (!this.enabled) return false;
    const body = JSON.stringify({ company_id: Number(companyId), at, url });
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = createHmac('sha256', this.secret!).update(`${ts}.${body}`).digest('hex');
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), PUBLISH_TIMEOUT_MS);
    try {
      const res = await fetch(`${this.base}/schedule`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-sb-ts': ts, 'x-sb-sig': sig },
        body,
        signal: ctrl.signal,
      });
      if (!res.ok) throw new Error(`relay answered ${res.status}`);
      return true;
    } catch (err: any) {
      if (Date.now() - this.lastFailureLog > 60_000) {
        this.lastFailureLog = Date.now();
        this.appLogger
          .forContext('RealtimeService', 'schedule', { companyId })
          .warn(`Meeting reminders not scheduled (${err?.name === 'AbortError' ? 'timeout' : err?.message || err}) — is the relay updated? (wrangler deploy)`);
      }
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  /** A reminder call from the relay: signed "<ts>.due.<company>" with the shared secret, within 5 minutes. */
  fromRelay(ts: unknown, sig: unknown, companyId: number): boolean {
    if (!this.enabled || typeof sig !== 'string' || !/^[0-9a-f]{64}$/i.test(sig)) return false;
    const t = Number(ts);
    if (!Number.isFinite(t) || Math.abs(Date.now() / 1000 - t) > 300) return false;
    const want = createHmac('sha256', this.secret!).update(`${t}.due.${Number(companyId)}`).digest('hex');
    return timingSafeEqual(Buffer.from(want, 'hex'), Buffer.from(sig.toLowerCase(), 'hex'));
  }

  /**
   * Pushes one event to these people (only their open tabs in this company).
   * Never throws: a live update failing must not fail the save behind it.
   * Awaited by callers, because Vercel may freeze the function once the
   * response is sent.
   */
  async publish(companyId: number, userIds: number[], event: RealtimeEvent): Promise<boolean> {
    const to = [...new Set(userIds.map(Number))].filter((n) => Number.isInteger(n) && n > 0);
    if (!to.length) return false;
    const { ok, away } = await this.deliver(companyId, to, event);
    await this.runAfter(companyId, to, event, away);
    return ok;
  }

  private async deliver(companyId: number, to: number[], event: RealtimeEvent): Promise<{ ok: boolean; away: Away }> {
    if (!this.enabled) return { ok: false, away: 'all' };
    const body = JSON.stringify({ company_id: Number(companyId), user_ids: to, event });
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = createHmac('sha256', this.secret!).update(`${ts}.${body}`).digest('hex');
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), PUBLISH_TIMEOUT_MS);
    try {
      const res = await fetch(`${this.base}/publish`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-sb-ts': ts, 'x-sb-sig': sig },
        body,
        signal: ctrl.signal,
      });
      if (!res.ok) throw new Error(`relay answered ${res.status}`);
      const reply: any = await res.json().catch(() => null);
      const away: Away = Array.isArray(reply?.away) ? reply.away.map(Number).filter((n: number) => to.includes(n)) : null;
      return { ok: true, away };
    } catch (err: any) {
      // At most one log line a minute: a dead relay shouldn't flood the logs.
      if (Date.now() - this.lastFailureLog > 60_000) {
        this.lastFailureLog = Date.now();
        this.appLogger
          .forContext('RealtimeService', 'publish', { companyId, type: event.t })
          .warn(`Live update not delivered (${err?.name === 'AbortError' ? 'timeout' : err?.message || err})`);
      }
      return { ok: false, away: 'all' };
    } finally {
      clearTimeout(timer);
    }
  }
}
