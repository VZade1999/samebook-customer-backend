// Pure rules for the Attendance HR upgrade (offices + Remote, manager
// approvals, leave balances, punch fixes, employee profiles).
// No DB, no Nest: everything here is unit-tested in hr.rules.spec.ts.
import { reportsBelow, type ParentMap } from '../../../rbac/access.rules';
import { isValidDateString, timeToMinutes, weekdayOf } from '../attendance/attendance-status.util';

type Verdict = { ok: true } | { ok: false; reason: string };
const yes: Verdict = { ok: true };
const no = (reason: string): Verdict => ({ ok: false, reason });

// ── Offices and where a punch happened ──────────────────────────────────────

export type WorkMode = 'OFFICE' | 'REMOTE';
export type RemotePolicy = 'ALLOW' | 'APPROVAL' | 'BLOCK';
export const REMOTE_POLICIES: RemotePolicy[] = ['ALLOW', 'APPROVAL', 'BLOCK'];
export const DEFAULT_REMOTE_POLICY: RemotePolicy = 'ALLOW';

export const DEFAULT_OFFICE_RADIUS_M = 300;
export const MIN_OFFICE_RADIUS_M = 50;
export const MAX_OFFICE_RADIUS_M = 5000;
/**
 * A phone's fix is usually within 5–30 m; a laptop guesses from Wi-Fi and can
 * be hundreds of metres off. We give at most this much benefit of the doubt,
 * so a vague fix can't make someone 2 km away look like they're in the office.
 */
export const MAX_ACCURACY_ALLOWANCE_M = 100;

export interface GeoPoint {
  lat: number;
  lng: number;
  accuracy_m?: number | null;
}

export interface OfficePin {
  id: number;
  name: string;
  latitude: number;
  longitude: number;
  radius_m: number;
}

export const isValidLatLng = (lat: unknown, lng: unknown): boolean => {
  const a = Number(lat);
  const b = Number(lng);
  if (lat === null || lng === null || lat === undefined || lng === undefined) return false;
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  if (Math.abs(a) > 90 || Math.abs(b) > 180) return false;
  return !(a === 0 && b === 0); // "0,0" is what a broken GPS reports
};

const EARTH_RADIUS_M = 6371008.8;
const rad = (deg: number) => (deg * Math.PI) / 180;

/** Great-circle distance in metres (haversine). */
export function distanceMeters(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

export const formatDistance = (m: number): string =>
  m < 1000 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(m < 10_000 ? 1 : 0)} km`;

export interface LocationVerdict {
  /** null = the company has no offices set up, so nothing is checked. */
  mode: WorkMode | null;
  /** OFFICE: the office they're at. REMOTE: the office the distance is measured from. */
  office_id: number | null;
  office_name: string | null;
  distance_m: number | null;
  /** false = the browser gave no location (denied, timed out, unsupported). */
  located: boolean;
}

/**
 * Office or Remote? Any of the company's offices counts as Office (someone
 * visiting another branch is still at work). When Remote, the distance is
 * measured from their own office if they have one, else the nearest office.
 */
export function classifyLocation(
  offices: OfficePin[],
  point: GeoPoint | null | undefined,
  assignedOfficeId?: number | null,
): LocationVerdict {
  const located = !!point && isValidLatLng(point.lat, point.lng);
  if (!offices.length) {
    return { mode: null, office_id: null, office_name: null, distance_m: null, located };
  }
  const assigned = offices.find((o) => o.id === Number(assignedOfficeId)) ?? null;
  if (!located) {
    return {
      mode: 'REMOTE',
      office_id: assigned?.id ?? null,
      office_name: assigned?.name ?? null,
      distance_m: null,
      located: false,
    };
  }
  const p = point as GeoPoint;
  const allowance = Math.min(Math.max(0, Number(p.accuracy_m) || 0), MAX_ACCURACY_ALLOWANCE_M);
  const measured = offices
    .map((o) => ({ o, d: Math.round(distanceMeters({ lat: p.lat, lng: p.lng }, { lat: Number(o.latitude), lng: Number(o.longitude) })) }))
    .sort((x, y) => x.d - y.d);

  const inside = measured.filter((m) => m.d <= Number(m.o.radius_m) + allowance);
  if (inside.length) {
    const own = inside.find((m) => m.o.id === assigned?.id);
    const at = own ?? inside[0];
    return { mode: 'OFFICE', office_id: at.o.id, office_name: at.o.name, distance_m: at.d, located: true };
  }
  const ref = measured.find((m) => m.o.id === assigned?.id) ?? measured[0];
  return { mode: 'REMOTE', office_id: ref.o.id, office_name: ref.o.name, distance_m: ref.d, located: true };
}

export const isRemotePolicy = (v: unknown): v is RemotePolicy =>
  typeof v === 'string' && (REMOTE_POLICIES as string[]).includes(v);

/** A person's own rule wins over the company's; anything unknown = company rule. */
export const remotePolicyFor = (company: unknown, person: unknown): RemotePolicy =>
  isRemotePolicy(person) ? person : isRemotePolicy(company) ? company : DEFAULT_REMOTE_POLICY;

export function describeLocation(v: LocationVerdict): string {
  if (v.mode === null) return '';
  if (v.mode === 'OFFICE') return `At ${v.office_name}`;
  if (!v.located) return "We couldn't get your location";
  return `You're ${formatDistance(v.distance_m ?? 0)} from ${v.office_name}`;
}

