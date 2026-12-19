import { Inject, Injectable } from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { Op } from 'sequelize';
import { AppLogger } from '../common/logger/logger.service';
import { hashToken } from '../auth/jwt.util';
import { ChangePasswordDto, UpdateProfileDto } from './dto/updateProfile.dto';
import {
  MAX_AVATAR_BYTES,
  PROFILE_TEXT_LIMITS,
  cleanBirthDate,
  cleanField,
  passwordProblem,
} from './profile.rules';

// Self-service only: every method here resolves to the caller's own user row
// (req.user.user_id, set by AuthGuard from the JWT) — there is no viewing or
// editing anyone else's profile from this module.
export interface ProfileRequester {
  userId: number;
  companyId: number;
  /** The caller's refresh-token cookie, to tell "this device" apart. */
  refreshToken?: string;
}

const PROFILE_FIELDS = [
  'first_name',
  'last_name',
  'email',
  'phone',
  'date_of_birth',
  'gender',
  'marital_status',
  'blood_group',
  'permanent_address',
  'aadhar_no',
  'pan_no',
  'emergency_contact',
  'bank_name',
  'branch_name',
  'account_number',
  'account_type',
  'ifsc_code',
  'micr_code',
  'salary_payment_mode',
  'designation',
  'department',
  'reports_to',
  'last_login',
  'company_id',
  'created_at',
];

// Wrong current-password tries, per user, kept in memory: 5 tries per 15 min.
const PW_WINDOW_MS = 15 * 60 * 1000;
const PW_MAX_TRIES = 5;
const pwTries = new Map<number, { count: number; since: number }>();

const todayInIndia = () =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());

/** Mime type from the first bytes, so a stored photo is served as what it is. */
const imageMime = (buf: Buffer): string | null => {
  if (buf.length > 8 && buf[0] === 0x89 && buf.toString('ascii', 1, 4) === 'PNG') return 'image/png';
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length > 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
};

@Injectable()
export class ProfileService {
  constructor(
    @Inject('DATABASE_CONNECTION') private dbProvider: any,
    private readonly appLogger: AppLogger,
  ) {}

  private get db() {
    return this.dbProvider.db;
  }

  private get Users() {
    return this.db.users;
  }

  private get RefreshTokens() {
    return this.db.refresh_tokens;
  }

  private parseBase64Avatar(avatar?: string): Buffer | undefined {
    if (!avatar) return undefined;
    const trimmed = avatar.trim();
    const matches = trimmed.match(/^data:image\/(png|jpe?g|webp);base64,(.+)$/i);
    const base64Data = matches ? matches[2] : trimmed;
    if (!base64Data || !/^[A-Za-z0-9+/=]+$/.test(base64Data)) return undefined;
    try {
      const buf = Buffer.from(base64Data, 'base64');
      return imageMime(buf) ? buf : undefined;
    } catch {
      return undefined;
    }
  }

  /** Job details for the Overview tab. Never fails the whole profile. */
  private async workOf(user: any, companyId: number) {
    const work: any = {
      designation: user.designation || null,
      department: user.department || null,
      manager: null,
      company: null,
      employee: null,
    };
    try {
      const [manager, company] = await Promise.all([
        user.reports_to
          ? this.Users.findOne({
              where: { id: user.reports_to, company_id: companyId },
              attributes: ['id', 'first_name', 'last_name', 'designation', 'email', 'phone'],
            })
          : null,
        this.db.companies?.findOne({ where: { id: companyId }, attributes: ['name'] }),
      ]);
      if (manager) {
        work.manager = {
          id: manager.id,
          name: [manager.first_name, manager.last_name].filter(Boolean).join(' '),
          designation: manager.designation || null,
          email: manager.email || null,
          phone: manager.phone || null,
        };
      }
      work.company = company?.name || null;
    } catch (err) {
      this.appLogger.forContext('ProfileService', 'workOf', {}).warn('Manager/company lookup failed', err);
    }
    // Employee record exists only once the HR tables are in (Attendance add-on).
    if (this.db.employee_profiles) {
      try {
        const ep = await this.db.employee_profiles.findOne({
          where: { user_id: user.id, company_id: companyId },
          include: [
            { model: this.db.attendance_offices, as: 'office', attributes: ['id', 'name'], required: false },
            {
              model: this.db.attendance_shifts,
              as: 'shift',
              attributes: ['id', 'name', 'shift_start', 'shift_end'],
              required: false,
            },
          ],
        });
        if (ep) {
          const e = ep.toJSON();
          work.employee = {
            employee_code: e.employee_code || null,
            employment_type: e.employment_type || null,
            joining_date: e.joining_date || null,
            probation_end: e.probation_end || null,
            exit_date: e.exit_date || null,
            office: e.office ? { id: e.office.id, name: e.office.name } : null,
            shift: e.shift
              ? {
                  id: e.shift.id,
                  name: e.shift.name,
                  start: String(e.shift.shift_start || '').slice(0, 5),
                  end: String(e.shift.shift_end || '').slice(0, 5),
                }
              : null,
          };
        }
      } catch (err) {
        this.appLogger.forContext('ProfileService', 'workOf', {}).warn('Employee record lookup failed', err);
      }
    }
    return work;
  }

