import { Injectable } from '@nestjs/common';
import { AppLogger } from '../../../common/logger/logger.service';
import { serializeWeeklyOffs, timeToMinutes, toZonedDateString } from '../attendance/attendance-status.util';
import { HrDataService, leaveTypeView, officeView, shiftView, type HrRequester } from './hr-data.service';
import { EmployeeProfileDto, HrSettingsDto, LeaveTypeDto, OfficeDto, ShiftDto } from './dto/hr.dto';
import {
  checkProfileDates,
  classifyLocation,
  cleanOnboardingItems,
  decidePunch,
  DEFAULT_ONBOARDING_ITEMS,
  EMPLOYEE_CODE_RE,
  nextEmployeeCode,
  onboardingProgress,
  parseJsonList,
  peopleHighlights,
  remotePolicyFor,
  type GeoPoint,
} from './hr.rules';

type Result<T = any> = { success: true; message: string; data: T } | { success: false; message: string; status?: number };
const ok = <T>(message: string, data: T): Result<T> => ({ success: true, message, data });
const fail = (message: string, status = 400): Result => ({ success: false, message, status });

const blankToNull = (v: unknown) => (v === undefined || v === null || String(v).trim() === '' ? null : String(v).trim());

/**
 * Company HR setup: offices, shifts, leave types, the remote rule, the joining
 * checklist and employee profiles. Every route reaching here needs
 * attendance.manage except the read-only lists (offices/shifts/types/settings).
 */
@Injectable()
export class HrSetupService {
  constructor(
    private readonly hr: HrDataService,
    private readonly appLogger: AppLogger,
  ) {}

  private get db() {
    return this.hr.db;
  }

  // ── Settings: remote rule + joining checklist ─────────────────────────────

  async getHrSettings(r: HrRequester) {
    const s = await this.hr.settings(r.companyId);
    const items = s.onboarding_items_raw === null ? DEFAULT_ONBOARDING_ITEMS : parseJsonList(s.onboarding_items_raw);
    return ok('HR settings fetched', { remote_policy: s.remote_policy, onboarding_items: items });
  }

  async updateHrSettings(body: HrSettingsDto, r: HrRequester) {
    const values: Record<string, any> = { updated_by: r.userId };
    if (body.remote_policy !== undefined) values.remote_policy = body.remote_policy;
    if (body.onboarding_items !== undefined) values.onboarding_items = JSON.stringify(cleanOnboardingItems(body.onboarding_items));
    const existing = await this.db.attendance_settings.findOne({ where: { company_id: r.companyId } });
    if (existing) await existing.update({ ...values, updated_at: new Date() });
    else await this.db.attendance_settings.create({ company_id: r.companyId, ...values });
    return this.getHrSettings(r).then((x) => ({ ...x, message: 'Saved' }));
  }

  // ── Offices ───────────────────────────────────────────────────────────────

  async listOffices(r: HrRequester) {
    const offices = await this.hr.offices(r.companyId, false);
    const counts: any[] = await this.db.employee_profiles.findAll({
      where: { company_id: r.companyId },
      attributes: ['office_id'],
      raw: true,
    });
    const people = new Map<number, number>();
    counts.forEach((c) => c.office_id && people.set(Number(c.office_id), (people.get(Number(c.office_id)) || 0) + 1));
    return ok('Offices fetched', offices.map((o) => ({ ...o, people: people.get(o.id) || 0 })));
  }

  private async findOffice(id: number, r: HrRequester) {
    return this.db.attendance_offices.findOne({ where: { id, company_id: r.companyId } });
  }

  async saveOffice(id: number | null, body: OfficeDto, r: HrRequester) {
    const name = body.name.trim();
    const values = {
      name,
      address: blankToNull(body.address),
      latitude: body.latitude,
      longitude: body.longitude,
      radius_m: Math.round(body.radius_m),
      is_active: body.is_active === false ? 0 : 1,
    };
    const clash = await this.db.attendance_offices.findOne({ where: { company_id: r.companyId, name } });
    if (clash && Number(clash.id) !== Number(id)) return fail(`An office called "${name}" already exists`);
    if (id) {
      const row = await this.findOffice(id, r);
      if (!row) return fail('Office not found', 404);
      await row.update({ ...values, updated_at: new Date() });
      return ok('Office saved', officeView(row));
    }
    const row = await this.db.attendance_offices.create({ company_id: r.companyId, created_by: r.userId, ...values });
    return ok('Office added', officeView(row));
  }