export interface PunchDecision {
  ok: boolean;
  /** 'pending' = the manager must approve this Remote day. */
  remote_status: 'pending' | null;
  message: string;
}

export function decidePunch(v: LocationVerdict, policy: RemotePolicy): PunchDecision {
  const where = describeLocation(v);
  if (v.mode !== 'REMOTE') return { ok: true, remote_status: null, message: where };
  if (policy === 'BLOCK') {
    return {
      ok: false,
      remote_status: null,
      message: `${where}. Punching in away from the office isn't allowed — punch in at the office, or ask your Admin.`,
    };
  }
  if (policy === 'APPROVAL') {
    return { ok: true, remote_status: 'pending', message: `${where}. Your manager will be asked to approve this Remote day.` };
  }
  return { ok: true, remote_status: null, message: `${where}. You'll be marked Remote.` };
}

// ── Who may approve ─────────────────────────────────────────────────────────

export interface ApproverFacts {
  id: number;
  admin: boolean;
  /** Holds attendance.manage (HR). */
  managesAttendance: boolean;
}

export interface SubjectFacts {
  id: number;
  reports_to: number | null;
  name?: string;
}

/** Everyone below the approver in the reporting tree (compute once per request). */
export const teamBelow = (approverId: number, parentOf: ParentMap) => reportsBelow(approverId, parentOf);

/**
 * May `actor` approve / reject / revoke `subject`'s request?
 *  - their manager, or anyone above that manager;
 *  - an Admin;
 *  - HR (attendance.manage) only when the person has no manager set;
 *  - never your own request — except an Admin with no manager (the owner).
 */
export function canApprove(
  actor: ApproverFacts,
  subject: SubjectFacts,
  below: Set<number>,
  managerName?: string | null,
): Verdict {
  const noManager = subject.reports_to === null || subject.reports_to === undefined;
  if (Number(actor.id) === Number(subject.id)) {
    return actor.admin && noManager ? yes : no("You can't decide your own request — your manager will");
  }
  if (actor.admin) return yes;
  if (below.has(Number(subject.id))) return yes;
  if (noManager && actor.managesAttendance) return yes;
  return no(
    managerName
      ? `Only ${managerName} (their manager), someone above them, or an Admin can decide this`
      : 'Only their manager or an Admin can decide this',
  );
}

/** Who gets told about a new request: their manager, else the company's Admins. */
export function approversToNotify(
  subject: SubjectFacts,
  people: { id: number; admin: boolean; is_active: boolean }[],
): number[] {
  const manager = subject.reports_to != null ? people.find((p) => p.id === Number(subject.reports_to) && p.is_active) : null;
  if (manager) return [manager.id];
  return people.filter((p) => p.admin && p.is_active && p.id !== Number(subject.id)).map((p) => p.id);
}

// ── Leave days and balances ─────────────────────────────────────────────────

export const MAX_LEAVE_SPAN_DAYS = 92;

export const addDays = (date: string, n: number): string => {
  const [y, m, d] = date.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return t.toISOString().slice(0, 10);
};

