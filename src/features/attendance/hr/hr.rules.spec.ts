import {
  approversToNotify,
  canApprove,
  canCancelOwnLeave,
  canRevokeLeave,
  checkBalance,
  checkCorrection,
  checkLeaveShape,
  checkProfileDates,
  classifyLocation,
  countLeaveDays,
  decidePunch,
  distanceMeters,
  findOverlap,
  formatDistance,
  isValidLatLng,
  leaveBalances,
  nextEmployeeCode,
  onboardingProgress,
  parseJsonList,
  peopleHighlights,
  proratedQuota,
  remotePolicyFor,
  teamBelow,
} from './hr.rules';

// Pune HQ (Shivajinagar) and a Mumbai branch, real coordinates.
const PUNE = { id: 1, name: 'Pune HQ', latitude: 18.5308, longitude: 73.8475, radius_m: 200 };
const MUMBAI = { id: 2, name: 'Mumbai', latitude: 19.076, longitude: 72.8777, radius_m: 300 };

// ~111 m per 0.001° of latitude.
const north = (o: typeof PUNE, metres: number) => ({ lat: o.latitude + metres / 111_195, lng: o.longitude });

describe('distance and location', () => {
  it('measures distance in metres', () => {
    expect(Math.round(distanceMeters({ lat: 18.5308, lng: 73.8475 }, north(PUNE, 1000)))).toBe(1000);
    const puneMumbai = distanceMeters({ lat: PUNE.latitude, lng: PUNE.longitude }, { lat: MUMBAI.latitude, lng: MUMBAI.longitude });
    expect(puneMumbai / 1000).toBeGreaterThan(115);
    expect(puneMumbai / 1000).toBeLessThan(125);
  });

  it('formats distance for people', () => {
    expect(formatDistance(42.4)).toBe('42 m');
    expect(formatDistance(3420)).toBe('3.4 km');
    expect(formatDistance(118_400)).toBe('118 km');
  });

  it('rejects broken coordinates', () => {
    expect(isValidLatLng(18.5, 73.8)).toBe(true);
    expect(isValidLatLng(0, 0)).toBe(false);
    expect(isValidLatLng(91, 10)).toBe(false);
    expect(isValidLatLng(null, 10)).toBe(false);
    expect(isValidLatLng('x', 10)).toBe(false);
  });

  it('no offices set up = no check at all', () => {
    const v = classifyLocation([], { lat: 1, lng: 1 });
    expect(v.mode).toBeNull();
    expect(decidePunch(v, 'BLOCK').ok).toBe(true);
  });

  it('inside the radius is Office', () => {
    const v = classifyLocation([PUNE, MUMBAI], { ...north(PUNE, 150), accuracy_m: 10 });
    expect(v).toMatchObject({ mode: 'OFFICE', office_id: 1, office_name: 'Pune HQ', located: true });
    expect(v.distance_m).toBe(150);
  });

  it('gives at most 100 m benefit of the doubt for a vague fix', () => {
    // 280 m out of a 200 m radius, fix ±50 m → still outside (200 + 50 < 280)
    expect(classifyLocation([PUNE], { ...north(PUNE, 280), accuracy_m: 50 }).mode).toBe('REMOTE');
    // ±1500 m laptop guess only gets 100 m → 280 ≤ 300 → Office
    expect(classifyLocation([PUNE], { ...north(PUNE, 280), accuracy_m: 1500 }).mode).toBe('OFFICE');
    expect(classifyLocation([PUNE], { ...north(PUNE, 320), accuracy_m: 1500 }).mode).toBe('REMOTE');
  });

  it('Remote: 3.4 km away, measured from their own office', () => {
    const v = classifyLocation([PUNE, MUMBAI], { ...north(PUNE, 3400), accuracy_m: 20 }, 1);
    expect(v).toMatchObject({ mode: 'REMOTE', office_id: 1, office_name: 'Pune HQ', distance_m: 3400 });
    expect(decidePunch(v, 'ALLOW')).toEqual({ ok: true, remote_status: null, message: "You're 3.4 km from Pune HQ. You'll be marked Remote." });
  });

  it('Remote with no own office: measured from the nearest one', () => {
    const v = classifyLocation([MUMBAI, PUNE], north(PUNE, 5000));
    expect(v.office_name).toBe('Pune HQ');
  });

  it('visiting another branch still counts as Office', () => {
    const v = classifyLocation([PUNE, MUMBAI], { lat: MUMBAI.latitude, lng: MUMBAI.longitude }, 1);
    expect(v).toMatchObject({ mode: 'OFFICE', office_name: 'Mumbai' });
  });

  it('no location given = Remote, unknown distance', () => {
    const v = classifyLocation([PUNE], null, 1);
    expect(v).toMatchObject({ mode: 'REMOTE', located: false, distance_m: null, office_name: 'Pune HQ' });
    expect(decidePunch(v, 'APPROVAL').message).toMatch(/couldn't get your location/);
  });

  it('applies the remote rule', () => {
    const v = classifyLocation([PUNE], north(PUNE, 3400));
    expect(decidePunch(v, 'BLOCK').ok).toBe(false);
    expect(decidePunch(v, 'APPROVAL')).toMatchObject({ ok: true, remote_status: 'pending' });
    expect(decidePunch(classifyLocation([PUNE], north(PUNE, 10)), 'BLOCK')).toMatchObject({ ok: true, message: 'At Pune HQ' });
  });

  it("a person's own remote rule wins", () => {
    expect(remotePolicyFor('BLOCK', 'ALLOW')).toBe('ALLOW');
    expect(remotePolicyFor('APPROVAL', null)).toBe('APPROVAL');
    expect(remotePolicyFor('nonsense', undefined)).toBe('ALLOW');
  });
});

describe('who may approve', () => {
  // 1 Admin (owner) → 2 Ravi (manager) → 3 Rahul → 4 Intern; 5 HR (no manager); 6 Neha (no manager)
  const parentOf = new Map<number, number | null>([[1, null], [2, 1], [3, 2], [4, 3], [5, null], [6, null]]);
  const admin = { id: 1, admin: true, managesAttendance: true };
  const ravi = { id: 2, admin: false, managesAttendance: false };
  const rahul = { id: 3, admin: false, managesAttendance: false };
  const hr = { id: 5, admin: false, managesAttendance: true };
  const subject = (id: number) => ({ id, reports_to: parentOf.get(id) ?? null });

  it('the manager and anyone above them can approve', () => {
    expect(canApprove(ravi, subject(3), teamBelow(2, parentOf)).ok).toBe(true);
    expect(canApprove(ravi, subject(4), teamBelow(2, parentOf)).ok).toBe(true);
    expect(canApprove(rahul, subject(4), teamBelow(3, parentOf)).ok).toBe(true);
  });

  it('a junior or a peer cannot', () => {
    const v = canApprove(rahul, subject(2), teamBelow(3, parentOf), 'Admin');
    expect(v.ok).toBe(false);
    expect(canApprove(rahul, subject(6), teamBelow(3, parentOf)).ok).toBe(false);
  });

  it('HR can approve only people with no manager set', () => {
    expect(canApprove(hr, subject(6), teamBelow(5, parentOf)).ok).toBe(true);
    const v = canApprove(hr, subject(3), teamBelow(5, parentOf), 'Ravi');
    expect(v).toEqual({ ok: false, reason: 'Only Ravi (their manager), someone above them, or an Admin can decide this' });
  });

  it('an Admin can approve anyone', () => {
    expect(canApprove(admin, subject(4), teamBelow(1, parentOf)).ok).toBe(true);
    expect(canApprove(admin, subject(6), teamBelow(1, parentOf)).ok).toBe(true);
  });

  it('nobody approves their own — except the owner Admin', () => {
    expect(canApprove(ravi, subject(2), teamBelow(2, parentOf)).ok).toBe(false);
    expect(canApprove(hr, subject(5), teamBelow(5, parentOf)).ok).toBe(false);
    expect(canApprove(admin, subject(1), teamBelow(1, parentOf)).ok).toBe(true);
    const adminWithBoss = { id: 7, admin: true, managesAttendance: true };
    expect(canApprove(adminWithBoss, { id: 7, reports_to: 1 }, new Set()).ok).toBe(false);
  });

  it('tells the manager, else the Admins', () => {
    const people = [
      { id: 1, admin: true, is_active: true },
      { id: 2, admin: false, is_active: true },
      { id: 8, admin: true, is_active: false },
    ];
    expect(approversToNotify({ id: 3, reports_to: 2 }, people)).toEqual([2]);
    expect(approversToNotify({ id: 6, reports_to: null }, people)).toEqual([1]);
    expect(approversToNotify({ id: 3, reports_to: 99 }, people)).toEqual([1]); // manager gone
  });
});

describe('leave days, balance, cancel', () => {
  const holidays = new Set(['2026-12-25']);

  it('counts only working days', () => {
    // Mon 21 – Sun 27 Dec 2026, Sunday off, 25th holiday → 5 days
    expect(countLeaveDays({ from: '2026-12-21', to: '2026-12-27', halfDay: false, weeklyOffs: [0], holidays })).toBe(5);
    expect(countLeaveDays({ from: '2026-12-22', to: '2026-12-22', halfDay: true, weeklyOffs: [0], holidays })).toBe(0.5);
    expect(countLeaveDays({ from: '2026-12-27', to: '2026-12-27', halfDay: false, weeklyOffs: [0], holidays })).toBe(0);
  });

  it('checks the request shape', () => {
    expect(checkLeaveShape({ from_date: '2026-12-22', to_date: '2026-12-21', halfDay: false }).ok).toBe(false);
    expect(checkLeaveShape({ from_date: '2026-12-22', to_date: '2026-12-23', halfDay: true }).ok).toBe(false);
    expect(checkLeaveShape({ from_date: '2026-12-30', to_date: '2027-01-02', halfDay: false })).toMatchObject({ ok: false });
    expect(checkLeaveShape({ from_date: '2026-12-21', to_date: '2026-12-24', halfDay: false }).ok).toBe(true);
  });

  it('finds clashing leave, but morning + afternoon of one day is fine', () => {
    const existing = [
      { id: 1, from_date: '2026-12-21', to_date: '2026-12-22', status: 'approved' },
      { id: 2, from_date: '2026-12-28', to_date: '2026-12-28', status: 'pending', leave_type: 'HALF_DAY', half_day_period: 'AM' },
      { id: 3, from_date: '2026-12-29', to_date: '2026-12-29', status: 'cancelled' },
    ];
    expect(findOverlap(existing, '2026-12-22', '2026-12-23', false)?.id).toBe(1);
    expect(findOverlap(existing, '2026-12-28', '2026-12-28', true, 'PM')).toBeNull();
    expect(findOverlap(existing, '2026-12-28', '2026-12-28', true, 'AM')?.id).toBe(2);
    expect(findOverlap(existing, '2026-12-29', '2026-12-29', false)).toBeNull();
  });

  it('prorates the quota for mid-year joiners', () => {
    expect(proratedQuota(12, 2026, '2026-07-01')).toBe(6);
    expect(proratedQuota(12, 2026, '2026-12-10')).toBe(1);
    expect(proratedQuota(15, 2026, '2026-04-15')).toBe(11); // 15 × 9/12 = 11.25 → 11
    expect(proratedQuota(12, 2026, '2025-03-01')).toBe(12);
    expect(proratedQuota(12, 2026, null)).toBe(12);
    expect(proratedQuota(null, 2026, '2026-07-01')).toBeNull();
  });

  it('works out balances: quota − used − waiting', () => {
    const types = [
      { id: 1, name: 'Casual', yearly_days: 12 },
      { id: 2, name: 'Unpaid', yearly_days: null, is_paid: false },
      { id: 3, name: 'Old', yearly_days: 5, is_active: false },
    ];
    const uses = [
      { leave_type_id: 1, status: 'approved', days: 8, from_date: '2026-03-02' },
      { leave_type_id: 1, status: 'pending', days: 2, from_date: '2026-12-21' },
      { leave_type_id: 1, status: 'revoked', days: 3, from_date: '2026-05-04' },
      { leave_type_id: 1, status: 'approved', days: 4, from_date: '2025-11-03' },
      { leave_type_id: 2, status: 'approved', days: 3, from_date: '2026-06-01' },
    ];
    const rows = leaveBalances(types, uses, 2026);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual({ leave_type_id: 1, name: 'Casual', is_paid: true, quota: 12, used: 8, pending: 2, available: 2 });
    expect(rows[1]).toMatchObject({ name: 'Unpaid', is_paid: false, quota: null, available: null, used: 3 });

    expect(checkBalance(rows[0], 2).ok).toBe(true);
    expect(checkBalance(rows[0], 3)).toEqual({ ok: false, reason: 'Only 2 Casual days left this year (12 allowed, 8 used, 2 waiting)' });
    // At approval the request's own waiting days don't count against it.
    expect(checkBalance(rows[0], 4, 2).ok).toBe(true);
    expect(checkBalance(rows[1], 50).ok).toBe(true);
  });

  it('cancel and revoke rules', () => {
    const today = '2026-12-13';
    expect(canCancelOwnLeave({ status: 'pending', from_date: '2026-12-01' }, today).ok).toBe(true);
    expect(canCancelOwnLeave({ status: 'approved', from_date: '2026-12-20' }, today).ok).toBe(true);
    expect(canCancelOwnLeave({ status: 'approved', from_date: '2026-12-13' }, today).ok).toBe(false);
    expect(canCancelOwnLeave({ status: 'rejected', from_date: '2026-12-20' }, today).ok).toBe(false);
    expect(canRevokeLeave({ status: 'approved' }).ok).toBe(true);
    expect(canRevokeLeave({ status: 'pending' })).toEqual({ ok: false, reason: 'This leave is still waiting — reject it instead' });
  });
});

describe('punch fixes', () => {
  const today = '2026-12-13';
  it('accepts a normal fix', () => {
    expect(checkCorrection({ work_date: '2026-12-12', in_time: '09:30', out_time: '18:40', today }).ok).toBe(true);
  });
  it('rejects future, too old, before joining, bad times', () => {
    expect(checkCorrection({ work_date: '2026-12-14', in_time: '09:30', out_time: '18:00', today }).ok).toBe(false);
    expect(checkCorrection({ work_date: '2026-11-12', in_time: '09:30', out_time: '18:00', today }).ok).toBe(false);
    expect(checkCorrection({ work_date: '2026-11-13', in_time: '09:30', out_time: '18:00', today }).ok).toBe(true);
    expect(checkCorrection({ work_date: '2026-12-10', in_time: '09:30', out_time: '18:00', today, joinDate: '2026-12-11' }).ok).toBe(false);
    expect(checkCorrection({ work_date: '2026-12-12', in_time: '18:00', out_time: '09:30', today }).ok).toBe(false);
    expect(checkCorrection({ work_date: '2026-12-12', in_time: '9:30', out_time: '18:00', today }).ok).toBe(false);
  });
});

describe('employee profiles', () => {
  it('suggests the next employee code', () => {
    expect(nextEmployeeCode([])).toBe('EMP-001');
    expect(nextEmployeeCode(['EMP-007', 'EMP-012', null, 'X'])).toBe('EMP-013');
    expect(nextEmployeeCode(['KD/99'])).toBe('KD/100');
  });

  it('parses stored lists safely', () => {
    expect(parseJsonList('["A"," b ","a",""]')).toEqual(['A', 'b']);
    expect(parseJsonList('not json')).toEqual([]);
    expect(parseJsonList(null)).toEqual([]);
  });

  it('joining checklist progress ignores removed items', () => {
    expect(onboardingProgress(['Laptop', 'ID card'], ['laptop', 'Old item'])).toEqual({ total: 2, done: 1, ticked: ['Laptop'] });
  });

  it('checks profile dates', () => {
    expect(checkProfileDates({ joining_date: '2026-01-10', probation_end: '2026-07-10' }).ok).toBe(true);
    expect(checkProfileDates({ joining_date: '2026-01-10', probation_end: '2025-07-10' }).ok).toBe(false);
    expect(checkProfileDates({ joining_date: '2026-01-10', exit_date: '2026-01-01' }).ok).toBe(false);
    expect(checkProfileDates({ joining_date: '2026-13-10' }).ok).toBe(false);
  });

  it('finds new joiners, probation ending and anniversaries', () => {
    const h = peopleHighlights(
      [
        { user_id: 1, name: 'New', joining_date: '2026-12-01', probation_end: '2027-06-01', exit_date: null },
        { user_id: 2, name: 'Soon', joining_date: '2026-12-20', probation_end: null, exit_date: null },
        { user_id: 3, name: 'Probation', joining_date: '2026-06-20', probation_end: '2026-12-20', exit_date: null },
        { user_id: 4, name: 'Veteran', joining_date: '2021-12-28', probation_end: null, exit_date: null },
        { user_id: 5, name: 'Left', joining_date: '2020-12-02', probation_end: null, exit_date: '2026-10-01' },
      ],
      '2026-12-13',
    );
    expect(h.new_joiners.map((p) => [p.name, p.upcoming])).toEqual([['New', false], ['Soon', true]]);
    expect(h.probation_ending.map((p) => p.name)).toEqual(['Probation']);
    expect(h.anniversaries).toEqual([{ user_id: 4, name: 'Veteran', date: '2026-12-28', years: 5 }]);
  });
});