  async getProfile(requester: ProfileRequester) {
    const log = this.appLogger.forContext('ProfileService', 'getProfile', {
      userId: requester.userId,
    });

    log.info('Fetching profile');

    let user: any;
    try {
      user = await this.Users.findOne({
        where: { id: requester.userId, company_id: requester.companyId, is_active: 1 },
        attributes: [...PROFILE_FIELDS, 'id', 'avatar'],
      });
    } catch (err) {
      log.error('DB error while fetching profile', err);
      throw new Error('DATABASE_ERROR');
    }

    if (!user) {
      log.warn('Profile not found');
      return { success: false, message: 'Profile not found' };
    }

    const json = user.toJSON();
    if (json.avatar && Buffer.isBuffer(json.avatar)) {
      const mime = imageMime(json.avatar) || 'image/png';
      json.avatar = `data:${mime};base64,${json.avatar.toString('base64')}`;
    }
    json.work = await this.workOf(json, requester.companyId);

    return { success: true, message: 'Profile fetched successfully', data: json };
  }

  async updateProfile(data: UpdateProfileDto, requester: ProfileRequester) {
    const log = this.appLogger.forContext('ProfileService', 'updateProfile', {
      userId: requester.userId,
    });

    log.info('Update profile attempt started');

    // Check every sent field first; nothing is saved if any one is wrong.
    const changes: Record<string, any> = {};
    const errors: string[] = [];
    for (const key of Object.keys(PROFILE_TEXT_LIMITS)) {
      if ((data as any)[key] === undefined) continue;
      const r = cleanField(key, (data as any)[key]);
      if ('error' in r) errors.push(r.error);
      else changes[key] = r.value;
    }
    if (data.date_of_birth !== undefined) {
      const r = cleanBirthDate(data.date_of_birth, todayInIndia());
      if ('error' in r) errors.push(r.error);
      else changes.date_of_birth = r.value;
    }
    if (data.avatar !== undefined) {
      if (data.avatar === null || data.avatar === '') {
        changes.avatar = null;
      } else {
        const parsed = this.parseBase64Avatar(data.avatar);
        if (!parsed) errors.push('That photo isn’t a PNG, JPG or WEBP image');
        else if (parsed.length > MAX_AVATAR_BYTES) errors.push('That photo is too big — please use one under 1 MB');
        else changes.avatar = parsed;
      }
    }
    if (errors.length) {
      log.warn(`Update rejected — ${errors.length} field(s) failed checks`);
      return { success: false, message: errors.join(' · '), errors };
    }
    if (!Object.keys(changes).length) {
      return { success: false, message: 'Nothing to save' };
    }

    const user = await this.Users.findOne({
      where: { id: requester.userId, company_id: requester.companyId, is_active: 1 },
    });

    if (!user) {
      log.warn('Update failed — profile not found');
      return { success: false, message: 'Profile not found' };
    }

    try {
      await user.update(changes);
    } catch (err) {
      log.error('DB error while updating profile', err);
      throw new Error('DATABASE_ERROR');
    }

    log.info(`Profile updated successfully (${Object.keys(changes).length} field(s))`);
    return this.getProfile(requester);
  }

  // ── Password ─────────────────────────────────────────────────────────────