/** Every date from..to inclusive (YYYY-MM-DD). */
export function eachDate(from: string, to: string, max = 400): string[] {
  const out: string[] = [];
  for (let d = from; d <= to && out.length < max; d = addDays(d, 1)) out.push(d);
  return out;
}

export interface LeaveDayInput {
  from: string;
  to: string;
  halfDay: boolean;
  weeklyOffs: number[];
  holidays: Set<string>;
}

/** Working days a leave uses: weekly offs and holidays are free; a half day is 0.5. */
export function countLeaveDays(i: LeaveDayInput): number {
  const working = eachDate(i.from, i.to).filter((d) => !i.weeklyOffs.includes(weekdayOf(d)) && !i.holidays.has(d)).length;
  if (i.halfDay) return working > 0 ? 0.5 : 0;
  return working;
}

export interface LeaveRequestShape {
  from_date: string;
  to_date: string;
  halfDay: boolean;
}

/** Basic shape checks before anything is looked up. */
export function checkLeaveShape(r: LeaveRequestShape): Verdict {
  if (!isValidDateString(r.from_date) || !isValidDateString(r.to_date)) return no('Pick valid dates');
  if (r.to_date < r.from_date) return no('"To" date cannot be before "From" date');
  if (r.halfDay && r.from_date !== r.to_date) return no('Half-day leave must have the same "From" and "To" date');
  if (r.from_date.slice(0, 4) !== r.to_date.slice(0, 4)) {
    return no(`A leave can't cross into a new year — make one request ending 31 Dec and another from 1 Jan`);
  }
  if (eachDate(r.from_date, r.to_date).length > MAX_LEAVE_SPAN_DAYS) return no(`A single leave can be at most ${MAX_LEAVE_SPAN_DAYS} days long`);
  return yes;
}

export interface ExistingLeave {
  id: number;
  from_date: string;
  to_date: string;
  status: string;
  leave_type?: string | null; // FULL_DAY / HALF_DAY
  half_day_period?: string | null;
}

const ACTIVE_LEAVE = ['pending', 'approved'];

/** A waiting or approved leave that clashes with the new one (two different halves of one day don't clash). */
export function findOverlap(
  existing: ExistingLeave[],
  from: string,
  to: string,
  halfDay: boolean,
  halfPeriod?: string | null,
): ExistingLeave | null {
  for (const l of existing) {
    if (!ACTIVE_LEAVE.includes(String(l.status))) continue;
    const lf = String(l.from_date).slice(0, 10);
    const lt = String(l.to_date).slice(0, 10);
    if (lf > to || lt < from) continue;
    const otherHalf = halfDay && l.leave_type === 'HALF_DAY' && lf === from && halfPeriod && l.half_day_period && l.half_day_period !== halfPeriod;
    if (otherHalf) continue;
    return l;
  }
  return null;
}

export interface LeaveTypeFacts {
  id: number;
  name: string;
  yearly_days: number | null;
  is_paid?: boolean;
  is_active?: boolean;
}

export interface LeaveUse {
  leave_type_id: number | null;
  status: string;
  days: number | null;
  from_date: string;
}

export interface BalanceRow {
  leave_type_id: number;
  name: string;
  is_paid: boolean;
  /** This year's allowance after joining-date proration; null = no limit. */
  quota: number | null;
  used: number;
  pending: number;
  /** null = no limit. */
  available: number | null;
}

const round1 = (n: number) => Math.round(n * 10) / 10;

/**
 * Someone who joins mid-year gets the months left (counting the joining month),
 * rounded down to the half day. Joined 1 Jul with 12 a year → 6.
 */
export function proratedQuota(yearly: number | null, year: number, joiningDate?: string | null): number | null {
  if (yearly === null || yearly === undefined) return null;
  const y = Number(yearly);
  if (!joiningDate || !isValidDateString(String(joiningDate).slice(0, 10))) return y;
  const jd = String(joiningDate).slice(0, 10);
  const jy = Number(jd.slice(0, 4));
  if (jy < year) return y;
  if (jy > year) return 0;
  const monthsLeft = 12 - Number(jd.slice(5, 7)) + 1;
  return Math.floor(((y * monthsLeft) / 12) * 2) / 2;
}

