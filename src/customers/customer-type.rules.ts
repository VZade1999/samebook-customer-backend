// "Change type": turn an Individual customer into a Business, or back.
//
// Pure rules (no database), so they are unit-tested. The service loads the
// customer, its live contacts and addresses, asks parseTypeChange() what to
// do, and writes it in one transaction.
//
// What each type is (the same as the Add / Edit customer forms):
//   Business    company name; at least one contact with first name, last
//               name and phone; any number of addresses; may have a GSTIN.
//   Individual  one contact; at most two addresses (billing + delivery);
//               no GSTIN, company name, website, industry or PO rule —
//               a person buying for themselves is a B2C customer.

import { GST_STATE_CODES, getStateCodeFromGstin, stateCodeOf } from '../common/gst-state.util';
import { gstinProblem } from '../purchases/purchase.rules';

export type CustomerType = 'INDIVIDUAL' | 'BUSINESS';
export const TYPE_LABEL: Record<CustomerType, string> = { INDIVIDUAL: 'Individual', BUSINESS: 'Business' };
export const INDIVIDUAL_MAX_ADDRESSES = 2;

export interface CustomerNow {
  id: number;
  customer_type: string;
  display_name: string | null;
  company_name: string | null;
  gst_number: string | null;
  website: string | null;
  industry: string | null;
  po_required: number | boolean | null;
}
export interface ContactNow {
  id: number;
  first_name: string | null;
  last_name: string | null;
  phone: string | null;
  email?: string | null;
  is_primary: number | boolean | null;
}
export interface AddressNow {
  id: number;
  address_type: string | null;
  is_primary: number | boolean | null;
  gst_number?: string | null;
  address_line_1?: string | null;
  address_line_2?: string | null;
  city?: string | null;
  state?: string | null;
  postal_code?: string | null;
}
export interface Now {
  customer: CustomerNow;
  contacts: ContactNow[];
  addresses: AddressNow[];
}

/** The customer row after the change. */
export interface CustomerAfter {
  customer_type: CustomerType;
  display_name: string;
  company_name: string | null;
  gst_number: string | null;
  website: string | null;
  industry: string | null;
  po_required: 0 | 1;
}

export interface ToBusinessPlan {
  to: 'BUSINESS';
  customer: CustomerAfter;
  /** The main contact: updated when it exists (id), else created. */
  contact: { id: number | null; first_name: string; last_name: string; phone: string };
}
export interface ToIndividualPlan {
  to: 'INDIVIDUAL';
  customer: CustomerAfter;
  keepContactId: number | null;
  archiveContactIds: number[];
  keepBillingId: number | null;
  keepShippingId: number | null;
  archiveAddressIds: number[];
}
export type TypePlan = (ToBusinessPlan | ToIndividualPlan) & { updateDocuments: boolean; note: string | null };

type Result<T> = { ok: true; value: T } | { ok: false; message: string };

// ── Small helpers ──────────────────────────────────────────────────────────

const squeeze = (v: unknown) => String(v ?? '').replace(/\s+/g, ' ').trim();
const orNull = (v: unknown) => squeeze(v) || null;
const yes = (v: unknown) => v === true || v === 1 || v === '1' || v === 'true';
const sameId = (a: unknown, b: unknown) => Number(a) > 0 && Number(a) === Number(b);

export const typeOf = (v: unknown): CustomerType => (String(v ?? '').toUpperCase() === 'BUSINESS' ? 'BUSINESS' : 'INDIVIDUAL');
export const cleanGstin = (v: unknown) => String(v ?? '').toUpperCase().replace(/[\s-]/g, '');

const PHONE_RE = /^[6-9]\d{9}$/;
/** "+91 98765-43210" → "9876543210" (the form's 10-digit rule). */
export const cleanPhone = (v: unknown) =>
  String(v ?? '')
    .replace(/[\s\-()]/g, '')
    .replace(/^(\+91|0091|91|0)(?=[6-9]\d{9}$)/, '');