  /** Never used → removed; used by punches or people → switched off (history keeps its name). */
  async removeOffice(id: number, r: HrRequester) {
    const row = await this.findOffice(id, r);
    if (!row) return fail('Office not found', 404);
    const used = await this.db.attendance.count({ where: { company_id: r.companyId, office_id: id } });
    if (used) {
      await row.update({ is_active: 0, updated_at: new Date() });
      return ok(`Office switched off (kept for ${used} past punch${used === 1 ? '' : 'es'})`, { id, removed: false });
    }
    await this.db.employee_profiles.update({ office_id: null }, { where: { company_id: r.companyId, office_id: id } });
    await row.destroy();
    return ok('Office removed', { id, removed: true });
  }

  /** "Am I inside?" — lets the Admin test a pin from where they stand, and the punch screen preview. */
  async locationCheck(point: GeoPoint | null, r: HrRequester) {
    const [offices, profile, settings] = await Promise.all([
      this.hr.offices(r.companyId),
      this.hr.profileOf(r.userId, r.companyId),
      this.hr.settings(r.companyId),
    ]);
    const verdict = classifyLocation(HrDataService.pins(offices), point, profile?.office_id);
    const policy = remotePolicyFor(settings.remote_policy, profile?.remote_rule);
    const decision = decidePunch(verdict, policy);
    return ok('Location checked', { ...verdict, policy, allowed: decision.ok, needs_approval: decision.remote_status === 'pending', message: decision.message });
  }

  // ── Shifts ────────────────────────────────────────────────────────────────

  async listShifts(r: HrRequester) {
    const [shifts, profiles] = await Promise.all([this.hr.shifts(r.companyId), this.hr.profiles(r.companyId)]);
    const people = new Map<number, number>();
    profiles.forEach((p) => p.shift_id && people.set(Number(p.shift_id), (people.get(Number(p.shift_id)) || 0) + 1));
    return ok('Shifts fetched', shifts.map((s) => ({ ...s, people: people.get(s.id) || 0 })));
  }

  async saveShift(id: number | null, body: ShiftDto, r: HrRequester) {
    if (timeToMinutes(body.shift_end) <= timeToMinutes(body.shift_start)) {
      return fail('Shift end must be after shift start (night shifts that cross midnight are not supported yet)');
    }
    if (body.half_day_minutes >= body.full_day_minutes) return fail('Half-day minutes must be less than full-day minutes');
    const name = body.name.trim();
    const clash = await this.db.attendance_shifts.findOne({ where: { company_id: r.companyId, name } });
    if (clash && Number(clash.id) !== Number(id)) return fail(`A shift called "${name}" already exists`);
    const values = {
      name,
      shift_start: `${body.shift_start}:00`,
      shift_end: `${body.shift_end}:00`,
      grace_minutes: body.grace_minutes,
      half_day_minutes: body.half_day_minutes,
      full_day_minutes: body.full_day_minutes,
      weekly_offs: serializeWeeklyOffs(body.weekly_offs),
      is_active: body.is_active === false ? 0 : 1,
    };
    if (id) {
      const row = await this.db.attendance_shifts.findOne({ where: { id, company_id: r.companyId } });
      if (!row) return fail('Shift not found', 404);
      await row.update({ ...values, updated_at: new Date() });
      return ok('Shift saved', shiftView(row));
    }
    const row = await this.db.attendance_shifts.create({ company_id: r.companyId, ...values });
    return ok('Shift added', shiftView(row));
  }

  async removeShift(id: number, r: HrRequester) {
    const row = await this.db.attendance_shifts.findOne({ where: { id, company_id: r.companyId } });
    if (!row) return fail('Shift not found', 404);
    const people = await this.db.employee_profiles.count({ where: { company_id: r.companyId, shift_id: id } });
    if (people) return fail(`${people} ${people === 1 ? 'person is' : 'people are'} on this shift — move them to another shift first`);
    await row.destroy();
    return ok('Shift removed', { id, removed: true });
  }

  // ── Leave types ───────────────────────────────────────────────────────────

  async listLeaveTypes(r: HrRequester) {
    return ok('Leave types fetched', await this.hr.leaveTypes(r.companyId));
  }