export function leaveBalances(
  types: LeaveTypeFacts[],
  uses: LeaveUse[],
  year: number,
  joiningDate?: string | null,
): BalanceRow[] {
  return types
    .filter((t) => t.is_active !== false)
    .map((t) => {
      let used = 0;
      let pending = 0;
      for (const u of uses) {
        if (Number(u.leave_type_id) !== Number(t.id)) continue;
        if (String(u.from_date).slice(0, 4) !== String(year)) continue;
        const d = Number(u.days) || 0;
        if (u.status === 'approved') used += d;
        else if (u.status === 'pending') pending += d;
      }
      const quota = proratedQuota(t.yearly_days === null || t.yearly_days === undefined ? null : Number(t.yearly_days), year, joiningDate);
      return {
        leave_type_id: Number(t.id),
        name: t.name,
        is_paid: t.is_paid !== false,
        quota,
        used: round1(used),
        pending: round1(pending),
        available: quota === null ? null : round1(quota - used - pending),
      };
    });
}

/** Enough balance for `days` more? `ignoreDays` = this request's own days when re-checking at approval. */
export function checkBalance(row: BalanceRow | undefined, days: number, ignoreDays = 0): Verdict {
  if (!row || row.available === null) return yes;
  const left = round1(row.available + ignoreDays);
  if (days <= left) return yes;
  return no(
    `Only ${Math.max(0, left)} ${row.name} day${left === 1 ? '' : 's'} left this year ` +
      `(${row.quota} allowed, ${row.used} used, ${row.pending} waiting)`,
  );
}

/** Employee cancelling their own leave. */
export function canCancelOwnLeave(l: { status: string; from_date: string }, today: string): Verdict {
  if (l.status === 'pending') return yes;
  if (l.status === 'approved') {
    return String(l.from_date).slice(0, 10) > today ? yes : no('This leave has already started — ask your manager to revoke it');
  }
  return no(`This leave is already ${l.status}`);
}

/** Manager revoking an approved leave (any time, with a note). */
export const canRevokeLeave = (l: { status: string }): Verdict =>
  l.status === 'approved' ? yes : no(l.status === 'pending' ? 'This leave is still waiting — reject it instead' : `This leave is already ${l.status}`);

// ── Punch fixes ─────────────────────────────────────────────────────────────

export const CORRECTION_WINDOW_DAYS = 30;

export interface CorrectionInput {
  work_date: string;
  in_time: string; // HH:mm
  out_time: string; // HH:mm
  today: string;
  joinDate?: string | null;
}

export function checkCorrection(c: CorrectionInput): Verdict {
  if (!isValidDateString(c.work_date)) return no('Pick a valid date');
  if (c.work_date > c.today) return no("You can't fix a day that hasn't happened yet");
  if (c.work_date < addDays(c.today, -CORRECTION_WINDOW_DAYS)) {
    return no(`You can only fix punches from the last ${CORRECTION_WINDOW_DAYS} days`);
  }
  if (c.joinDate && c.work_date < String(c.joinDate).slice(0, 10)) return no('That date is before your joining date');
  const hm = /^([01]\d|2[0-3]):[0-5]\d$/;
  if (!hm.test(c.in_time) || !hm.test(c.out_time)) return no('Times must look like 09:30');
  if (timeToMinutes(c.out_time) <= timeToMinutes(c.in_time)) return no('Punch-out must be after punch-in');
  return yes;
}

// ── Employee profiles ───────────────────────────────────────────────────────

export const EMPLOYMENT_TYPES = ['FULL_TIME', 'PART_TIME', 'CONTRACT', 'INTERN'] as const;
export type EmploymentType = (typeof EMPLOYMENT_TYPES)[number];

export const MAX_ONBOARDING_ITEMS = 20;
export const DEFAULT_ONBOARDING_ITEMS = [
  'Offer letter signed',
  'ID and address proof collected',
  'PAN and bank details collected',
  'Laptop and email set up',
  'Added to team chat',
  'Welcome meeting with manager',
];

const cleanList = (list: unknown, max: number, maxLen: number): string[] => {
  if (!Array.isArray(list)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of list) {
    const s = String(raw ?? '').trim().slice(0, maxLen);
    if (!s || seen.has(s.toLowerCase())) continue;
    seen.add(s.toLowerCase());
    out.push(s);
    if (out.length >= max) break;
  }
  return out;
};

