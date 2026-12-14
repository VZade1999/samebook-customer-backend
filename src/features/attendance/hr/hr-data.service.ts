import { Inject, Injectable } from '@nestjs/common';
import { Op } from 'sequelize';
import { AppLogger } from '../../../common/logger/logger.service';
import { AccessService, type CompanyPerson } from '../../../rbac/access.service';
import { NotificationsService } from '../../../notifications/notifications.service';
import {
  applyShift,
  normalizeSettings,
  type AttendanceSettingsView,
  type ShiftRow,
} from '../attendance/attendance-status.util';
import {
  approversToNotify,
  leaveBalances,
  teamBelow,
  type ApproverFacts,
  type BalanceRow,
  type OfficePin,
} from './hr.rules';

export interface HrRequester {
  userId: number;
  companyId: number;
}

/** Who is acting, for approval decisions. */
export interface ApproverContext extends ApproverFacts {
  below: Set<number>;
  people: CompanyPerson[];
  byId: Map<number, CompanyPerson>;
}

export const APPROVALS_LINK = '/app/attendance/approvals';
export const MY_ATTENDANCE_LINK = '/app/attendance';

const plain = (r: any) => (r && typeof r.get === 'function' ? r.get({ plain: true }) : r);

export const officeView = (o: any) => {
  const r = plain(o);
  return {
    id: Number(r.id),
    name: r.name,
    address: r.address ?? null,
    latitude: Number(r.latitude),
    longitude: Number(r.longitude),
    radius_m: Number(r.radius_m),
    is_active: Number(r.is_active) === 1,
  };
};

export const shiftView = (s: any) => {
  const r = plain(s);
  return {
    id: Number(r.id),
    name: r.name,
    shift_start: String(r.shift_start).slice(0, 5),
    shift_end: String(r.shift_end).slice(0, 5),
    grace_minutes: Number(r.grace_minutes),
    half_day_minutes: Number(r.half_day_minutes),
    full_day_minutes: Number(r.full_day_minutes),
    weekly_offs: String(r.weekly_offs ?? '')
      .split(',')
      .filter((x) => x !== '')
      .map(Number),
    is_active: Number(r.is_active) === 1,
  };
};

export const leaveTypeView = (t: any) => {
  const r = plain(t);
  return {
    id: Number(r.id),
    name: r.name,
    code: r.code ?? null,
    yearly_days: r.yearly_days === null || r.yearly_days === undefined ? null : Number(r.yearly_days),
    is_paid: Number(r.is_paid) === 1,
    color: r.color ?? null,
    is_active: Number(r.is_active) === 1,
    sort_order: Number(r.sort_order) || 0,
  };
};

/**
 * Shared look-ups for the HR upgrade: offices, shifts, leave types, employee
 * profiles, the reporting tree, and "tell the right people".
 */
@Injectable()
export class HrDataService {
  constructor(
    @Inject('DATABASE_CONNECTION') private readonly dbProvider: any,
    private readonly access: AccessService,
    private readonly notifications: NotificationsService,
    private readonly appLogger: AppLogger,
  ) {}

  get db() {
    return this.dbProvider.db;
  }

  // ── Company setup ─────────────────────────────────────────────────────────

  async settings(companyId: number): Promise<AttendanceSettingsView & { onboarding_items_raw: string | null }> {
    const row = await this.db.attendance_settings.findOne({ where: { company_id: companyId } });
    const p = plain(row);
    return { ...normalizeSettings(p), onboarding_items_raw: p?.onboarding_items ?? null };
  }

  async offices(companyId: number, activeOnly = true) {
    const rows = await this.db.attendance_offices.findAll({
      where: { company_id: companyId, ...(activeOnly && { is_active: 1 }) },
      order: [['name', 'ASC']],
    });
    return rows.map(officeView);
  }

  static pins(offices: ReturnType<typeof officeView>[]): OfficePin[] {
    return offices
      .filter((o) => o.is_active)
      .map((o) => ({ id: o.id, name: o.name, latitude: o.latitude, longitude: o.longitude, radius_m: o.radius_m }));
  }

  async shifts(companyId: number, activeOnly = false) {
    const rows = await this.db.attendance_shifts.findAll({
      where: { company_id: companyId, ...(activeOnly && { is_active: 1 }) },
      order: [['shift_start', 'ASC'], ['name', 'ASC']],
    });
    return rows.map(shiftView);
  }

  async leaveTypes(companyId: number, activeOnly = false) {
    const rows = await this.db.leave_types.findAll({
      where: { company_id: companyId, ...(activeOnly && { is_active: 1 }) },
      order: [['sort_order', 'ASC'], ['name', 'ASC']],
    });
    return rows.map(leaveTypeView);
  }

  // ── Employee profiles ─────────────────────────────────────────────────────

  async profileOf(userId: number, companyId: number): Promise<any | null> {
    const row = await this.db.employee_profiles.findOne({ where: { user_id: userId, company_id: companyId } });
    return row ? plain(row) : null;
  }

  async profiles(companyId: number): Promise<Map<number, any>> {
    const rows = await this.db.employee_profiles.findAll({ where: { company_id: companyId } });
    return new Map(rows.map((r: any) => [Number(r.user_id), plain(r)]));
  }

