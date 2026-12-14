import { Injectable } from '@nestjs/common';
import { Op } from 'sequelize';
import { AppLogger } from '../../../common/logger/logger.service';
import {
  AUTO_PUNCH_OUT_MARKER,
  toZonedDateString,
  zonedDateTimeToUtc,
} from '../attendance/attendance-status.util';
import { HrDataService, type ApproverContext, type HrRequester } from './hr-data.service';
import { CorrectionDto } from './dto/hr.dto';
import {
  addDays,
  canApprove,
  canCancelOwnLeave,
  canRevokeLeave,
  checkBalance,
  checkCorrection,
  formatDistance,
} from './hr.rules';

type Result<T = any> = { success: true; message: string; data: T } | { success: false; message: string; status?: number };
const ok = <T>(message: string, data: T): Result<T> => ({ success: true, message, data });
const fail = (message: string, status = 400): Result => ({ success: false, message, status });

export type Decision = 'approve' | 'reject';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const dayLabel = (d: string) => `${Number(d.slice(8, 10))} ${MONTHS[Number(d.slice(5, 7)) - 1]}`;
export const rangeLabel = (from: string, to: string) => {
  const f = String(from).slice(0, 10);
  const t = String(to).slice(0, 10);
  if (f === t) return dayLabel(f);
  if (f.slice(0, 7) === t.slice(0, 7)) return `${Number(f.slice(8, 10))}–${dayLabel(t)}`;
  return `${dayLabel(f)} – ${dayLabel(t)}`;
};
const daysLabel = (n: number) => `${n} day${n === 1 ? '' : 's'}`;
const ymd = (v: any) => (v ? String(v instanceof Date ? v.toISOString() : v).slice(0, 10) : null);

/**
 * The manager's side of attendance: one inbox for leave, punch fixes and
 * Remote days, and the decisions on them. Every decision is checked with
 * canApprove (the person's manager chain, an Admin, or HR when nobody is set).
 * Also the employee's own punch-fix requests and leave cancelling.
 */
@Injectable()
export class ApprovalsService {
  constructor(
    private readonly hr: HrDataService,
    private readonly appLogger: AppLogger,
  ) {}

  private get db() {
    return this.hr.db;
  }

  private verdict(ctx: ApproverContext, userId: number) {
    const p = ctx.byId.get(Number(userId));
    if (!p) return { ok: false as const, reason: 'This person is not in your company' };
    const manager = p.reports_to ? ctx.byId.get(p.reports_to)?.name : null;
    return canApprove(ctx, { id: p.id, reports_to: p.reports_to }, ctx.below, manager);
  }

  private person(ctx: { byId: Map<number, any> }, userId: number) {
    const p = ctx.byId.get(Number(userId));
    return { user_id: Number(userId), name: p?.name ?? 'Someone', designation: p?.designation ?? null, department: p?.department ?? null };
  }

  private async today(companyId: number) {
    const s = await this.hr.settings(companyId);
    return { today: toZonedDateString(new Date(), s.timezone), settings: s };
  }

  // ── Inbox ─────────────────────────────────────────────────────────────────

