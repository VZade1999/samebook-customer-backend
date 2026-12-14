import { Inject, Injectable } from '@nestjs/common';
import { Op } from 'sequelize';
import { AppLogger } from '../../../common/logger/logger.service';
import { toZonedDateString } from '../attendance/attendance-status.util';
import { HrDataService } from '../hr/hr-data.service';
import { rangeLabel } from '../hr/approvals.service';
import {
  canApprove,
  canCancelOwnLeave,
  checkBalance,
  checkLeaveShape,
  countLeaveDays,
  findOverlap,
} from '../hr/hr.rules';
import { CreateLeaveDto } from './dto/createLeave.dto';

export interface LeaveRequester {
  userId: number;
  companyId: number;
}

const MIN_WORDS = 4;
const ymd = (v: any) => (v ? String(v instanceof Date ? v.toISOString() : v).slice(0, 10) : null);
const fullName = (u: any) => (u ? [u.first_name, u.last_name].filter(Boolean).join(' ') || u.email : null);

@Injectable()
export class LeaveService {
  constructor(
    @Inject('DATABASE_CONNECTION') private dbProvider: any,
    private readonly appLogger: AppLogger,
    private readonly hr: HrDataService,
  ) {}

  private get LeaveRequests() {
    return this.dbProvider.db.leave_requests;
  }

  private get Users() {
    return this.dbProvider.db.users;
  }

  /**
   * Checks, in order: reason, dates, leave type (required once the company
   * has types), working days (weekly offs of their shift + holidays are free),
   * clash with their own waiting/approved leave, and the yearly balance.
   * Then tells their manager (or the Admins).
   */
  async requestLeave(data: CreateLeaveDto, requester: LeaveRequester) {
    const log = this.appLogger.forContext('LeaveService', 'requestLeave', {
      userId: requester.userId,
    });

    const wordCount = data.reason.trim().split(/\s+/).filter(Boolean).length;
    if (wordCount < MIN_WORDS) {
      log.warn('Leave request rejected — reason too short');
      return { success: false, message: `Reason must be at least ${MIN_WORDS} words` };
    }

    const from = String(data.from_date).slice(0, 10);
    const to = String(data.to_date).slice(0, 10);
    const leaveType = data.leave_type ?? 'FULL_DAY';
    const halfDay = leaveType === 'HALF_DAY';
    const shape = checkLeaveShape({ from_date: from, to_date: to, halfDay });
    if (!shape.ok) {
      log.warn(`Leave request rejected — ${shape.reason}`);
      return { success: false, message: shape.reason };
    }

    const [types, profile, base, shifts, user] = await Promise.all([
      this.hr.leaveTypes(requester.companyId, true),
      this.hr.profileOf(requester.userId, requester.companyId),
      this.hr.settings(requester.companyId),
      this.hr.shifts(requester.companyId),
      this.Users.findOne({ where: { id: requester.userId, company_id: requester.companyId }, attributes: ['id', 'first_name', 'last_name', 'email'] }),
    ]);

    const typeId = data.leave_type_id ? Number(data.leave_type_id) : null;
    if (types.length && !typeId) return { success: false, message: 'Pick a leave type' };
    const type = typeId ? types.find((t) => t.id === typeId) : null;
    if (typeId && !type) return { success: false, message: "Pick one of your company's leave types" };

    const settings = HrDataService.settingsFor(base, profile, new Map(shifts.map((s) => [s.id, s])));
    const holidays = await this.hr.holidaySet(requester.companyId, from, to);
    const days = countLeaveDays({ from, to, halfDay, weeklyOffs: settings.weekly_offs, holidays });
    if (days === 0) {
      return { success: false, message: 'Those dates are all weekly offs or holidays — no leave needed' };
    }

    const existing = await this.LeaveRequests.findAll({
      where: {
        user_id: requester.userId,
        company_id: requester.companyId,
        status: { [Op.in]: ['pending', 'approved'] },
        from_date: { [Op.lte]: to },
        to_date: { [Op.gte]: from },
      },
    });
    const clash = findOverlap(
      existing.map((l: any) => ({ id: Number(l.id), from_date: ymd(l.from_date)!, to_date: ymd(l.to_date)!, status: l.status, leave_type: l.leave_type, half_day_period: l.half_day_period })),
      from,
      to,
      halfDay,
      data.half_day_period ?? null,
    );
    if (clash) {
      return {
        success: false,
        message: `You already have ${clash.status === 'pending' ? 'a waiting' : 'an approved'} leave on ${rangeLabel(clash.from_date, clash.to_date)}`,
      };
    }

    if (type) {
      const year = Number(from.slice(0, 4));
      const rows = (await this.hr.balancesFor(requester.companyId, [requester.userId], year, types)).get(Number(requester.userId)) ?? [];
      const bal = checkBalance(rows.find((b) => b.leave_type_id === type.id), days);
      if (!bal.ok) return { success: false, message: bal.reason };
    }

    let record: any;
    try {
      record = await this.LeaveRequests.create({
        user_id: requester.userId,
        company_id: requester.companyId,
        from_date: from,
        to_date: to,
        leave_type: leaveType,
        half_day_period: halfDay ? data.half_day_period : null,
        leave_type_id: type?.id ?? null,
        days,
        reason: data.reason.trim(),
        status: 'pending',
      });
    } catch (err) {
      log.error('DB error while requesting leave', err);
      throw new Error('DATABASE_ERROR');
    }

    const what = type?.name ?? (halfDay ? 'half-day leave' : 'leave');
    await this.hr.notifyApprovers(requester.companyId, requester.userId, {
      type: 'leave_requested',
      title: `${fullName(user) ?? 'Someone'} asked for ${what}: ${rangeLabel(from, to)} (${days} day${days === 1 ? '' : 's'})`,
      body: data.reason.trim(),
      entityType: 'leave_request',
      entityId: Number(record.id),
    });
    log.info('Leave requested successfully');
    return { success: true, message: 'Leave requested — sent to your manager', data: record };
  }

