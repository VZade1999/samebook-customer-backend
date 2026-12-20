import {
  businessDetailsLost,
  changeLabel,
  checkGstin,
  cleanPhone,
  contactGaps,
  defaultKeep,
  historyValues,
  mustChoose,
  parseTypeChange,
  type Now,
} from './customer-type.rules';

const GOOD_GSTIN = '27AAPFU0939F1ZV'; // Maharashtra
const person: Now = {
  customer: { id: 7, customer_type: 'INDIVIDUAL', display_name: 'Ravi Kumar', company_name: null, gst_number: null, website: null, industry: null, po_required: 0 },
  contacts: [{ id: 11, first_name: 'Ravi', last_name: '', phone: null, is_primary: 1 }],
  addresses: [{ id: 21, address_type: 'BILLING', is_primary: 1, address_line_1: 'Plot 4', city: 'Pune', state: 'Maharashtra', postal_code: '411019' }],
};
const firm: Now = {
  customer: { id: 8, customer_type: 'BUSINESS', display_name: 'Shree Traders', company_name: 'Shree Traders Pvt Ltd', gst_number: GOOD_GSTIN, website: 'shree.in', industry: 'Steel', po_required: 1 },
  contacts: [
    { id: 31, first_name: 'Asha', last_name: 'Rao', phone: '9876543210', is_primary: 0 },
    { id: 32, first_name: 'Vikram', last_name: 'Shah', phone: '9123456780', is_primary: 1 },
  ],
  addresses: [
    { id: 41, address_type: 'SHIPPING', is_primary: 0, city: 'Nashik', gst_number: null },
    { id: 42, address_type: 'BILLING', is_primary: 1, city: 'Pune', state: 'Maharashtra', gst_number: GOOD_GSTIN },
    { id: 43, address_type: 'SHIPPING', is_primary: 1, city: 'Mumbai', gst_number: '24AAPFU0939F1ZZ' },
  ],
};

describe('customer type — helpers', () => {
  it('cleans phone numbers to 10 digits', () => {
    expect(cleanPhone('+91 98765-43210')).toBe('9876543210');
    expect(cleanPhone('09876543210')).toBe('9876543210');
    expect(cleanPhone('020 2567 1234')).toBe('02025671234');
  });

  it('says what a business contact lacks', () => {
    expect(contactGaps({ first_name: 'Ravi', last_name: '', phone: null })).toEqual(['last name', 'phone']);
    expect(contactGaps({ first_name: 'Ravi', last_name: 'Kumar', phone: '9876543210' })).toEqual([]);
    expect(contactGaps(null)).toEqual(['first name', 'last name', 'phone']);
  });

  it('keeps the primary billing and delivery address by default', () => {
    expect(defaultKeep(firm.addresses)).toEqual({ billingId: 42, shippingId: 43 });
    expect(defaultKeep([{ id: 1, address_type: 'SHIPPING', is_primary: 1 }])).toEqual({ billingId: 1, shippingId: null });
    expect(defaultKeep([])).toEqual({ billingId: null, shippingId: null });
  });

  it('asks to choose only when something would be archived', () => {
    expect(mustChoose(firm)).toEqual({ contact: true, addresses: true });
    expect(mustChoose(person)).toEqual({ contact: false, addresses: false });
  });

  it('lists what going Individual removes', () => {
    expect(businessDetailsLost(firm.customer, firm.addresses)).toEqual([
      `GSTIN ${GOOD_GSTIN}`,
      '1 address GSTIN',
      'company name "Shree Traders Pvt Ltd"',
      'website',
      'industry',
      '"always sends a PO"',
    ]);
    expect(businessDetailsLost(person.customer)).toEqual([]);
  });

  it('labels the change', () => {
    expect(changeLabel('INDIVIDUAL', 'BUSINESS')).toBe('Individual → Business');
  });
});

describe('customer type — GSTIN check', () => {
  it('flags a bad GSTIN', () => {
    expect(checkGstin('27AAPFU0939F1Z', {}).problem).toBe('A GSTIN has 15 characters');
    expect(checkGstin('27AAPFU0939F1ZX', {}).problem).toMatch(/check digit/);
  });

  it('warns when the state differs from the billing address, or another customer has it', () => {
    const c = checkGstin(' 27aapfu0939f1zv ', { billingState: 'Gujarat', others: [{ id: 3, display_name: 'Shree Steel' }] });
    expect(c.gstin).toBe(GOOD_GSTIN);
    expect(c.problem).toBeNull();
    expect(c.state).toBe('Maharashtra');
    expect(c.warnings).toEqual([
      'This GSTIN is registered in Maharashtra, but the billing address is in Gujarat — check that both are right',
      'Shree Steel already has this GSTIN — it may be the same customer',
    ]);
    expect(checkGstin(GOOD_GSTIN, { billingState: 'maharashtra' }).warnings).toEqual([]);
  });
});