  async inbox(r: HrRequester) {
    const ctx = await this.hr.approver(r);
    const { today, settings } = await this.today(r.companyId);
    const mine = (uid: number) => this.verdict(ctx, uid).ok;
    const since = addDays(today, -30);
    const twoWeeksAgo = new Date(Date.now() - 14 * 86400_000);

    const [pending, approved, corrections, remote, types, offices, decidedLeave, decidedFix, decidedRemote] = await Promise.all([
      this.db.leave_requests.findAll({ where: { company_id: r.companyId, status: 'pending' }, order: [['from_date', 'ASC']] }),
      this.db.leave_requests.findAll({
        where: { company_id: r.companyId, status: 'approved', to_date: { [Op.gte]: since } },
        order: [['from_date', 'ASC']],
      }),
      this.db.attendance_corrections.findAll({ where: { company_id: r.companyId, status: 'pending' }, order: [['work_date', 'ASC']] }),
      this.db.attendance.findAll({
        where: { company_id: r.companyId, work_mode: 'REMOTE', remote_status: 'pending' },
        order: [['work_date', 'ASC']],
      }),
      this.hr.leaveTypes(r.companyId),
      this.hr.offices(r.companyId, false),
      this.db.leave_requests.findAll({
        where: {
          company_id: r.companyId,
          [Op.or]: [
            { reviewed_by: r.userId, reviewed_at: { [Op.gte]: twoWeeksAgo } },
            { cancelled_by: r.userId, cancelled_at: { [Op.gte]: twoWeeksAgo }, status: 'revoked' },
          ],
        },
        order: [['updated_at', 'DESC']],
        limit: 30,
      }),
      this.db.attendance_corrections.findAll({
        where: { company_id: r.companyId, reviewed_by: r.userId, reviewed_at: { [Op.gte]: twoWeeksAgo } },
        order: [['reviewed_at', 'DESC']],
        limit: 30,
      }),
      this.db.attendance.findAll({
        where: { company_id: r.companyId, reviewed_by: r.userId, reviewed_at: { [Op.gte]: twoWeeksAgo } },
        order: [['reviewed_at', 'DESC']],
        limit: 30,
      }),
    ]);

    const typeById = new Map<number, (typeof types)[number]>(types.map((t) => [t.id, t]));
    const officeName = new Map<number, string>(offices.map((o) => [o.id, o.name]));
    const myPending = pending.filter((l: any) => mine(l.user_id));

    // Balances for the people whose typed leave is waiting (per year).
    const balances = new Map<string, any>();
    const years = [...new Set(myPending.filter((l: any) => l.leave_type_id).map((l: any) => Number(String(l.from_date).slice(0, 4))))];
    for (const y of years) {
      const ids = myPending.filter((l: any) => l.leave_type_id && String(l.from_date).startsWith(String(y))).map((l: any) => Number(l.user_id));
      const map = await this.hr.balancesFor(r.companyId, ids, y as number, types);
      map.forEach((rows, uid) => rows.forEach((b) => balances.set(`${uid}:${y}:${b.leave_type_id}`, b)));
    }

    // Who else in the same team is off on those days.
    const active = [...pending, ...approved];
    const clashesFor = (l: any) => {
      const me = ctx.byId.get(Number(l.user_id));
      const names = new Set<string>();
      for (const o of active) {
        if (Number(o.id) === Number(l.id) || Number(o.user_id) === Number(l.user_id)) continue;
        if (ymd(o.from_date)! > ymd(l.to_date)! || ymd(o.to_date)! < ymd(l.from_date)!) continue;
        const other = ctx.byId.get(Number(o.user_id));
        if (other && me && other.reports_to === me.reports_to) names.add(other.name);
      }
      return [...names];
    };

    const leaveView = (l: any) => {
      const type = l.leave_type_id ? typeById.get(Number(l.leave_type_id)) ?? null : null;
      return {
        id: Number(l.id),
        ...this.person(ctx, l.user_id),
        from_date: ymd(l.from_date),
        to_date: ymd(l.to_date),
        days: l.days === null || l.days === undefined ? null : Number(l.days),
        leave_type: l.leave_type,
        half_day_period: l.half_day_period ?? null,
        type: type ? { id: type.id, name: type.name, color: type.color, is_paid: type.is_paid } : null,
        reason: l.reason,
        status: l.status,
        created_at: l.created_at,
      };
    };

    const leave = myPending.map((l: any) => ({
      ...leaveView(l),
      balance: l.leave_type_id ? balances.get(`${Number(l.user_id)}:${String(l.from_date).slice(0, 4)}:${Number(l.leave_type_id)}`) ?? null : null,
      clashes: clashesFor(l),
    }));

    const fixes = corrections
      .filter((c: any) => mine(c.user_id))
      .map((c: any) => ({
        id: Number(c.id),
        ...this.person(ctx, c.user_id),
        work_date: ymd(c.work_date),
        punch_in: c.punch_in,
        punch_out: c.punch_out,
        old_punch_in: c.old_punch_in,
        old_punch_out: c.old_punch_out,
        reason: c.reason,
        created_at: c.created_at,
      }));

    // Old punch times for fixes (what the day looks like now).
    if (fixes.length) {
      const rows = await this.db.attendance.findAll({
        where: {
          company_id: r.companyId,
          [Op.or]: fixes.map((f: any) => ({ user_id: f.user_id, work_date: f.work_date })),
        },
        attributes: ['user_id', 'work_date', 'punch_in', 'punch_out', 'notes'],
        order: [['punch_in', 'ASC']],
      });
      for (const f of fixes) {
        const now = rows.find((a: any) => Number(a.user_id) === f.user_id && ymd(a.work_date) === f.work_date);
        f.old_punch_in = now?.punch_in ?? null;
        f.old_punch_out = now?.punch_out ?? null;
        (f as any).auto_closed = !!now?.notes && String(now.notes).includes(AUTO_PUNCH_OUT_MARKER);
      }
    }

    const remoteView = (a: any) => ({
      id: Number(a.id),
      ...this.person(ctx, a.user_id),
      work_date: ymd(a.work_date),
      punch_in: a.punch_in,
      punch_out: a.punch_out,
      distance_m: a.distance_m === null || a.distance_m === undefined ? null : Number(a.distance_m),
      distance_label: a.distance_m === null || a.distance_m === undefined ? 'location unknown' : formatDistance(Number(a.distance_m)),
      office_name: a.office_id ? officeName.get(Number(a.office_id)) ?? null : null,
      accuracy_m: a.punch_in_accuracy_m ?? null,
      lat: a.punch_in_lat === null ? null : Number(a.punch_in_lat),
      lng: a.punch_in_lng === null ? null : Number(a.punch_in_lng),
      remote_reason: a.remote_reason ?? null,
      remote_status: a.remote_status,
    });
    const remoteDays = remote.filter((a: any) => mine(a.user_id)).map(remoteView);

    const approvedLeave = approved.filter((l: any) => mine(l.user_id) && Number(l.user_id) !== r.userId).map(leaveView);

    const history = [
      ...decidedLeave.map((l: any) => ({
        kind: 'leave',
        id: Number(l.id),
        ...this.person(ctx, l.user_id),
        status: l.status,
        when: l.status === 'revoked' ? l.cancelled_at : l.reviewed_at,
        summary: `${l.leave_type_id ? typeById.get(Number(l.leave_type_id))?.name ?? 'Leave' : 'Leave'} · ${rangeLabel(l.from_date, l.to_date)}`,
        note: l.status === 'revoked' ? l.cancel_note : l.review_note,
      })),
      ...decidedFix.map((c: any) => ({
        kind: 'fix',
        id: Number(c.id),
        ...this.person(ctx, c.user_id),
        status: c.status,
        when: c.reviewed_at,
        summary: `Punch fix · ${dayLabel(ymd(c.work_date)!)}`,
        note: c.review_note,
      })),
      ...decidedRemote.map((a: any) => ({
        kind: 'remote',
        id: Number(a.id),
        ...this.person(ctx, a.user_id),
        status: a.remote_status,
        when: a.reviewed_at,
        summary: `Remote day · ${dayLabel(ymd(a.work_date)!)}`,
        note: a.review_note,
      })),
    ]
      .sort((a, b) => new Date(b.when).getTime() - new Date(a.when).getTime())
      .slice(0, 30);

    return ok('Approvals fetched', {
      today,
      timezone: settings.timezone,
      scope: {
        admin: ctx.admin,
        manages_attendance: ctx.managesAttendance,
        team_size: ctx.below.size,
        can_approve: ctx.admin || ctx.managesAttendance || ctx.below.size > 0,
      },
      counts: { leave: leave.length, fixes: fixes.length, remote: remoteDays.length, total: leave.length + fixes.length + remoteDays.length },
      leave,
      fixes,
      remote: remoteDays,
      approved_leave: approvedLeave,
      history,
    });
  }