export const personName = (c: Pick<ContactNow, 'first_name' | 'last_name'> | null | undefined) =>
  [squeeze(c?.first_name), squeeze(c?.last_name)].filter(Boolean).join(' ');

/** The contact that speaks for the customer: the primary one, else the first. */
export const mainContact = <T extends Pick<ContactNow, 'is_primary'>>(contacts: T[]): T | null =>
  contacts.find((c) => yes(c.is_primary)) || contacts[0] || null;

/** What a business's main contact still lacks ("last name", "phone"). */
export const contactGaps = (c: Partial<Pick<ContactNow, 'first_name' | 'last_name' | 'phone'>> | null) => {
  const gaps: string[] = [];
  if (squeeze(c?.first_name).length < 2) gaps.push('first name');
  if (!squeeze(c?.last_name)) gaps.push('last name');
  if (!squeeze(c?.phone)) gaps.push('phone');
  return gaps;
};

const isType = (a: AddressNow, t: string) => String(a.address_type ?? '').toUpperCase() === t;
/** Which billing and delivery address an Individual keeps unless told otherwise. */
export const defaultKeep = (addresses: AddressNow[]) => {
  const billing =
    addresses.find((a) => isType(a, 'BILLING') && yes(a.is_primary)) ||
    addresses.find((a) => isType(a, 'BILLING')) ||
    addresses[0] ||
    null;
  const others = addresses.filter((a) => a !== billing);
  const shipping =
    others.find((a) => isType(a, 'SHIPPING') && yes(a.is_primary)) || others.find((a) => isType(a, 'SHIPPING')) || null;
  return { billingId: billing ? Number(billing.id) : null, shippingId: shipping ? Number(shipping.id) : null };
};

/** Whether going Individual needs the user to choose (more than one contact, or addresses beyond billing + delivery). */
export const mustChoose = (now: Now) => {
  const keep = defaultKeep(now.addresses);
  const kept = [keep.billingId, keep.shippingId].filter(Boolean).length;
  return { contact: now.contacts.length > 1, addresses: now.addresses.length > kept };
};

export const addressText = (a: Partial<AddressNow> | null | undefined) =>
  [a?.address_line_1, a?.address_line_2, a?.city, a?.state, a?.postal_code].map(squeeze).filter(Boolean).join(', ');

export const andList = (xs: string[]) => (xs.length <= 1 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);

// ── What going Individual removes ──────────────────────────────────────────

/** The business details that going Individual takes off, in words — shown before confirming. */
export const businessDetailsLost = (c: CustomerNow, addresses: AddressNow[] = []) => {
  const out: string[] = [];
  if (squeeze(c.gst_number)) out.push(`GSTIN ${cleanGstin(c.gst_number)}`);
  const branchGstins = addresses.filter((a) => squeeze(a.gst_number) && cleanGstin(a.gst_number) !== cleanGstin(c.gst_number));
  if (branchGstins.length) out.push(`${branchGstins.length} address GSTIN${branchGstins.length === 1 ? '' : 's'}`);
  if (squeeze(c.company_name)) out.push(`company name "${squeeze(c.company_name)}"`);
  if (squeeze(c.website)) out.push('website');
  if (squeeze(c.industry)) out.push('industry');
  if (yes(c.po_required)) out.push('"always sends a PO"');
  return out;
};

// ── GSTIN checks (warnings, never blocking) ────────────────────────────────

export interface GstinCheck {
  gstin: string;
  problem: string | null;
  /** The state the GSTIN is registered in. */
  state: string | null;
  warnings: string[];
}

/**
 * A GSTIN typed in the dialog: its problem (blocking) and warnings — its state
 * isn't the billing address's state, or another customer already has it.
 */
