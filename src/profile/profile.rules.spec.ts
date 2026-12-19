import { cleanBirthDate, cleanField, passwordProblem, verhoeffOk } from './profile.rules';

const withCheckDigit = (base: string) => {
  const ok = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].filter((d) => verhoeffOk(base + d));
  expect(ok).toHaveLength(1);
  return base + ok[0];
};

describe('profile rules', () => {
  describe('Verhoeff', () => {
    it('matches the textbook example (236 → 3)', () => {
      expect(verhoeffOk('2363')).toBe(true);
      expect(verhoeffOk('2364')).toBe(false);
    });
    it('catches a swapped pair of digits', () => {
      const good = withCheckDigit('23456789012');
      const swapped = good.slice(0, 3) + good[4] + good[3] + good.slice(5);
      expect(verhoeffOk(good)).toBe(true);
      expect(verhoeffOk(swapped)).toBe(false);
    });
  });

  describe('cleanField', () => {
    it('formats a good Aadhaar as 4-4-4 and rejects bad ones', () => {
      const good = withCheckDigit('49876543210');
      expect(cleanField('aadhar_no', good)).toEqual({ value: `${good.slice(0, 4)} ${good.slice(4, 8)} ${good.slice(8)}` });
      expect(cleanField('aadhar_no', '1234')).toEqual({ error: expect.stringMatching(/12 digits/) });
      expect('error' in cleanField('aadhar_no', '123456789012')).toBe(true); // starts with 1
      const wrongLast = good.slice(0, 11) + ((Number(good[11]) + 1) % 10);
      expect('error' in cleanField('aadhar_no', wrongLast)).toBe(true);
    });

    it('upper-cases PAN and IFSC and checks their shape', () => {
      expect(cleanField('pan_no', ' abcde1234f ')).toEqual({ value: 'ABCDE1234F' });
      expect('error' in cleanField('pan_no', 'ABCD1234F')).toBe(true);
      expect(cleanField('ifsc_code', 'sbin0001234')).toEqual({ value: 'SBIN0001234' });
      expect('error' in cleanField('ifsc_code', 'SBIN1001234')).toBe(true);
    });

    it('checks phone, MICR and account number', () => {
      expect(cleanField('phone', '+91 98765 43210')).toEqual({ value: '+91 98765 43210' });
      expect('error' in cleanField('phone', '12345')).toBe(true);
      expect('error' in cleanField('phone', 'call me')).toBe(true);
      expect(cleanField('micr_code', '400002001')).toEqual({ value: '400002001' });
      expect('error' in cleanField('micr_code', '4000')).toBe(true);
      expect(cleanField('account_number', '1234 5678 9012')).toEqual({ value: '123456789012' });
      expect('error' in cleanField('account_number', '12AB34')).toBe(true);
    });

    it('clears a field when it is emptied, but never the first name', () => {
      expect(cleanField('phone', '  ')).toEqual({ value: null });
      expect(cleanField('bank_name', null)).toEqual({ value: null });
      expect('error' in cleanField('first_name', '')).toBe(true);
    });

    it('squeezes spaces and enforces column length', () => {
      expect(cleanField('first_name', '  Asha   Rao ')).toEqual({ value: 'Asha Rao' });
      expect('error' in cleanField('blood_group', 'B positive blood')).toBe(true);
    });
  });

  describe('cleanBirthDate', () => {
    const today = '2026-12-14';
    it('accepts a real past date', () => {
      expect(cleanBirthDate('1995-06-20', today)).toEqual({ value: '1995-06-20' });
    });
    it('rejects future, too young, too old and junk', () => {
      expect('error' in cleanBirthDate('2027-01-01', today)).toBe(true);
      expect('error' in cleanBirthDate('2013-12-15', today)).toBe(true); // 12
      expect('error' in cleanBirthDate('1900-01-01', today)).toBe(true);
      expect('error' in cleanBirthDate('20-06-1995', today)).toBe(true);
    });
    it('turns 14 exactly on the birthday', () => {
      expect(cleanBirthDate('2012-12-14', today)).toEqual({ value: '2012-12-14' });
      expect('error' in cleanBirthDate('2012-12-15', today)).toBe(true);
    });
    it('clears on empty', () => {
      expect(cleanBirthDate('', today)).toEqual({ value: null });
    });
  });

  describe('passwordProblem', () => {
    it('needs 8+ characters with letters and numbers', () => {
      expect(passwordProblem('short1')).toMatch(/8/);
      expect(passwordProblem('onlyletters')).toMatch(/letters and numbers/);
      expect(passwordProblem('12345678')).toMatch(/letters and numbers/);
      expect(passwordProblem('Sunrise2026')).toBeNull();
    });
    it('refuses more than 72 bytes and edge spaces', () => {
      expect(passwordProblem('a1'.repeat(37))).toMatch(/72/);
      expect(passwordProblem(' Sunrise2026')).toMatch(/space/);
    });
  });
});