  // ── Leave decisions ───────────────────────────────────────────────────────

  async decideLeave(id: number, action: Decision | 'revoke', note: string | undefined, r: HrRequester) {
    const ctx = await this.hr.approver(r);
    const leave = await this.db.leave_requests.findOne({ where: { id, company_id: r.companyId } });
    if (!leave) return fail(`Leave request with id ${id} not found`, 404);
    const v = this.verdict(ctx, leave.user_id);
    if (!v.ok) return fail(v.reason, 403);

    const days = leave.days === null || leave.days === undefined ? null : Number(leave.days);
    const range = rangeLabel(leave.from_date, leave.to_date);
    const cleanNote = note?.trim() || null;

    if (action === 'revoke') {
      const can = canRevokeLeave(leave);
      if (!can.ok) return fail(can.reason);
      if (!cleanNote || cleanNote.length < 3) return fail('Add a short note so they know why the leave was revoked');
      await leave.update({ status: 'revoked', cancelled_by: r.userId, cancelled_at: new Date(), cancel_note: cleanNote, updated_at: new Date() });
      await this.hr.notifyEmployee(r.companyId, leave.user_id, r.userId, {
        type: 'leave_revoked',
        title: `Your leave (${range}) was revoked`,
        body: `${days !== null ? `${daysLabel(days)} back in your balance. ` : ''}${cleanNote}`,
        entityType: 'leave_request',
        entityId: Number(leave.id),
      });
      return ok('Leave revoked — the days are back in their balance', { id, status: 'revoked' });
    }

    if (leave.status !== 'pending') return fail(`Leave request is already ${leave.status}`);

    if (action === 'approve' && leave.leave_type_id && days !== null) {
      const year = Number(String(leave.from_date).slice(0, 4));
      const rows = (await this.hr.balancesFor(r.companyId, [leave.user_id], year)).get(Number(leave.user_id)) ?? [];
      const bal = checkBalance(rows.find((b) => b.leave_type_id === Number(leave.leave_type_id)), days, days);
      if (!bal.ok) return fail(`Can't approve: ${bal.reason}`);
    }

    const status = action === 'approve' ? 'approved' : 'rejected';
    await leave.update({ status, reviewed_by: r.userId, reviewed_at: new Date(), review_note: cleanNote, updated_at: new Date() });
    await this.hr.notifyEmployee(r.companyId, leave.user_id, r.userId, {
      type: `leave_${status}`,
      title: `Your leave (${range}) was ${status}`,
      body: cleanNote,
      entityType: 'leave_request',
      entityId: Number(leave.id),
    });
    return ok(action === 'approve' ? 'Leave approved' : 'Leave rejected', { id, status });
  }

