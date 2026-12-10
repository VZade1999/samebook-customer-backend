import { Injectable } from '@nestjs/common';
import { createHash } from 'crypto';
import * as webpush from 'web-push';
import { AppLogger } from '../common/logger/logger.service';
import { ConnectDb, bad } from './connect-db';
import type { Actor } from './connect.rules';
import { GUEST_ID_BASE } from './meetings.rules';
import { type PushNote, TEST_NOTE, deviceLabel, pushPlanFor } from './push.rules';
import { type Away, type RealtimeEvent, RealtimeService } from './realtime.service';

/** Most phones / computers one person keeps notifications on for (oldest go first). */
const MAX_DEVICES = 10;
const SEND_TIMEOUT_MS = 5000;
const B64URL = /^[A-Za-z0-9_-]+={0,2}$/;

/**
 * Phone notifications when SameBook is closed (Web Push). Each phone or
 * computer that turns them on is saved in push_subscriptions. After every
 * live event the Worker says who doesn't have SameBook on screen; those
 * people get a notification for a new message, an incoming call, a group
 * call starting or a meeting reminder (push.rules.ts). Muted chats stay
 * quiet unless you're mentioned.
 *
 * Env: VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY (a key pair: npx web-push
 * generate-vapid-keys) and VAPID_SUBJECT (the app's address). Without them
 * it's simply off.
 */
@Injectable()
export class PushService {
  private ready: boolean | null = null;
  private lastFailureLog = 0;

  constructor(
    private readonly db: ConnectDb,
    live: RealtimeService,
    private readonly appLogger: AppLogger,
  ) {
    live.afterPublish((companyId, userIds, event, away) => this.afterPublish(companyId, userIds, event, away));
  }

  private get publicKey(): string | null {
    return (process.env.VAPID_PUBLIC_KEY || '').trim() || null;
  }

  /** Keys set and valid? (Checked once.) */
  private setup(): boolean {
    if (this.ready !== null) return this.ready;
    const pub = this.publicKey;
    const priv = (process.env.VAPID_PRIVATE_KEY || '').trim();
    const subject = (process.env.VAPID_SUBJECT || '').trim() || 'https://samebook-frontend-dev.vercel.app';
    try {
      if (!pub || !priv) throw new Error('VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY not set');
      webpush.setVapidDetails(subject, pub, priv);
      this.ready = true;
    } catch (err: any) {
      this.ready = false;
      this.appLogger.forContext('PushService', 'setup', {}).warn(`Phone notifications are off: ${err?.message || err}`);
    }
    return this.ready;
  }

  // ── this person's phones and computers ─────────────────────────────────

  async status(a: Actor) {
    const devices = await this.db.sel('SELECT id, device, created_at, last_used_at FROM push_subscriptions WHERE company_id = :c AND user_id = :u ORDER BY id DESC', {
      c: a.company_id,
      u: a.user_id,
    });
    return {
      enabled: this.setup(),
      key: this.setup() ? this.publicKey : null,
      devices: devices.map((d) => ({ id: Number(d.id), device: d.device || 'Browser', since: d.created_at, last_used: d.last_used_at })),
    };
  }

  /** Turn on for this browser (or move it to whoever is signed in now). */
  async subscribe(a: Actor, body: any, userAgent: unknown) {
    if (!this.setup()) throw bad("Phone notifications aren't set up on the server yet");
    const sub = body?.subscription;
    const endpoint = String(sub?.endpoint || '');
    const p256dh = String(sub?.keys?.p256dh || '');
    const auth = String(sub?.keys?.auth || '');
    if (!/^https:\/\/[^\s]+$/.test(endpoint) || endpoint.length > 1000) throw bad("This browser didn't give a valid address for notifications");
    if (!B64URL.test(p256dh) || p256dh.length > 200 || !B64URL.test(auth) || auth.length > 100) throw bad("This browser didn't give valid notification keys");
    const hash = createHash('sha256').update(endpoint).digest('hex');
    await this.db.run(
      `INSERT INTO push_subscriptions (company_id, user_id, endpoint, endpoint_hash, p256dh, auth, device)
       VALUES (:c, :u, :e, :h, :p, :k, :d)
       ON DUPLICATE KEY UPDATE company_id = VALUES(company_id), user_id = VALUES(user_id), endpoint = VALUES(endpoint),
         p256dh = VALUES(p256dh), auth = VALUES(auth), device = VALUES(device)`,
      { c: a.company_id, u: a.user_id, e: endpoint, h: hash, p: p256dh, k: auth, d: deviceLabel(body?.device, userAgent) },
    );
    // Keep the newest few.
    const rows = await this.db.sel('SELECT id FROM push_subscriptions WHERE company_id = :c AND user_id = :u ORDER BY id DESC', { c: a.company_id, u: a.user_id });
    const extra = rows.slice(MAX_DEVICES).map((r) => Number(r.id));
    if (extra.length) await this.db.run('DELETE FROM push_subscriptions WHERE id IN (:ids)', { ids: extra });
    return this.status(a);
  }

