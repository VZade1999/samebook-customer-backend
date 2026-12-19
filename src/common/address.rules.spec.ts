import { addressComplete, addressEmpty, andList, cleanAddress, isIndia, missingAddress, orList, parseAddress, shipTo } from './address.rules';

const full = { address_line_1: 'Plot 4, MIDC', city: 'Pune', state: 'Maharashtra', postal_code: '411019', country: 'India' };

describe('missingAddress', () => {
  it('is empty for a complete address, in any JSON wrapping', () => {
    expect(missingAddress(full)).toEqual([]);
    expect(missingAddress(JSON.stringify(full))).toEqual([]);
    expect(missingAddress(JSON.stringify(JSON.stringify(full)))).toEqual([]);
  });

  it('names what is missing, and never asks for the country', () => {
    expect(missingAddress({ ...full, address_line_1: ' ' })).toEqual(['address line']);
    expect(missingAddress({ ...full, postal_code: null, country: '' })).toEqual(['PIN code']);
    expect(missingAddress({ address_line_1: 'Shop 2' })).toEqual(['city', 'state', 'PIN code']);
    expect(missingAddress(null)).toEqual(['address line', 'city', 'state', 'PIN code']);
    expect(missingAddress('not json')).toHaveLength(4);
  });

  it('asks only for a line and a city abroad', () => {
    expect(missingAddress({ address_line_1: '1 Main St', city: 'Dubai', country: 'UAE' })).toEqual([]);
    expect(missingAddress({ address_line_1: '1 Main St', country: 'UAE' })).toEqual(['city']);
  });

  it('tells complete, empty and gappy apart', () => {
    expect(addressComplete(full)).toBe(true);
    expect(addressComplete({ ...full, state: '' })).toBe(false);
    expect(addressEmpty(null)).toBe(true);
    expect(addressEmpty({ id: 4, country: 'India', address_line_1: '' })).toBe(true);
    expect(addressEmpty({ city: 'Pune' })).toBe(false);
  });

  it('ships to billing only when there is no delivery address at all', () => {
    const billing = { ...full, city: 'Mumbai' };
    expect(shipTo(null, billing)).toBe(billing);
    expect(shipTo(full, billing)).toBe(full);
    const gappy = { city: 'Nashik' };
    expect(shipTo(gappy, billing)).toBe(gappy);
  });
});

describe('cleanAddress', () => {
  it('tidies what was typed', () => {
    const r = cleanAddress({ address_line_1: '  Plot  4 ', city: 'pune', state: 'maharashtra', postal_code: '411 019', country: '' });
    expect(r).toEqual({
      value: { address_line_1: 'Plot 4', address_line_2: null, city: 'pune', state: 'Maharashtra', postal_code: '411019', country: 'India' },
    });
  });

  it('says what is missing, in one sentence', () => {
    expect(cleanAddress({ address_line_1: 'Plot 4' }, 'billing address')).toEqual({ error: 'The billing address needs city, state and PIN code' });
    expect(cleanAddress({ ...full, postal_code: '' })).toEqual({ error: 'The address needs a PIN code' });
    expect(cleanAddress({ ...full, address_line_1: '' })).toEqual({ error: 'The address needs an address line' });
    expect(cleanAddress(null, 'delivery address')).toEqual({ error: 'Fill in the delivery address' });
  });

  it('checks the state and the PIN', () => {
    expect(cleanAddress({ ...full, state: 'Atlantis' })).toEqual({ error: "Choose the address's state from the list" });
    expect(cleanAddress({ ...full, postal_code: '41101' })).toEqual({ error: "The address's PIN code should be 6 digits" });
    expect(cleanAddress({ ...full, postal_code: '011019' })).toEqual({ error: "The address's PIN code should be 6 digits" });
    expect(cleanAddress({ ...full, postal_code: 'ABCDEF' })).toEqual({ error: "The address's PIN code should be 6 digits" });
  });

  it('takes an address abroad as typed', () => {
    expect(cleanAddress({ address_line_1: '1 Main St', city: 'Dubai', country: 'UAE', postal_code: 'PO 123' })).toEqual({
      value: { address_line_1: '1 Main St', address_line_2: null, city: 'Dubai', state: null, postal_code: 'PO 123', country: 'UAE' },
    });
  });

  it('refuses text longer than the columns', () => {
    expect(cleanAddress({ ...full, city: 'x'.repeat(101) })).toEqual({ error: "The address's city is too long" });
  });
});

describe('small helpers', () => {
  it('joins lists in plain English', () => {
    expect(orList(['state'])).toBe('state');
    expect(orList(['state', 'PIN code'])).toBe('state or PIN code');
    expect(andList(['a', 'b', 'c'])).toBe('a, b and c');
  });
  it('knows India by its usual names', () => {
    expect(['', null, 'India', 'india', 'IN', 'Bharat'].every(isIndia)).toBe(true);
    expect(isIndia('Nepal')).toBe(false);
  });
  it('reads snapshots safely', () => {
    expect(parseAddress('{"city":"Pune"}')).toEqual({ city: 'Pune' });
    expect(parseAddress('{bad')).toBeNull();
    expect(parseAddress(42)).toBeNull();
  });
});