  /** The company settings with the person's own shift applied. */
  static settingsFor(base: AttendanceSettingsView, profile: any | null, shiftsById: Map<number, any>) {
    const shift = profile?.shift_id ? shiftsById.get(Number(profile.shift_id)) : null;
    if (!shift || !shift.is_active) return base;
    return applyShift(base, {
      ...shift,
      shift_start: shift.shift_start,
      shift_end: shift.shift_end,
      weekly_offs: (shift.weekly_offs || []).join(','),
    } as ShiftRow);
  }

  /** Joining date for attendance: the HR joining date, else when the account was made. */
  static joinDateOf(profile: any | null, userCreatedAt: Date | string | null | undefined) {
    return profile?.joining_date ? String(profile.joining_date).slice(0, 10) : (userCreatedAt ?? null);
  }

  // ── Holidays and leave balances ───────────────────────────────────────────

  async holidaySet(companyId: number, from: string, to: string): Promise<Set<string>> {
    const rows = await this.db.attendance_holidays.findAll({
      where: { company_id: companyId, holiday_date: { [Op.between]: [from, to] } },
      attributes: ['holiday_date'],
    });
    return new Set(rows.map((h: any) => String(h.holiday_date).slice(0, 10)));
  }

  /**
   * Leave balances for several people for one year, worked out from their
   * waiting + approved requests (nothing is stored, so cancelling or revoking
   * gives days back by itself). Map: userId → rows.
   */
  async balancesFor(companyId: number, userIds: number[], year: number, types?: ReturnType<typeof leaveTypeView>[]) {
    const out = new Map<number, BalanceRow[]>();
    const ids = [...new Set(userIds.map(Number))];
    if (!ids.length) return out;
    const [allTypes, uses, profiles] = await Promise.all([
      types ? Promise.resolve(types) : this.leaveTypes(companyId),
      this.db.leave_requests.findAll({
        where: {
          company_id: companyId,
          user_id: { [Op.in]: ids },
          status: { [Op.in]: ['pending', 'approved'] },
          leave_type_id: { [Op.ne]: null },
          from_date: { [Op.between]: [`${year}-01-01`, `${year}-12-31`] },
        },
        attributes: ['user_id', 'leave_type_id', 'status', 'days', 'from_date'],
        raw: true,
      }),
      this.db.employee_profiles.findAll({
        where: { company_id: companyId, user_id: { [Op.in]: ids } },
        attributes: ['user_id', 'joining_date'],
        raw: true,
      }),
    ]);
    const joined = new Map<number, string | null>(profiles.map((p: any) => [Number(p.user_id), p.joining_date ? String(p.joining_date).slice(0, 10) : null]));
    for (const id of ids) {
      const mine = uses
        .filter((u: any) => Number(u.user_id) === id)
        .map((u: any) => ({ leave_type_id: Number(u.leave_type_id), status: u.status, days: Number(u.days), from_date: String(u.from_date).slice(0, 10) }));
      out.set(id, leaveBalances(allTypes, mine, year, joined.get(id) ?? null));
    }
    return out;
  }

  // ── People and approvals ──────────────────────────────────────────────────

  async approver(requester: HrRequester): Promise<ApproverContext> {
    const actor = await this.access.actor(requester.userId, requester.companyId);
    return {
      id: actor.id,
      admin: actor.admin,
      managesAttendance: actor.permissions.includes('attendance.manage'),
      below: teamBelow(actor.id, actor.parentOf),
      people: actor.people,
      byId: new Map(actor.people.map((p) => [p.id, p])),
    };
  }

  async people(companyId: number) {
    const people = await this.access.companyPeople(companyId);
    return { people, byId: new Map(people.map((p) => [p.id, p])) };
  }

  /** Tell the person's manager (else the Admins) about a new request. Never throws. */
  async notifyApprovers(
    companyId: number,
    subjectId: number,
    msg: { type: string; title: string; body?: string | null; entityType: string; entityId: number },
  ) {
    try {
      const { people, byId } = await this.people(companyId);
      const subject = byId.get(Number(subjectId));
      if (!subject) return;
      const to = approversToNotify({ id: subject.id, reports_to: subject.reports_to }, people);
      await this.notifications.notify({
        companyId,
        userIds: to,
        module: 'attendance',
        type: msg.type,
        title: msg.title,
        body: msg.body ?? null,
        link: APPROVALS_LINK,
        entityType: msg.entityType,
        entityId: msg.entityId,
        actorId: subjectId,
      });
    } catch (err) {
      this.appLogger.forContext('HrDataService', 'notifyApprovers', { companyId }).error('Could not notify approvers', err);
    }
  }

  /** Tell the employee their request was decided. Never throws. */
  async notifyEmployee(
    companyId: number,
    userId: number,
    actorId: number,
    msg: { type: string; title: string; body?: string | null; entityType: string; entityId: number },
  ) {
    await this.notifications.notify({
      companyId,
      userIds: [userId],
      module: 'attendance',
      type: msg.type,
      title: msg.title,
      body: msg.body ?? null,
      link: MY_ATTENDANCE_LINK,
      entityType: msg.entityType,
      entityId: msg.entityId,
      actorId,
    });
  }
}