export const checkGstin = (
  raw: unknown,
  ctx: { billingState?: string | null; others?: { id: number; display_name: string | null }[] },
): GstinCheck => {
  const gstin = cleanGstin(raw);
  const problem = gstin ? gstinProblem(gstin) : null;
  const code = !problem ? getStateCodeFromGstin(gstin) : null;
  const state = code ? GST_STATE_CODES[code] : null;
  const warnings: string[] = [];
  if (gstin && !problem) {
    const billingCode = stateCodeOf(ctx.billingState);
    if (code && billingCode && billingCode !== code) {
      warnings.push(`This GSTIN is registered in ${state}, but the billing address is in ${GST_STATE_CODES[billingCode]} — check that both are right`);
    }
    const others = (ctx.others || []).filter((o) => o && o.display_name);
    if (others.length) {
      const names = others.slice(0, 3).map((o) => o.display_name as string);
      warnings.push(`${andList(names)}${others.length > 3 ? ` and ${others.length - 3} more` : ''} already ${others.length === 1 ? 'has' : 'have'} this GSTIN — it may be the same customer`);
    }
  }
  return { gstin, problem, state, warnings };
};

// ── The request ────────────────────────────────────────────────────────────

const text = (v: unknown, max: number, label: string, min = 0): Result<string | null> => {
  const s = squeeze(v);
  if (!s) return min ? { ok: false, message: `Enter the ${label}` } : { ok: true, value: null };
  if (s.length < min) return { ok: false, message: `The ${label} needs at least ${min} characters` };
  if (s.length > max) return { ok: false, message: `The ${label} can have at most ${max} characters` };
  return { ok: true, value: s };
};

/**
 * Reads POST /customer/:id/change-type against the customer as it is now.
 *
 *   { to: 'BUSINESS', company_name, gst_number?, website?, industry?, po_required?,
 *     display_name?, contact?: { first_name?, last_name?, phone? } }
 *   { to: 'INDIVIDUAL', display_name?, keep_contact_id?, keep_billing_address_id?,
 *     keep_shipping_address_id? (null = keep no delivery address) }
 *   both: update_documents? (default true), note?
 */