  /** The employee cancels their own leave (waiting, or approved and not started). */
  async cancelOwnLeave(id: number, r: HrRequester) {
    const leave = await this.db.leave_requests.findOne({ where: { id, company_id: r.companyId, user_id: r.userId } });
    if (!leave) return fail(`Leave request with id ${id} not found`, 404);
    const { today } = await this.today(r.companyId);
    const can = canCancelOwnLeave({ status: leave.status, from_date: ymd(leave.from_date)! }, today);
    if (!can.ok) return fail(can.reason);
    const wasApproved = leave.status === 'approved';
    await leave.update({ status: 'cancelled', cancelled_by: r.userId, cancelled_at: new Date(), updated_at: new Date() });
    if (wasApproved) {
      const { byId } = await this.hr.people(r.companyId);
      await this.hr.notifyApprovers(r.companyId, r.userId, {
        type: 'leave_cancelled',
        title: `${byId.get(r.userId)?.name ?? 'Someone'} cancelled their approved leave (${rangeLabel(leave.from_date, leave.to_date)})`,
        entityType: 'leave_request',
        entityId: Number(leave.id),
      });
    }
    return ok('Leave cancelled', { id, status: 'cancelled' });
  }

  // ── Punch fixes ───────────────────────────────────────────────────────────

  async requestCorrection(body: CorrectionDto, r: HrRequester) {
    const [{ today, settings }, profile, user] = await Promise.all([
      this.today(r.companyId),
      this.hr.profileOf(r.userId, r.companyId),
      this.db.users.findOne({ where: { id: r.userId, company_id: r.companyId }, attributes: ['id', 'first_name', 'last_name', 'email', 'created_at'] }),
    ]);
    const workDate = String(body.work_date).slice(0, 10);
    const joinDate = profile?.joining_date ? String(profile.joining_date).slice(0, 10) : null;
    const check = checkCorrection({ work_date: workDate, in_time: body.in_time, out_time: body.out_time, today, joinDate });
    if (!check.ok) return fail(check.reason);

    const waiting = await this.db.attendance_corrections.findOne({
      where: { company_id: r.companyId, user_id: r.userId, work_date: workDate, status: 'pending' },
    });
    if (waiting) return fail('You already asked to fix this day — wait for your manager, or cancel that request first');

    const punchIn = zonedDateTimeToUtc(workDate, `${body.in_time}:00`, settings.timezone);
    const punchOut = zonedDateTimeToUtc(workDate, `${body.out_time}:00`, settings.timezone);
    if (punchOut.getTime() > Date.now()) return fail("Punch-out can't be in the future");

    const existing = await this.db.attendance.findOne({
      where: { company_id: r.companyId, user_id: r.userId, work_date: workDate },
      order: [['punch_in', 'ASC']],
    });
    const row = await this.db.attendance_corrections.create({
      company_id: r.companyId,
      user_id: r.userId,
      work_date: workDate,
      punch_in: punchIn,
      punch_out: punchOut,
      reason: body.reason.trim(),
      status: 'pending',
      attendance_id: existing?.id ?? null,
      old_punch_in: existing?.punch_in ?? null,
      old_punch_out: existing?.punch_out ?? null,
    });
    const name = user ? [user.first_name, user.last_name].filter(Boolean).join(' ') || user.email : 'Someone';
    await this.hr.notifyApprovers(r.companyId, r.userId, {
      type: 'correction_requested',
      title: `${name} asked to fix their punch on ${dayLabel(workDate)}`,
      body: `${body.in_time} – ${body.out_time} · ${body.reason.trim()}`,
      entityType: 'attendance_correction',
      entityId: Number(row.id),
    });
    return ok('Sent to your manager', { id: Number(row.id) });
  }