  async saveLeaveType(id: number | null, body: LeaveTypeDto, r: HrRequester) {
    const name = body.name.trim();
    const clash = await this.db.leave_types.findOne({ where: { company_id: r.companyId, name } });
    if (clash && Number(clash.id) !== Number(id)) return fail(`A leave type called "${name}" already exists`);
    const values = {
      name,
      code: blankToNull(body.code)?.toUpperCase() ?? null,
      yearly_days: body.yearly_days === null || body.yearly_days === undefined ? null : Math.round(body.yearly_days * 2) / 2,
      is_paid: body.is_paid ? 1 : 0,
      color: blankToNull(body.color),
      is_active: body.is_active === false ? 0 : 1,
      sort_order: body.sort_order ?? 0,
    };
    if (id) {
      const row = await this.db.leave_types.findOne({ where: { id, company_id: r.companyId } });
      if (!row) return fail('Leave type not found', 404);
      await row.update({ ...values, updated_at: new Date() });
      return ok('Leave type saved', leaveTypeView(row));
    }
    const row = await this.db.leave_types.create({ company_id: r.companyId, ...values });
    return ok('Leave type added', leaveTypeView(row));
  }

  async removeLeaveType(id: number, r: HrRequester) {
    const row = await this.db.leave_types.findOne({ where: { id, company_id: r.companyId } });
    if (!row) return fail('Leave type not found', 404);
    const used = await this.db.leave_requests.count({ where: { company_id: r.companyId, leave_type_id: id } });
    if (used) {
      await row.update({ is_active: 0, updated_at: new Date() });
      return ok(`Leave type switched off (kept for ${used} past request${used === 1 ? '' : 's'})`, { id, removed: false });
    }
    await row.destroy();
    return ok('Leave type removed', { id, removed: true });
  }

  /** One click: the usual Indian set (only the ones the company doesn't have yet). */
  async addCommonLeaveTypes(r: HrRequester) {
    const common = [
      { name: 'Casual Leave', code: 'CL', yearly_days: 12, is_paid: 1, color: '#4F46E5', sort_order: 1 },
      { name: 'Sick Leave', code: 'SL', yearly_days: 12, is_paid: 1, color: '#DC2626', sort_order: 2 },
      { name: 'Earned Leave', code: 'EL', yearly_days: 15, is_paid: 1, color: '#059669', sort_order: 3 },
      { name: 'Unpaid Leave', code: 'LWP', yearly_days: null, is_paid: 0, color: '#6B7280', sort_order: 9 },
    ];
    const have = new Set((await this.hr.leaveTypes(r.companyId)).map((t) => t.name.toLowerCase()));
    const add = common.filter((c) => !have.has(c.name.toLowerCase()));
    if (add.length) await this.db.leave_types.bulkCreate(add.map((c) => ({ company_id: r.companyId, ...c })));
    return ok(add.length ? `Added ${add.length} leave type${add.length === 1 ? '' : 's'}` : 'You already have these', await this.hr.leaveTypes(r.companyId));
  }

  // ── Employees ─────────────────────────────────────────────────────────────