export const parseTypeChange = (body: any, now: Now): Result<TypePlan> => {
  const from = typeOf(now.customer.customer_type);
  const rawTo = String(body?.to ?? '').toUpperCase();
  if (rawTo !== 'BUSINESS' && rawTo !== 'INDIVIDUAL') return { ok: false, message: 'Choose Business or Individual' };
  const to = rawTo as CustomerType;
  if (to === from) return { ok: false, message: `This customer is already ${to === 'BUSINESS' ? 'a business' : 'an individual'}` };

  const name = text(body?.display_name ?? now.customer.display_name, 255, 'display name', 2);
  if (!name.ok) return name;
  const note = text(body?.note, 255, 'reason');
  if (!note.ok) return note;
  const updateDocuments = body?.update_documents === undefined ? true : yes(body.update_documents);

  if (to === 'BUSINESS') {
    const company = text(body?.company_name, 255, 'company name', 2);
    if (!company.ok) return company;
    const gstin = cleanGstin(body?.gst_number);
    if (gstin) {
      const problem = gstinProblem(gstin);
      if (problem) return { ok: false, message: problem };
    }
    const website = text(body?.website, 255, 'website');
    if (!website.ok) return website;
    const industry = text(body?.industry, 100, 'industry');
    if (!industry.ok) return industry;

    // The main contact, with whatever the dialog filled in.
    const main = mainContact(now.contacts);
    const given = body?.contact || {};
    const first = text(given.first_name ?? main?.first_name, 100, "contact's first name");
    if (!first.ok) return first;
    const last = text(given.last_name ?? main?.last_name, 100, "contact's last name");
    if (!last.ok) return last;
    const typedPhone = given.phone !== undefined && given.phone !== null && squeeze(given.phone) !== '';
    const phone = typedPhone ? cleanPhone(given.phone) : squeeze(main?.phone);
    if (typedPhone && !PHONE_RE.test(phone)) return { ok: false, message: "The contact's phone should be a 10-digit mobile number, like 9876543210" };
    const gaps = contactGaps({ first_name: first.value, last_name: last.value, phone });
    if (gaps.length) return { ok: false, message: `A business needs a contact person — add their ${andList(gaps)}` };

    return {
      ok: true,
      value: {
        to,
        customer: {
          customer_type: 'BUSINESS',
          display_name: name.value as string,
          company_name: company.value,
          gst_number: gstin || null,
          website: website.value,
          industry: industry.value,
          po_required: yes(body?.po_required) ? 1 : 0,
        },
        contact: { id: main ? Number(main.id) : null, first_name: first.value as string, last_name: last.value as string, phone },
        updateDocuments,
        note: note.value,
      },
    };
  }

  // ── To Individual ──
  const contactIds = now.contacts.map((c) => Number(c.id));
  let keepContactId = mainContact(now.contacts) ? Number(mainContact(now.contacts)!.id) : null;
  if (body?.keep_contact_id != null) {
    if (!contactIds.includes(Number(body.keep_contact_id))) return { ok: false, message: "That contact isn't one of this customer's" };
    keepContactId = Number(body.keep_contact_id);
  }

  const addressIds = now.addresses.map((a) => Number(a.id));
  const keep = defaultKeep(now.addresses);
  let keepBillingId = keep.billingId;
  let keepShippingId = keep.shippingId;
  if (body?.keep_billing_address_id != null) {
    if (!addressIds.includes(Number(body.keep_billing_address_id))) return { ok: false, message: "That billing address isn't one of this customer's" };
    keepBillingId = Number(body.keep_billing_address_id);
  }
  if (body && 'keep_shipping_address_id' in body) {
    const v = body.keep_shipping_address_id;
    if (v === null || v === '' || v === 0) keepShippingId = null;
    else if (!addressIds.includes(Number(v))) return { ok: false, message: "That delivery address isn't one of this customer's" };
    else keepShippingId = Number(v);
  }
  if (sameId(keepShippingId, keepBillingId)) keepShippingId = null; // one address does both
  if (keepShippingId && !keepBillingId) {
    keepBillingId = keepShippingId; // a delivery address alone is the billing address
    keepShippingId = null;
  }

  return {
    ok: true,
    value: {
      to,
      customer: {
        customer_type: 'INDIVIDUAL',
        display_name: name.value as string,
        company_name: null,
        gst_number: null,
        website: null,
        industry: null,
        po_required: 0,
      },
      keepContactId,
      archiveContactIds: contactIds.filter((id) => id !== keepContactId),
      keepBillingId,
      keepShippingId,
      archiveAddressIds: addressIds.filter((id) => id !== keepBillingId && id !== keepShippingId),
      updateDocuments,
      note: note.value,
    },
  };
};

/** The customer's details before and after, for the history row (JSON). */
export const historyValues = (now: Now, plan: TypePlan) => {
  const c = now.customer;
  const before = {
    customer_type: typeOf(c.customer_type),
    display_name: orNull(c.display_name),
    company_name: orNull(c.company_name),
    gst_number: orNull(c.gst_number),
    website: orNull(c.website),
    industry: orNull(c.industry),
    po_required: yes(c.po_required) ? 1 : 0,
  };
  const after: Record<string, unknown> = { ...plan.customer };
  if (plan.to === 'INDIVIDUAL') {
    const byId = new Map(now.contacts.map((x) => [Number(x.id), x]));
    const addrById = new Map(now.addresses.map((x) => [Number(x.id), x]));
    after.archived_contacts = plan.archiveContactIds.map((id) => ({ id, name: personName(byId.get(id)) }));
    after.archived_addresses = plan.archiveAddressIds.map((id) => ({ id, type: addrById.get(id)?.address_type ?? null, text: addressText(addrById.get(id)) }));
    const gstins = now.addresses.filter((a) => squeeze(a.gst_number)).map((a) => ({ id: Number(a.id), gst_number: cleanGstin(a.gst_number) }));
    if (gstins.length) (before as any).address_gstins = gstins;
  } else {
    after.contact = { id: plan.contact.id, name: `${plan.contact.first_name} ${plan.contact.last_name}`.trim(), phone: plan.contact.phone };
  }
  return { before, after };
};

/** "Individual → Business" */
export const changeLabel = (from: unknown, to: unknown) => `${TYPE_LABEL[typeOf(from)]} → ${TYPE_LABEL[typeOf(to)]}`;