  async myCorrections(r: HrRequester) {
    const rows = await this.db.attendance_corrections.findAll({
      where: { company_id: r.companyId, user_id: r.userId },
      include: [{ model: this.db.users, as: 'reviewer', attributes: ['id', 'first_name', 'last_name'], required: false }],
      order: [['created_at', 'DESC']],
      limit: 50,
    });
    return ok(
      'Punch fixes fetched',
      rows.map((c: any) => ({
        id: Number(c.id),
        work_date: ymd(c.work_date),
        punch_in: c.punch_in,
        punch_out: c.punch_out,
        reason: c.reason,
        status: c.status,
        review_note: c.review_note,
        reviewed_at: c.reviewed_at,
        reviewer: c.reviewer ? [c.reviewer.first_name, c.reviewer.last_name].filter(Boolean).join(' ') : null,
        created_at: c.created_at,
      })),
    );
  }

  async cancelCorrection(id: number, r: HrRequester) {
    const row = await this.db.attendance_corrections.findOne({ where: { id, company_id: r.companyId, user_id: r.userId } });
    if (!row) return fail('Request not found', 404);
    if (row.status !== 'pending') return fail(`This request is already ${row.status}`);
    await row.update({ status: 'cancelled', updated_at: new Date() });
    return ok('Request cancelled', { id, status: 'cancelled' });
  }