  /** Turn off: this browser (by its address) or one of my devices (by id). */
  async unsubscribe(a: Actor, body: any) {
    const endpoint = typeof body?.endpoint === 'string' ? body.endpoint : '';
    const id = Number(body?.id);
    if (endpoint) {
      const hash = createHash('sha256').update(endpoint).digest('hex');
      await this.db.run('DELETE FROM push_subscriptions WHERE endpoint_hash = :h AND company_id = :c AND user_id = :u', { h: hash, c: a.company_id, u: a.user_id });
    } else if (Number.isInteger(id) && id > 0) {
      await this.db.run('DELETE FROM push_subscriptions WHERE id = :id AND company_id = :c AND user_id = :u', { id, c: a.company_id, u: a.user_id });
    } else throw bad('Which device?');
    return this.status(a);
  }

  /** "Send a test" to all my devices. */
  async test(a: Actor) {
    if (!this.setup()) throw bad("Phone notifications aren't set up on the server yet");
    const subs = await this.db.sel('SELECT id, user_id, endpoint, p256dh, auth FROM push_subscriptions WHERE company_id = :c AND user_id = :u', {
      c: a.company_id,
      u: a.user_id,
    });
    if (!subs.length) throw bad('Turn on notifications on this phone or computer first');
    return this.deliver(subs, TEST_NOTE);
  }

  // ── sending ─────────────────────────────────────────────────────────────

  private async afterPublish(companyId: number, userIds: number[], event: RealtimeEvent, away: Away) {
    if (away === null) return; // an older Worker didn't say who's away: don't guess
    const plan = pushPlanFor(event);
    if (!plan || !this.setup()) return;
    const ids = (away === 'all' ? userIds : away).map(Number).filter((id) => id > 0 && id < GUEST_ID_BASE && !plan.skip.includes(id));
    if (!ids.length) return;
    const subs = await this.db.sel('SELECT id, user_id, endpoint, p256dh, auth FROM push_subscriptions WHERE company_id = :c AND user_id IN (:ids)', {
      c: companyId,
      ids,
    });
    if (!subs.length) return;
    let targets = subs;
    if (plan.muteChat) {
      const muted = await this.db.sel('SELECT user_id FROM chat_members WHERE conversation_id = :id AND muted = 1 AND left_at IS NULL AND user_id IN (:ids)', {
        id: plan.muteChat,
        ids: [...new Set(subs.map((s) => Number(s.user_id)))],
      });
      const quiet = new Set(muted.map((r) => Number(r.user_id)).filter((u) => !(plan.breakThrough || []).includes(u)));
      targets = subs.filter((s) => !quiet.has(Number(s.user_id)));
    }
    if (targets.length) await this.deliver(targets, plan.note);
  }

  /** Sends one notification to these browsers; forgets the ones the push service says are gone. */
  private async deliver(subs: any[], note: PushNote): Promise<{ sent: number; failed: number }> {
    const payload = JSON.stringify({ kind: note.kind, title: note.title, body: note.body, tag: note.tag, url: note.url, sticky: !!note.sticky });
    const topic = note.tag.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32);
    const results = await Promise.allSettled(
      subs.map((s) =>
        webpush.sendNotification({ endpoint: String(s.endpoint), keys: { p256dh: String(s.p256dh), auth: String(s.auth) } }, payload, {
          TTL: note.ttl,
          urgency: note.urgency,
          topic,
          timeout: SEND_TIMEOUT_MS,
        }),
      ),
    );
    const sent: number[] = [];
    const gone: number[] = [];
    let failed = 0;
    results.forEach((r, i) => {
      const id = Number(subs[i].id);
      if (r.status === 'fulfilled') return void sent.push(id);
      const code = Number((r.reason as any)?.statusCode);
      if (code === 404 || code === 410) gone.push(id);
      else {
        failed++;
        if (Date.now() - this.lastFailureLog > 60_000) {
          this.lastFailureLog = Date.now();
          this.appLogger
            .forContext('PushService', 'deliver', { kind: note.kind })
            .warn(`Notification not delivered (${code || (r.reason as any)?.message || r.reason})`);
        }
      }
    });
    if (gone.length) await this.db.run('DELETE FROM push_subscriptions WHERE id IN (:ids)', { ids: gone });
    if (sent.length) await this.db.run('UPDATE push_subscriptions SET last_used_at = NOW() WHERE id IN (:ids)', { ids: sent });
    return { sent: sent.length, failed: failed + gone.length };
  }
}
