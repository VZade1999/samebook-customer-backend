/**
 * Customer addresses on documents. A quotation may go out without one; a
 * delivery challan and an invoice need a complete one (GST rules 46 and 55:
 * the recipient's address with its state). One rule, used by all of them.
 *
 * Complete = address line, city, state and PIN code. The country is India
 * unless it says otherwise; an address abroad needs only a line and a city.
 */
import { GST_STATE_CODES, getStateCodeFromName } from './gst-state.util';

export const DEFAULT_COUNTRY = 'India';

const blank = (v: unknown) => v === null || v === undefined || String(v).trim() === '';

/** Snapshots are saved as JSON text, sometimes twice over. */
export const parseAddress = (v: unknown): any => {
  let p: any = v;
  try {
    while (typeof p === 'string') p = JSON.parse(p);
  } catch {
    return null;
  }
  return p && typeof p === 'object' ? p : null;
};

/** An empty country means India (most customers never fill it in). */
export const isIndia = (country: unknown) => blank(country) || /^(india|bharat|in|ind)$/i.test(String(country).trim());

const REQUIRED_INDIA: [string, string][] = [
  ['address_line_1', 'address line'],
  ['city', 'city'],
  ['state', 'state'],
  ['postal_code', 'PIN code'],
];
const REQUIRED_ABROAD = REQUIRED_INDIA.slice(0, 2);

/** The parts an address is missing, in words ("city", "PIN code"); [] when complete. */
export const missingAddress = (snapshot: unknown): string[] => {
  const a = parseAddress(snapshot);
  if (!a) return REQUIRED_INDIA.map(([, label]) => label);
  const need = isIndia(a.country) ? REQUIRED_INDIA : REQUIRED_ABROAD;
  return need.filter(([k]) => blank(a[k])).map(([, label]) => label);
};

export const addressComplete = (snapshot: unknown) => missingAddress(snapshot).length === 0;

/** No address at all (nothing to print), as opposed to one with gaps. */
export const addressEmpty = (snapshot: unknown) => {
  const a = parseAddress(snapshot);
  return !a || ['address_line_1', 'address_line_2', 'city', 'state', 'postal_code'].every((k) => blank(a[k]));
};

/** Where goods go: the delivery address, or the billing one when no delivery address was given. */
export const shipTo = (shipping: unknown, billing: unknown) => (addressEmpty(shipping) ? billing : shipping);

/** "a", "a or b", "a, b or c". */
export const orList = (xs: string[]) => (xs.length <= 1 ? xs.join('') : `${xs.slice(0, -1).join(', ')} or ${xs[xs.length - 1]}`);
/** "a", "a and b", "a, b and c". */
export const andList = (xs: string[]) => (xs.length <= 1 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);

export interface CleanAddress {
  address_line_1: string;
  address_line_2: string | null;
  city: string;
  state: string | null;
  postal_code: string | null;
  country: string;
}

/** Column sizes of customer_addresses. */
const LIMITS: Record<keyof CleanAddress, [number, string]> = {
  address_line_1: [255, 'address line'],
  address_line_2: [255, 'second address line'],
  city: [100, 'city'],
  state: [100, 'state'],
  postal_code: [20, 'PIN code'],
  country: [100, 'country'],
};

/**
 * An address typed by someone, checked and tidied: spaces squeezed, the state
 * spelt as GST spells it, the PIN as 6 digits, the country India when blank.
 * `label` names it in messages ("billing address").
 */
export const cleanAddress = (raw: unknown, label = 'address'): { value: CleanAddress } | { error: string } => {
  if (!raw || typeof raw !== 'object') return { error: `Fill in the ${label}` };
  const r = raw as Record<string, unknown>;
  const v = {} as Record<keyof CleanAddress, string>;
  for (const k of Object.keys(LIMITS) as (keyof CleanAddress)[]) {
    v[k] = String(r[k] ?? '').replace(/\s+/g, ' ').trim();
    if (v[k].length > LIMITS[k][0]) return { error: `The ${label}'s ${LIMITS[k][1]} is too long` };
  }
  const india = isIndia(v.country);
  const missing: string[] = [];
  if (!v.address_line_1) missing.push('address line');
  if (!v.city) missing.push('city');
  if (india && !v.state) missing.push('state');
  if (india && !v.postal_code) missing.push('PIN code');
  if (missing.length) {
    const article = missing.length > 1 ? '' : /^[aeiou]/i.test(missing[0]) ? 'an ' : 'a ';
    return { error: `The ${label} needs ${article}${andList(missing)}` };
  }

  let state: string | null = v.state || null;
  let pin: string | null = v.postal_code || null;
  if (india) {
    const code = getStateCodeFromName(state);
    if (!code) return { error: `Choose the ${label}'s state from the list` };
    state = GST_STATE_CODES[code];
    pin = String(pin).replace(/[\s-]/g, '');
    if (!/^[1-9]\d{5}$/.test(pin)) return { error: `The ${label}'s PIN code should be 6 digits` };
  }
  return {
    value: {
      address_line_1: v.address_line_1,
      address_line_2: v.address_line_2 || null,
      city: v.city,
      state,
      postal_code: pin,
      country: india ? DEFAULT_COUNTRY : v.country,
    },
  };
};