  async decideCorrection(id: number, action: Decision, note: string | undefined, r: HrRequester) {
    const ctx = await this.hr.approver(r);
    const row = await this.db.attendance_corrections.findOne({ where: { id, company_id: r.companyId } });
    if (!row) return fail('Request not found', 404);
    const v = this.verdict(ctx, row.user_id);
    if (!v.ok) return fail(v.reason, 403);
    if (row.status !== 'pending') return fail(`This request is already ${row.status}`);
    const workDate = ymd(row.work_date)!;
    const cleanNote = note?.trim() || null;

    let attendanceId: number | null = row.attendance_id ? Number(row.attendance_id) : null;
    let old: { in: any; out: any } = { in: null, out: null };
    if (action === 'approve') {
      const punchIn = new Date(row.punch_in);
      const punchOut = row.punch_out ? new Date(row.punch_out) : null;
      const total = punchOut ? Math.max(0, Math.round((punchOut.getTime() - punchIn.getTime()) / 60000)) : null;
      const att = await this.db.attendance.findOne({
        where: { company_id: r.companyId, user_id: row.user_id, work_date: workDate },
        order: [['punch_in', 'ASC']],
      });
      const fixedNote = `Punch fixed (approved by ${ctx.byId.get(r.userId)?.name ?? 'manager'})`;
      if (att) {
        old = { in: att.punch_in, out: att.punch_out };
        const kept = String(att.notes ?? '')
          .split(' | ')
          .filter((part) => part && !part.includes(AUTO_PUNCH_OUT_MARKER) && !part.startsWith('Punch fixed'));
        await att.update({
          punch_in: punchIn,
          punch_out: punchOut,
          total_minutes: total,
          notes: [...kept, fixedNote].join(' | ').slice(0, 255),
          ...(att.work_mode === 'REMOTE' && ['pending', 'rejected'].includes(att.remote_status)
            ? { remote_status: 'approved', reviewed_by: r.userId, reviewed_at: new Date() }
            : {}),
          updated_at: new Date(),
        });
        attendanceId = Number(att.id);
      } else {
        const created = await this.db.attendance.create({
          company_id: r.companyId,
          user_id: row.user_id,
          work_date: workDate,
          punch_in: punchIn,
          punch_out: punchOut,
          total_minutes: total,
          notes: fixedNote.slice(0, 255),
        });
        attendanceId = Number(created.id);
      }
    }

    const status = action === 'approve' ? 'approved' : 'rejected';
    await row.update({
      status,
      attendance_id: attendanceId,
      ...(action === 'approve' ? { old_punch_in: old.in, old_punch_out: old.out } : {}),
      reviewed_by: r.userId,
      reviewed_at: new Date(),
      review_note: cleanNote,
      updated_at: new Date(),
    });
    await this.hr.notifyEmployee(r.companyId, row.user_id, r.userId, {
      type: `correction_${status}`,
      title: `Your punch fix for ${dayLabel(workDate)} was ${status}`,
      body: cleanNote,
      entityType: 'attendance_correction',
      entityId: Number(row.id),
    });
    return ok(action === 'approve' ? 'Punch fixed' : 'Request rejected', { id, status });
  }

  // ── Remote days ───────────────────────────────────────────────────────────

  async decideRemote(attendanceId: number, action: Decision, note: string | undefined, r: HrRequester) {
    const ctx = await this.hr.approver(r);
    const att = await this.db.attendance.findOne({ where: { id: attendanceId, company_id: r.companyId } });
    if (!att || att.work_mode !== 'REMOTE') return fail('Remote day not found', 404);
    const v = this.verdict(ctx, att.user_id);
    if (!v.ok) return fail(v.reason, 403);
    if (att.remote_status !== 'pending') return fail(`This Remote day is already ${att.remote_status ?? 'decided'}`);
    const status = action === 'approve' ? 'approved' : 'rejected';
    const cleanNote = note?.trim() || null;
    await att.update({ remote_status: status, reviewed_by: r.userId, reviewed_at: new Date(), review_note: cleanNote, updated_at: new Date() });
    await this.hr.notifyEmployee(r.companyId, att.user_id, r.userId, {
      type: `remote_${status}`,
      title: `Your Remote day on ${dayLabel(ymd(att.work_date)!)} was ${status}`,
      body: action === 'reject' ? `${cleanNote ? `${cleanNote} · ` : ''}That day won't count as worked.` : cleanNote,
      entityType: 'attendance',
      entityId: Number(att.id),
    });
    return ok(action === 'approve' ? 'Remote day approved' : 'Remote day rejected', { id: attendanceId, status });
  }
}
