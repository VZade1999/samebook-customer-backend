// Plain rules for the self-service profile: format checks for Indian ID and
// bank numbers, and the password policy. Pure functions so they are unit
// tested without a database (profile.rules.spec.ts).

/** Columns a person may edit on their own profile, with the DB column length. */
export const PROFILE_TEXT_LIMITS: Record<string, number> = {
  first_name: 100,
  last_name: 100,
  phone: 50,
  gender: 20,
  marital_status: 20,
  blood_group: 10,
  permanent_address: 1000,
  aadhar_no: 20,
  pan_no: 20,
  emergency_contact: 50,
  bank_name: 150,
  branch_name: 150,
  account_number: 50,
  account_type: 30,
  ifsc_code: 20,
  micr_code: 20,
  salary_payment_mode: 30,
};

/** Fields that may be emptied by the person (name is required, so not here). */
export const CLEARABLE = new Set(
  Object.keys(PROFILE_TEXT_LIMITS).filter((k) => k !== 'first_name').concat('date_of_birth'),
);

const LABEL: Record<string, string> = {
  first_name: 'First name',
  last_name: 'Last name',
  phone: 'Phone',
  gender: 'Gender',
  marital_status: 'Marital status',
  blood_group: 'Blood group',
  permanent_address: 'Address',
  aadhar_no: 'Aadhaar number',
  pan_no: 'PAN',
  emergency_contact: 'Emergency contact',
  bank_name: 'Bank name',
  branch_name: 'Branch name',
  account_number: 'Account number',
  account_type: 'Account type',
  ifsc_code: 'IFSC code',
  micr_code: 'MICR code',
  salary_payment_mode: 'Salary payment mode',
  date_of_birth: 'Date of birth',
};

export const labelOf = (key: string) => LABEL[key] || key;

const digits = (v: string) => v.replace(/\D/g, '');

// Verhoeff check digit — the scheme UIDAI uses for the last Aadhaar digit.
const V_D = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 2, 3, 4, 0, 6, 7, 8, 9, 5],
  [2, 3, 4, 0, 1, 7, 8, 9, 5, 6],
  [3, 4, 0, 1, 2, 8, 9, 5, 6, 7],
  [4, 0, 1, 2, 3, 9, 5, 6, 7, 8],
  [5, 9, 8, 7, 6, 0, 4, 3, 2, 1],
  [6, 5, 9, 8, 7, 1, 0, 4, 3, 2],
  [7, 6, 5, 9, 8, 2, 1, 0, 4, 3],
  [8, 7, 6, 5, 9, 3, 2, 1, 0, 4],
  [9, 8, 7, 6, 5, 4, 3, 2, 1, 0],
];
const V_P = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 5, 7, 6, 2, 8, 3, 0, 9, 4],
  [5, 8, 0, 3, 7, 9, 6, 1, 4, 2],
  [8, 9, 1, 6, 0, 4, 3, 5, 2, 7],
  [9, 4, 5, 3, 1, 2, 6, 8, 7, 0],
  [4, 2, 8, 6, 5, 7, 3, 9, 0, 1],
  [2, 7, 9, 3, 8, 0, 6, 4, 1, 5],
  [7, 0, 4, 6, 9, 1, 3, 2, 5, 8],
];

/** True when the number (check digit last) passes the Verhoeff test. */
export const verhoeffOk = (num: string): boolean => {
  let c = 0;
  const arr = num.split('').reverse().map(Number);
  for (let i = 0; i < arr.length; i++) c = V_D[c][V_P[i % 8][arr[i]]];
  return c === 0;
};

/**
 * Cleans one value and checks its format. Returns the value to store
 * (null = clear it) or an error sentence for the person.
 */
export const cleanField = (key: string, raw: unknown): { value: string | null } | { error: string } => {
  if (raw === null || raw === undefined) return { value: null };
  let v = String(raw).replace(/\s+/g, ' ').trim();
  if (key === 'permanent_address') v = String(raw).trim();
  if (v === '') {
    if (key === 'first_name') return { error: 'First name can’t be empty' };
    return { value: null };
  }
  const max = PROFILE_TEXT_LIMITS[key];
  if (max && v.length > max) return { error: `${labelOf(key)} is too long (max ${max} characters)` };

  switch (key) {
    case 'phone': {
      const d = digits(v);
      if (!/^\+?[\d\s()-]+$/.test(v) || d.length < 8 || d.length > 15) {
        return { error: 'Phone should be 8–15 digits, like 98765 43210 or +91 98765 43210' };
      }
      return { value: v };
    }
    case 'aadhar_no': {
      const d = v.replace(/[\s-]/g, '');
      if (!/^\d{12}$/.test(d)) return { error: 'Aadhaar number has 12 digits' };
      if (/^[01]/.test(d) || !verhoeffOk(d)) return { error: 'This Aadhaar number doesn’t look right — please check the digits' };
      return { value: `${d.slice(0, 4)} ${d.slice(4, 8)} ${d.slice(8)}` };
    }
    case 'pan_no': {
      const p = v.replace(/\s/g, '').toUpperCase();
      if (!/^[A-Z]{5}\d{4}[A-Z]$/.test(p)) return { error: 'PAN looks like ABCDE1234F (5 letters, 4 digits, 1 letter)' };
      return { value: p };
    }
    case 'ifsc_code': {
      const p = v.replace(/\s/g, '').toUpperCase();
      if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(p)) return { error: 'IFSC has 11 characters, like SBIN0001234 (5th is always 0)' };
      return { value: p };
    }
    case 'micr_code': {
      const d = v.replace(/\s/g, '');
      if (!/^\d{9}$/.test(d)) return { error: 'MICR code has 9 digits' };
      return { value: d };
    }
    case 'account_number': {
      const d = v.replace(/[\s-]/g, '');
      if (!/^\d{6,20}$/.test(d)) return { error: 'Account number should be 6–20 digits' };
      return { value: d };
    }
    default:
      return { value: v };
  }
};

/** Date of birth: a real past date, age 14–100. `today` is YYYY-MM-DD. */
export const cleanBirthDate = (raw: unknown, today: string): { value: string | null } | { error: string } => {
  if (raw === null || raw === undefined || String(raw).trim() === '') return { value: null };
  const v = String(raw).trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(`${v}T00:00:00Z`))) {
    return { error: 'Date of birth isn’t a valid date' };
  }
  const [ty, tm, td] = today.split('-').map(Number);
  const [y, m, d] = v.split('-').map(Number);
  let age = ty - y;
  if (tm < m || (tm === m && td < d)) age -= 1;
  if (v > today) return { error: 'Date of birth can’t be in the future' };
  if (age < 14) return { error: 'Date of birth makes you younger than 14 — please check it' };
  if (age > 100) return { error: 'Date of birth makes you older than 100 — please check it' };
  return { value: v };
};

/** Password policy: 8–72 characters with at least one letter and one number. */
export const passwordProblem = (pw: string): string | null => {
  if (!pw || pw.length < 8) return 'Use at least 8 characters';
  // bcrypt only reads the first 72 bytes.
  if (Buffer.byteLength(pw, 'utf8') > 72) return 'Use at most 72 characters';
  if (!/[A-Za-z]/.test(pw) || !/\d/.test(pw)) return 'Mix letters and numbers';
  if (/^\s|\s$/.test(pw)) return 'Don’t start or end with a space';
  return null;
};

/** Largest photo we store, in bytes (the page shrinks photos to ~40 KB first). */
export const MAX_AVATAR_BYTES = 1024 * 1024;