  async listEmployees(r: HrRequester) {
    const [{ people, byId }, profiles, offices, shifts, hrSettings, settings] = await Promise.all([
      this.hr.people(r.companyId),
      this.hr.profiles(r.companyId),
      this.hr.offices(r.companyId, false),
      this.hr.shifts(r.companyId),
      this.getHrSettings(r),
      this.hr.settings(r.companyId),
    ]);
    const items: string[] = (hrSettings as any).data.onboarding_items;
    const officeName = new Map(offices.map((o) => [o.id, o.name]));
    const shiftName = new Map(shifts.map((s) => [s.id, s.name]));
    const today = toZonedDateString(new Date(), settings.timezone);

    const rows = people
      .filter((p) => p.is_active && !p.platform)
      .map((p) => {
        const pr = profiles.get(p.id) ?? null;
        const done = parseJsonList(pr?.onboarding_done ?? null);
        const progress = onboardingProgress(items, done);
        const exit = pr?.exit_date ? String(pr.exit_date).slice(0, 10) : null;
        return {
          user_id: p.id,
          name: p.name,
          email: p.email,
          phone: p.phone,
          designation: p.designation,
          department: p.department,
          manager_id: p.reports_to,
          manager_name: p.reports_to ? byId.get(p.reports_to)?.name ?? null : null,
          role: p.roles[0]?.name ?? null,
          account_created: p.created_at,
          employee_code: pr?.employee_code ?? null,
          joining_date: pr?.joining_date ? String(pr.joining_date).slice(0, 10) : null,
          employment_type: pr?.employment_type ?? null,
          probation_end: pr?.probation_end ? String(pr.probation_end).slice(0, 10) : null,
          exit_date: exit,
          exit_reason: pr?.exit_reason ?? null,
          left: !!exit && exit < today,
          office_id: pr?.office_id ? Number(pr.office_id) : null,
          office_name: pr?.office_id ? officeName.get(Number(pr.office_id)) ?? null : null,
          shift_id: pr?.shift_id ? Number(pr.shift_id) : null,
          shift_name: pr?.shift_id ? shiftName.get(Number(pr.shift_id)) ?? null : null,
          remote_rule: pr?.remote_rule ?? null,
          onboarding_done: progress.ticked,
          onboarding: { total: progress.total, done: progress.done },
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));

    const highlights = peopleHighlights(
      rows.map((x) => ({ user_id: x.user_id, name: x.name, joining_date: x.joining_date, probation_end: x.probation_end, exit_date: x.exit_date })),
      today,
    );
    return ok('Employees fetched', {
      today,
      employees: rows,
      highlights,
      onboarding_items: items,
      next_code: nextEmployeeCode(rows.map((x) => x.employee_code)),
      counts: {
        total: rows.filter((x) => !x.left).length,
        missing_profile: rows.filter((x) => !x.left && (!x.joining_date || !x.employee_code)).length,
        on_probation: rows.filter((x) => !x.left && x.probation_end && x.probation_end >= today).length,
        leaving: rows.filter((x) => x.exit_date && !x.left).length,
      },
    });
  }

  async saveEmployee(userId: number, body: EmployeeProfileDto, r: HrRequester) {
    const user = await this.db.users.findOne({ where: { id: userId, company_id: r.companyId }, attributes: ['id', 'first_name', 'last_name', 'email'] });
    if (!user) return fail('Person not found', 404);

    const dates = {
      joining_date: blankToNull(body.joining_date)?.slice(0, 10) ?? null,
      probation_end: blankToNull(body.probation_end)?.slice(0, 10) ?? null,
      exit_date: blankToNull(body.exit_date)?.slice(0, 10) ?? null,
    };
    const check = checkProfileDates(dates);
    if (!check.ok) return fail(check.reason);

    const code = blankToNull(body.employee_code);
    if (code && !EMPLOYEE_CODE_RE.test(code)) return fail('Employee code can use letters, numbers and - / _ . (up to 30)');

    if (body.office_id) {
      const office = await this.db.attendance_offices.findOne({ where: { id: body.office_id, company_id: r.companyId } });
      if (!office) return fail('Pick one of your offices');
    }
    if (body.shift_id) {
      const shift = await this.db.attendance_shifts.findOne({ where: { id: body.shift_id, company_id: r.companyId } });
      if (!shift) return fail('Pick one of your shifts');
    }

    const values = {
      employee_code: code,
      ...dates,
      employment_type: body.employment_type ?? null,
      exit_reason: dates.exit_date ? blankToNull(body.exit_reason) : null,
      office_id: body.office_id || null,
      shift_id: body.shift_id || null,
      remote_rule: body.remote_rule ?? null,
      onboarding_done: JSON.stringify(cleanOnboardingItems(body.onboarding_done ?? [])),
      updated_by: r.userId,
    };

    try {
      const existing = await this.db.employee_profiles.findOne({ where: { user_id: userId } });
      if (existing && Number(existing.company_id) !== Number(r.companyId)) return fail('Person not found', 404);
      if (existing) await existing.update({ ...values, updated_at: new Date() });
      else await this.db.employee_profiles.create({ user_id: userId, company_id: r.companyId, ...values });
    } catch (err: any) {
      if (err?.name === 'SequelizeUniqueConstraintError') {
        const other = await this.db.employee_profiles.findOne({
          where: { company_id: r.companyId, employee_code: code },
          include: [{ model: this.db.users, as: 'user', attributes: ['first_name', 'last_name', 'email'] }],
        });
        const who = other?.user ? [other.user.first_name, other.user.last_name].filter(Boolean).join(' ') || other.user.email : 'someone else';
        return fail(`Employee code ${code} is already used by ${who}`);
      }
      this.appLogger.forContext('HrSetupService', 'saveEmployee', { userId }).error('DB error saving employee profile', err);
      throw new Error('DATABASE_ERROR');
    }
    return ok('Employee details saved', { user_id: userId });
  }
}