/** Stored JSON text → clean list (bad JSON = empty). */
export function parseJsonList(text: unknown, max = MAX_ONBOARDING_ITEMS, maxLen = 80): string[] {
  if (Array.isArray(text)) return cleanList(text, max, maxLen);
  if (typeof text !== 'string' || !text.trim()) return [];
  try {
    return cleanList(JSON.parse(text), max, maxLen);
  } catch {
    return [];
  }
}

export const cleanOnboardingItems = (list: unknown) => cleanList(list, MAX_ONBOARDING_ITEMS, 80);

/** Joining checklist progress: only items that still exist in the company list count. */
export function onboardingProgress(items: string[], done: string[]) {
  const doneSet = new Set(done.map((d) => d.toLowerCase()));
  const ticked = items.filter((i) => doneSet.has(i.toLowerCase()));
  return { total: items.length, done: ticked.length, ticked };
}

export const EMPLOYEE_CODE_RE = /^[A-Za-z0-9][A-Za-z0-9\-/_.]{0,29}$/;

export interface ProfileDates {
  joining_date?: string | null;
  probation_end?: string | null;
  exit_date?: string | null;
}

export function checkProfileDates(p: ProfileDates): Verdict {
  for (const [k, v] of Object.entries(p)) {
    if (v !== null && v !== undefined && v !== '' && !isValidDateString(v)) return no(`${k.replace('_', ' ')} is not a valid date`);
  }
  if (p.joining_date && p.probation_end && p.probation_end < p.joining_date) return no('Probation can’t end before the joining date');
  if (p.joining_date && p.exit_date && p.exit_date < p.joining_date) return no('Exit date can’t be before the joining date');
  return yes;
}

export interface HighlightPerson {
  user_id: number;
  name: string;
  joining_date: string | null;
  probation_end: string | null;
  exit_date: string | null;
}

/** New joiners (last/next 30 days), probation ending (next 30 days), work anniversaries this month. */
export function peopleHighlights(people: HighlightPerson[], today: string) {
  const back30 = addDays(today, -30);
  const ahead30 = addDays(today, 30);
  const thisYear = Number(today.slice(0, 4));
  const month = today.slice(5, 7);
  const active = people.filter((p) => !p.exit_date || p.exit_date >= today);
  const byDate = <T extends { date: string }>(rows: T[]) => rows.sort((a, b) => a.date.localeCompare(b.date));

  const new_joiners = byDate(
    active
      .filter((p) => p.joining_date && p.joining_date >= back30 && p.joining_date <= ahead30)
      .map((p) => ({ user_id: p.user_id, name: p.name, date: p.joining_date as string, upcoming: (p.joining_date as string) > today })),
  );
  const probation_ending = byDate(
    active
      .filter((p) => p.probation_end && p.probation_end >= today && p.probation_end <= ahead30)
      .map((p) => ({ user_id: p.user_id, name: p.name, date: p.probation_end as string })),
  );
  const anniversaries = byDate(
    active
      .filter((p) => p.joining_date && p.joining_date.slice(5, 7) === month && Number(p.joining_date.slice(0, 4)) < thisYear)
      .map((p) => ({
        user_id: p.user_id,
        name: p.name,
        date: `${thisYear}-${(p.joining_date as string).slice(5)}`,
        years: thisYear - Number((p.joining_date as string).slice(0, 4)),
      })),
  );
  return { new_joiners, probation_ending, anniversaries };
}

/** Suggest the next employee code from the ones in use: EMP-007 → EMP-008; none → EMP-001. */
export function nextEmployeeCode(codes: (string | null | undefined)[]): string {
  let best: { prefix: string; n: number; width: number } | null = null;
  for (const c of codes) {
    const m = /^(.*?)(\d+)$/.exec(String(c ?? '').trim());
    if (!m) continue;
    const n = Number(m[2]);
    if (!best || n > best.n) best = { prefix: m[1], n, width: m[2].length };
  }
  if (!best) return 'EMP-001';
  return `${best.prefix}${String(best.n + 1).padStart(best.width, '0')}`;
}