  async getMyLeaves(requester: LeaveRequester) {
    const log = this.appLogger.forContext('LeaveService', 'getMyLeaves', {
      userId: requester.userId,
    });

    try {
      const [rows, settings] = await Promise.all([
        this.LeaveRequests.findAll({
          where: { user_id: requester.userId, company_id: requester.companyId },
          include: [
            { model: this.dbProvider.db.leave_types, as: 'type', attributes: ['id', 'name', 'color', 'is_paid'], required: false },
            { model: this.Users, as: 'reviewer', attributes: ['id', 'first_name', 'last_name'], required: false },
          ],
          order: [['created_at', 'DESC']],
        }),
        this.hr.settings(requester.companyId),
      ]);
      const today = toZonedDateString(new Date(), settings.timezone);
      const data = rows.map((r: any) => {
        const plain = r.get({ plain: true });
        return {
          ...plain,
          days: plain.days === null || plain.days === undefined ? null : Number(plain.days),
          reviewer_name: fullName(plain.reviewer),
          can_cancel: canCancelOwnLeave({ status: plain.status, from_date: ymd(plain.from_date)! }, today).ok,
        };
      });
      return { success: true, message: 'Leave requests fetched', data };
    } catch (err) {
      log.error('DB error while fetching leave requests', err);
      throw new Error('DATABASE_ERROR');
    }
  }

  /** My balances for a year (defaults to this year). */
  async getBalance(yearParam: string | undefined, requester: LeaveRequester) {
    const settings = await this.hr.settings(requester.companyId);
    const thisYear = Number(toZonedDateString(new Date(), settings.timezone).slice(0, 4));
    const year = /^\d{4}$/.test(String(yearParam ?? '')) ? Number(yearParam) : thisYear;
    const types = await this.hr.leaveTypes(requester.companyId, true);
    const rows = (await this.hr.balancesFor(requester.companyId, [requester.userId], year, types)).get(Number(requester.userId)) ?? [];
    return {
      success: true,
      message: 'Leave balance fetched',
      data: { year, balances: rows, types: types.map((t) => ({ id: t.id, name: t.name, color: t.color, is_paid: t.is_paid, yearly_days: t.yearly_days })) },
    };
  }

  /** HR's company-wide list; `can_review` says whether this person may decide each one. */
  async getTeamLeaves(status: string | undefined, requester: LeaveRequester) {
    const log = this.appLogger.forContext('LeaveService', 'getTeamLeaves', {
      companyId: requester.companyId,
    });

    try {
      const [rows, ctx] = await Promise.all([
        this.LeaveRequests.findAll({
          where: {
            company_id: requester.companyId,
            ...(status && { status }),
          },
          include: [
            { model: this.Users, as: 'user', attributes: ['id', 'first_name', 'last_name', 'email'] },
            { model: this.Users, as: 'reviewer', attributes: ['id', 'first_name', 'last_name'], required: false },
            { model: this.dbProvider.db.leave_types, as: 'type', attributes: ['id', 'name', 'color', 'is_paid'], required: false },
          ],
          order: [['created_at', 'DESC']],
        }),
        this.hr.approver(requester),
      ]);
      const data = rows.map((r: any) => {
        const plain = r.get({ plain: true });
        const person = ctx.byId.get(Number(plain.user_id));
        const verdict = person
          ? canApprove(ctx, { id: person.id, reports_to: person.reports_to }, ctx.below, person.reports_to ? ctx.byId.get(person.reports_to)?.name : null)
          : { ok: false as const, reason: 'Not in your company' };
        return {
          ...plain,
          days: plain.days === null || plain.days === undefined ? null : Number(plain.days),
          manager_name: person?.reports_to ? ctx.byId.get(person.reports_to)?.name ?? null : null,
          can_review: verdict.ok,
          review_block: verdict.ok ? null : verdict.reason,
        };
      });
      return { success: true, message: 'Team leave requests fetched', data };
    } catch (err) {
      log.error('DB error while fetching team leave requests', err);
      throw new Error('DATABASE_ERROR');
    }
  }
}