describe('customer type — Individual → Business', () => {
  const body = { to: 'BUSINESS', company_name: 'Ravi Traders', gst_number: '27aapfu0939f1zv', contact: { last_name: 'Kumar', phone: '+91 98765 43210' } };

  it('makes the plan, filling the main contact', () => {
    const r = parseTypeChange(body, person);
    expect(r).toEqual({
      ok: true,
      value: {
        to: 'BUSINESS',
        customer: { customer_type: 'BUSINESS', display_name: 'Ravi Kumar', company_name: 'Ravi Traders', gst_number: GOOD_GSTIN, website: null, industry: null, po_required: 0 },
        contact: { id: 11, first_name: 'Ravi', last_name: 'Kumar', phone: '9876543210' },
        updateDocuments: true,
        note: null,
      },
    });
  });

  it('needs a company name and a full contact', () => {
    expect(parseTypeChange({ ...body, company_name: ' ' }, person)).toEqual({ ok: false, message: 'Enter the company name' });
    expect(parseTypeChange({ ...body, contact: {} }, person)).toEqual({ ok: false, message: 'A business needs a contact person — add their last name and phone' });
    expect(parseTypeChange({ ...body, contact: { last_name: 'Kumar', phone: '12345' } }, person)).toMatchObject({ ok: false, message: expect.stringMatching(/10-digit/) });
  });

  it('creates a contact when there is none', () => {
    const r = parseTypeChange({ ...body, contact: { first_name: 'Meera', last_name: 'Iyer', phone: '9988776655' } }, { ...person, contacts: [] });
    expect(r.ok && r.value.to === 'BUSINESS' && r.value.contact).toEqual({ id: null, first_name: 'Meera', last_name: 'Iyer', phone: '9988776655' });
  });

  it('refuses a bad GSTIN, the same type, or no type', () => {
    expect(parseTypeChange({ ...body, gst_number: '27AAPFU0939F1ZX' }, person)).toMatchObject({ ok: false, message: expect.stringMatching(/check digit/) });
    expect(parseTypeChange({ to: 'INDIVIDUAL' }, person)).toEqual({ ok: false, message: 'This customer is already an individual' });
    expect(parseTypeChange({}, person)).toEqual({ ok: false, message: 'Choose Business or Individual' });
  });

  it('keeps PO, website, industry, a new display name and the reason', () => {
    const r = parseTypeChange({ ...body, po_required: true, website: ' ravi.in ', industry: 'Hardware', display_name: 'Ravi Traders', note: 'Got GST registration', update_documents: false }, person);
    expect(r.ok && r.value.customer).toMatchObject({ po_required: 1, website: 'ravi.in', industry: 'Hardware', display_name: 'Ravi Traders' });
    expect(r.ok && [r.value.updateDocuments, r.value.note]).toEqual([false, 'Got GST registration']);
  });
});

describe('customer type — Business → Individual', () => {
  it('keeps the primary contact and addresses by default, clears business details', () => {
    const r = parseTypeChange({ to: 'INDIVIDUAL' }, firm);
    expect(r).toEqual({
      ok: true,
      value: {
        to: 'INDIVIDUAL',
        customer: { customer_type: 'INDIVIDUAL', display_name: 'Shree Traders', company_name: null, gst_number: null, website: null, industry: null, po_required: 0 },
        keepContactId: 32,
        archiveContactIds: [31],
        keepBillingId: 42,
        keepShippingId: 43,
        archiveAddressIds: [41],
        updateDocuments: true,
        note: null,
      },
    });
  });

  it('uses the choices made', () => {
    const r = parseTypeChange({ to: 'INDIVIDUAL', keep_contact_id: 31, keep_billing_address_id: 41, keep_shipping_address_id: null, display_name: 'Asha Rao' }, firm);
    expect(r.ok && r.value.to === 'INDIVIDUAL' && [r.value.keepContactId, r.value.keepBillingId, r.value.keepShippingId, r.value.archiveAddressIds, r.value.customer.display_name]).toEqual([
      31, 41, null, [42, 43], 'Asha Rao',
    ]);
  });

  it('one address can do both', () => {
    const r = parseTypeChange({ to: 'INDIVIDUAL', keep_billing_address_id: 43, keep_shipping_address_id: 43 }, firm);
    expect(r.ok && r.value.to === 'INDIVIDUAL' && [r.value.keepBillingId, r.value.keepShippingId, r.value.archiveAddressIds]).toEqual([43, null, [41, 42]]);
  });

  it("refuses another customer's contact or address", () => {
    expect(parseTypeChange({ to: 'INDIVIDUAL', keep_contact_id: 99 }, firm)).toEqual({ ok: false, message: "That contact isn't one of this customer's" });
    expect(parseTypeChange({ to: 'INDIVIDUAL', keep_billing_address_id: 99 }, firm)).toEqual({ ok: false, message: "That billing address isn't one of this customer's" });
    expect(parseTypeChange({ to: 'INDIVIDUAL', keep_shipping_address_id: 99 }, firm)).toEqual({ ok: false, message: "That delivery address isn't one of this customer's" });
  });

  it('records what was archived and the old GSTINs', () => {
    const r = parseTypeChange({ to: 'INDIVIDUAL' }, firm);
    if (!r.ok) throw new Error(r.message);
    const h = historyValues(firm, r.value);
    expect(h.before).toMatchObject({ customer_type: 'BUSINESS', gst_number: GOOD_GSTIN, po_required: 1, address_gstins: [{ id: 42, gst_number: GOOD_GSTIN }, { id: 43, gst_number: '24AAPFU0939F1ZZ' }] });
    expect(h.after).toMatchObject({ customer_type: 'INDIVIDUAL', archived_contacts: [{ id: 31, name: 'Asha Rao' }], archived_addresses: [{ id: 41, type: 'SHIPPING', text: 'Nashik' }] });
  });
});
