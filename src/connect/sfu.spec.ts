import { passKey, readPass, signPass, ticketFor, ticketOk } from './sfu';

describe('group call passes and tickets', () => {
  const key = passKey('a-long-enough-app-secret-1234');
  const other = passKey('another-app-secret-56789012');
  const T0 = Date.parse('2026-12-09T10:00:00Z');

  it('a pass reads back only with the same key and before it runs out', () => {
    const { pass, expires_in } = signPass(key, { c: 5, k: 900, u: 7, s: 'sess'.padEnd(32, '1') }, T0);
    expect(expires_in).toBe(1800);
    expect(readPass(key, pass, T0 + 60_000)).toMatchObject({ c: 5, k: 900, u: 7, s: 'sess'.padEnd(32, '1') });
    expect(readPass(key, pass, T0 + 1801_000)).toBeNull();
    expect(readPass(other, pass, T0)).toBeNull();
  });

  it('a changed pass is refused', () => {
    const { pass } = signPass(key, { c: 5, k: 900, u: 7, s: 'sess'.padEnd(32, '1') }, T0);
    const [body, sig] = pass.split('.');
    const forged = Buffer.from(JSON.stringify({ c: 5, k: 901, u: 7, s: 'x', e: 9e9 })).toString('base64url');
    expect(readPass(key, `${forged}.${sig}`, T0)).toBeNull();
    expect(readPass(key, `${body}.${sig.slice(0, -2)}xx`, T0)).toBeNull();
    expect(readPass(key, 'nonsense', T0)).toBeNull();
    expect(readPass(key, 42, T0)).toBeNull();
  });

  it('a ticket works only for its own call and session', () => {
    const s = 'sess'.padEnd(32, '2');
    const t = ticketFor(key, 900, s);
    expect(ticketOk(key, 900, s, t)).toBe(true);
    expect(ticketOk(key, 901, s, t)).toBe(false);
    expect(ticketOk(key, 900, 'sess'.padEnd(32, '3'), t)).toBe(false);
    expect(ticketOk(other, 900, s, t)).toBe(false);
    expect(ticketOk(key, 900, s, undefined)).toBe(false);
  });
});
