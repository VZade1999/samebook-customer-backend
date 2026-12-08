import { determineTaxType, placeOfSupplyCode, stateCodeOf } from './gst-state.util';

describe('place of supply', () => {
  it('reads a state by name or GST code', () => {
    expect(stateCodeOf('Maharashtra')).toBe('27');
    expect(stateCodeOf(' maharashtra ')).toBe('27');
    expect(stateCodeOf('27')).toBe('27');
    expect(stateCodeOf(7)).toBe('07');
    expect(stateCodeOf('99')).toBeNull();
    expect(stateCodeOf('Atlantis')).toBeNull();
    expect(stateCodeOf('')).toBeNull();
    expect(stateCodeOf(null)).toBeNull();
  });

  it('the state picked on the document wins, then the addresses, then the GSTIN', () => {
    // A customer saved without an address, picked in your own state (the bug: IGST).
    expect(placeOfSupplyCode({ chosen: 'Maharashtra' })).toBe('27');
    expect(determineTaxType('27', placeOfSupplyCode({ chosen: 'Maharashtra' }))).toBe('INTRA_STATE');
    // Goods sent to another state than the billing address: the pick wins.
    expect(placeOfSupplyCode({ chosen: 'Gujarat', billingState: 'Maharashtra', gstin: '27AAAAA0000A1Z5' })).toBe('24');
    expect(placeOfSupplyCode({ billingState: 'Maharashtra', shippingState: 'Gujarat' })).toBe('27');
    expect(placeOfSupplyCode({ shippingState: 'Gujarat' })).toBe('24');
    expect(placeOfSupplyCode({ gstin: '29AAAAA0000A1Z5' })).toBe('29');
    // Nothing known: no place of supply, so IGST (the safe side).
    expect(placeOfSupplyCode({})).toBeNull();
    expect(determineTaxType('27', null)).toBe('INTER_STATE');
  });
});