  async changePassword(body: ChangePasswordDto, requester: ProfileRequester) {
    const log = this.appLogger.forContext('ProfileService', 'changePassword', {
      userId: requester.userId,
    });

    const now = Date.now();
    const tries = pwTries.get(requester.userId);
    if (tries && now - tries.since < PW_WINDOW_MS && tries.count >= PW_MAX_TRIES) {
      const mins = Math.ceil((PW_WINDOW_MS - (now - tries.since)) / 60000);
      log.warn('Password change blocked — too many wrong tries');
      return { success: false, message: `Too many wrong tries. Please wait ${mins} min and try again.` };
    }

    const problem = passwordProblem(body.new_password);
    if (problem) return { success: false, message: `New password: ${problem}` };
    if (body.new_password === body.current_password) {
      return { success: false, message: 'The new password must be different from the current one' };
    }

    const user = await this.Users.findOne({
      where: { id: requester.userId, company_id: requester.companyId, is_active: 1 },
      attributes: ['id', 'password', 'email', 'first_name'],
    });
    if (!user) return { success: false, message: 'Profile not found' };

    let ok = false;
    try {
      ok = !!user.password && (await bcrypt.compare(String(body.current_password || ''), user.password));
    } catch (err) {
      log.error('bcrypt comparison error', err);
    }
    if (!ok) {
      const fresh = !tries || now - tries.since >= PW_WINDOW_MS;
      pwTries.set(requester.userId, { count: fresh ? 1 : tries.count + 1, since: fresh ? now : tries.since });
      log.warn('Password change rejected — current password wrong');
      return { success: false, message: 'Your current password is wrong' };
    }
    pwTries.delete(requester.userId);

    const local = String(user.email || '').split('@')[0].toLowerCase();
    if (local.length >= 4 && body.new_password.toLowerCase().includes(local)) {
      return { success: false, message: 'New password: don’t put your email name in it' };
    }

    const hash = await bcrypt.hash(body.new_password, 10);
    await user.update({ password: hash });

    let ended = 0;
    if (body.sign_out_others !== false) {
      ended = await this.endSessions(requester, 'others');
    }
    log.info(`Password changed; ${ended} other session(s) ended`);
    return {
      success: true,
      message: ended ? `Password changed. Logged out of ${ended} other device${ended === 1 ? '' : 's'}.` : 'Password changed',
      data: { ended },
    };
  }

  // ── Signed-in devices ────────────────────────────────────────────────────
  // A device = one live refresh-token chain (each refresh swaps the row, so
  // created_at ≈ "last active", within the 15-minute access-token life).
  // Ending a session moves its expiry into the past rather than marking it
  // revoked: a revoked token shown again counts as theft and would log the
  // person out everywhere, this device included.

  async sessions(requester: ProfileRequester) {
    const rows = await this.RefreshTokens.findAll({
      where: { user_id: requester.userId, revoked_at: null, expires_at: { [Op.gt]: new Date() } },
      attributes: ['id', 'token_hash', 'created_at', 'expires_at'],
      order: [['created_at', 'DESC']],
      limit: 50,
    });
    const mine = requester.refreshToken ? hashToken(requester.refreshToken) : null;
    const list = rows.map((r: any) => ({
      id: r.id,
      last_active: r.created_at,
      expires_at: r.expires_at,
      current: !!mine && r.token_hash === mine,
    }));
    list.sort((a: any, b: any) => Number(b.current) - Number(a.current));
    return { success: true, message: 'Signed-in devices', data: { sessions: list, known_current: list.some((s: any) => s.current) } };
  }

  private async endSessions(requester: ProfileRequester, which: 'others' | number): Promise<number> {
    const mine = requester.refreshToken ? hashToken(requester.refreshToken) : null;
    const where: any = { user_id: requester.userId, revoked_at: null, expires_at: { [Op.gt]: new Date() } };
    if (which === 'others') {
      if (!mine) return 0;
      where.token_hash = { [Op.ne]: mine };
    } else {
      where.id = which;
      if (mine) where.token_hash = { [Op.ne]: mine };
    }
    const [count] = await this.RefreshTokens.update({ expires_at: new Date(Date.now() - 1000) }, { where });
    return Number(count) || 0;
  }

  async endSession(id: number, requester: ProfileRequester) {
    if (!Number.isFinite(id) || id <= 0) return { success: false, message: 'Unknown device' };
    const n = await this.endSessions(requester, id);
    if (!n) return { success: false, message: 'That device is already logged out (or it is this one — use Log out instead)' };
    return { success: true, message: 'Device logged out. It stops working within 15 minutes.', data: { ended: n } };
  }

  async endOtherSessions(requester: ProfileRequester) {
    if (!requester.refreshToken) {
      return { success: false, message: 'Couldn’t tell which device this is — please log out and in again, then retry' };
    }
    const n = await this.endSessions(requester, 'others');
    return {
      success: true,
      message: n ? `Logged out of ${n} other device${n === 1 ? '' : 's'}. They stop working within 15 minutes.` : 'No other devices were signed in',
      data: { ended: n },
    };
  }
}
