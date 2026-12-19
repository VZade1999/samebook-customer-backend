import { Inject, Injectable } from '@nestjs/common';
import { QueryTypes, Transaction } from 'sequelize';

import { AppLogger } from '../common/logger/logger.service';
import { CleanAddress, addressEmpty, cleanAddress, missingAddress, parseAddress } from '../common/address.rules';

/**
 * "Add address": fills in a customer's address where a document needs it.
 *
 * A quotation may go out without an address; a delivery challan and an
 * invoice may not. Once a challan exists the quotation is locked (its items
 * and prices), so without this there was no way forward. Saving:
 *  1. updates the customer's address book (the same row when it's still
 *     live, else a new one), so the next quotation already has it;
 *  2. updates the quotation's copy — allowed on a locked quotation, because
 *     nothing that was agreed (items, prices, GST, place of supply) changes;
 *  3. updates the copy on the quotation's challans that aren't billed yet and
 *     whose address was incomplete.
 */

export interface AddressRequester {
  companyId: number;
  userId: number;
  permissions: string[];
}

export interface AddressResult {
  success: boolean;
  message: string;
  data?: any;
  statusCode?: number;
}

/** Anyone who makes these documents (or keeps the customer list) may fill in an address. */
export const MAY_FIX_ADDRESS = ['quotations.edit', 'challans.create', 'invoices.create', 'customers.edit'];
export const mayFixAddress = (permissions: string[]) => MAY_FIX_ADDRESS.some((p) => permissions.includes(p));

const ADDRESS_KEYS: (keyof CleanAddress)[] = ['address_line_1', 'address_line_2', 'city', 'state', 'postal_code', 'country'];
const clean = (v: unknown) => String(v ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
const sameAddress = (a: any, b: any) => !!a && !!b && ADDRESS_KEYS.every((k) => clean(a[k]) === clean(b[k]));

const fail = (message: string, statusCode = 400): AddressResult => ({ success: false, message, statusCode });

/** What the dialog shows for one side: the fields, and what's missing. */
const sideView = (snapshot: unknown) => {
  const a = parseAddress(snapshot);
  return {
    address: a ? Object.fromEntries(ADDRESS_KEYS.map((k) => [k, a[k] ?? null])) : null,
    address_id: a?.id ? Number(a.id) : null,
    missing: missingAddress(a),
    empty: addressEmpty(a),
  };
};

type Target =
  | { kind: 'quotation'; quotation: any; customerId: number }
  | { kind: 'challan'; challan: any; customerId: number }
  | { kind: 'customer'; customerId: number };

@Injectable()
export class DocumentAddressService {
  constructor(
    @Inject('DATABASE_CONNECTION')
    private readonly dbProvider: any,
    private readonly appLogger: AppLogger,
  ) {}

  private get db() {
    return this.dbProvider.db;
  }

  private sel<T = any>(sql: string, replacements: Record<string, unknown>, transaction?: Transaction): Promise<T[]> {
    return this.dbProvider.sequelize.query(sql, { replacements, type: QueryTypes.SELECT, transaction });
  }

  /** The document (or customer) a request is about, checked against the company. */
  private async target(input: any, companyId: number, transaction?: Transaction): Promise<Target | AddressResult> {
    const lock = transaction ? ' FOR UPDATE' : '';
    const challanId = Number(input?.challan_id) || 0;
    let quotationId = Number(input?.quotation_id) || 0;

    if (challanId) {
      const [challan] = await this.sel(
        `SELECT id, challan_number, quotation_id, customer_id, status, invoice_id, reason, billing_address_snapshot, shipping_address_snapshot
           FROM delivery_challans WHERE id = :id AND company_id = :c AND is_active = 1${lock}`,
        { id: challanId, c: companyId },
        transaction,
      );
      if (!challan) return fail('Delivery challan not found', 404);
      if (challan.quotation_id) {
        quotationId = Number(challan.quotation_id);
      } else {
        if (!challan.customer_id) return fail('A stock transfer has no customer address');
        if (challan.status === 'CANCELLED') return fail(`${challan.challan_number} is cancelled`);
        if (Number(challan.invoice_id)) return fail(`${challan.challan_number} is already billed — its address can't change now`);
        return { kind: 'challan', challan, customerId: Number(challan.customer_id) };
      }
    }

    if (quotationId) {
      const [quotation] = await this.sel(
        `SELECT id, quotation_number, customer_id, status, version_number, billing_address_snapshot, shipping_address_snapshot
           FROM quotations WHERE id = :id AND company_id = :c${lock}`,
        { id: quotationId, c: companyId },
        transaction,
      );
      if (!quotation || quotation.status === 'DELETED') return fail('Quotation not found', 404);
      if (!quotation.customer_id) return fail(`${quotation.quotation_number} has no customer from your list — edit the quotation to pick one`);
      return { kind: 'quotation', quotation, customerId: Number(quotation.customer_id) };
    }

    const customerId = Number(input?.customer_id) || 0;
    if (customerId) return { kind: 'customer', customerId };
    return fail('Choose the quotation, challan or customer');
  }

  private async customer(customerId: number, companyId: number, transaction?: Transaction) {
    const [row] = await this.sel(`SELECT id, display_name FROM customers WHERE id = :id AND company_id = :c`, { id: customerId, c: companyId }, transaction);
    return row || null;
  }

  /** GET — what the "Add address" dialog starts from. */
  async load(query: any, req: AddressRequester): Promise<AddressResult> {
    const log = this.appLogger.forContext('DocumentAddressService', 'load', { companyId: req.companyId });
    try {
      const t = await this.target(query, req.companyId);
      if ('success' in t) return t;
      const customer = await this.customer(t.customerId, req.companyId);
      if (!customer) return fail('Customer not found', 404);

      let billing: unknown = null;
      let shipping: unknown = null;
      let document: { type: string; id: number; number: string } | null = null;
      if (t.kind === 'quotation') {
        billing = t.quotation.billing_address_snapshot;
        shipping = t.quotation.shipping_address_snapshot;
        document = { type: 'quotation', id: Number(t.quotation.id), number: t.quotation.quotation_number };
      } else if (t.kind === 'challan') {
        billing = t.challan.billing_address_snapshot;
        shipping = t.challan.shipping_address_snapshot;
        document = { type: 'challan', id: Number(t.challan.id), number: t.challan.challan_number };
      } else {
        const addressId = Number(query?.address_id) || 0;
        if (addressId) {
          const [row] = await this.sel(
            `SELECT * FROM customer_addresses WHERE id = :id AND customer_id = :cu AND is_active = 1`,
            { id: addressId, cu: t.customerId },
          );
          if (!row) return fail("That address isn't one of this customer's", 404);
          billing = row;
        }
      }
      const b = sideView(billing);
      const s = sideView(shipping);
      return {
        success: true,
        message: 'Address',
        data: {
          customer: { id: Number(customer.id), name: customer.display_name },
          document,
          billing: b,
          shipping: s,
          // Delivery is the billing address when none was given, or the same place.
          same_as_billing: s.empty || sameAddress(b.address, s.address),
          can_edit: mayFixAddress(req.permissions),
        },
      };
    } catch (error) {
      log.error('Address lookup failed', error);
      return fail('Could not load the address', 500);
    }
  }

  /**
   * The customer's address-book row for an address: the row the document's
   * copy came from when it's still live (updated in place), else an
   * identical live row, else a new one.
   */
  private async saveToBook(
    customerId: number,
    fromSnapshot: unknown,
    value: CleanAddress,
    type: 'BILLING' | 'SHIPPING',
    avoidRowId: number | null,
    transaction: Transaction,
  ) {
    const Addresses = this.db.customer_addresses;
    const live = await Addresses.findAll({ where: { customer_id: customerId, is_active: 1 }, transaction });
    const snapId = Number(parseAddress(fromSnapshot)?.id) || 0;
    let row = snapId && snapId !== avoidRowId ? live.find((a: any) => Number(a.id) === snapId) : null;
    if (!row) row = live.find((a: any) => sameAddress(a, value) && Number(a.id) !== avoidRowId) || null;
    const now = new Date();
    if (row) {
      await row.update({ ...value, updated_at: now }, { transaction });
      return row;
    }
    const hasPrimary = live.some((a: any) => a.address_type === type && Number(a.is_primary) === 1);
    return Addresses.create(
      { customer_id: customerId, address_type: type, ...value, is_primary: hasPrimary ? 0 : 1, is_active: 1, created_at: now, updated_at: now },
      { transaction },
    );
  }

  /** POST — fill in the address and pass it to the document(s) that need it. */
  async save(body: any, req: AddressRequester): Promise<AddressResult> {
    const log = this.appLogger.forContext('DocumentAddressService', 'save', { companyId: req.companyId, userId: req.userId });
    if (!mayFixAddress(req.permissions)) return fail("You don't have permission to change customer addresses", 403);

    // Customer only (no document yet): one address, updated or added.
    const customerOnly = !Number(body?.quotation_id) && !Number(body?.challan_id);
    const billing = cleanAddress(customerOnly ? body?.address : body?.billing, customerOnly ? 'address' : 'billing address');
    if ('error' in billing) return fail(billing.error);
    const sameAsBilling = customerOnly || body?.shipping == null;
    const shipping = sameAsBilling ? billing : cleanAddress(body.shipping, 'delivery address');
    if ('error' in shipping) return fail(shipping.error);

    const transaction: Transaction = await this.dbProvider.sequelize.transaction();
    try {
      const t = await this.target(body, req.companyId, transaction);
      if ('success' in t) {
        await transaction.rollback();
        return t;
      }
      if (!(await this.customer(t.customerId, req.companyId, transaction))) {
        await transaction.rollback();
        return fail('Customer not found', 404);
      }

      // ── Customer only ──────────────────────────────────────────────────
      if (t.kind === 'customer') {
        const addressId = Number(body?.address_id) || 0;
        let snapshot: unknown = null;
        if (addressId) {
          const [row] = await this.sel(
            `SELECT id FROM customer_addresses WHERE id = :id AND customer_id = :cu AND is_active = 1`,
            { id: addressId, cu: t.customerId },
            transaction,
          );
          if (!row) {
            await transaction.rollback();
            return fail("That address isn't one of this customer's", 404);
          }
          snapshot = { id: addressId };
        }
        const type = String(body?.address_type || '').toUpperCase() === 'SHIPPING' ? 'SHIPPING' : 'BILLING';
        const row = await this.saveToBook(t.customerId, snapshot, billing.value, type, null, transaction);
        await transaction.commit();
        return { success: true, message: 'Address saved', data: { customer_id: t.customerId, address: row.toJSON() } };
      }

      // ── A document: the address book first, then the copies ────────────
      const doc = t.kind === 'quotation' ? t.quotation : t.challan;
      const billRow = await this.saveToBook(t.customerId, doc.billing_address_snapshot, billing.value, 'BILLING', null, transaction);
      const shipRow = sameAsBilling
        ? billRow
        : await this.saveToBook(t.customerId, doc.shipping_address_snapshot, shipping.value, 'SHIPPING', Number(billRow.id), transaction);
      const billSnap = billRow.toJSON();
      const shipSnap = shipRow.toJSON();
      const text = (a: any) => [a.address_line_1, a.address_line_2, a.city, a.state, a.postal_code].filter(Boolean).join(', ');
      const challanIds: number[] = [];

      if (t.kind === 'quotation') {
        const q = t.quotation;
        const version = Number(q.version_number || 1);
        const full = (await this.db.quotations.findByPk(q.id, { transaction }))?.toJSON();
        await this.db.quotation_versions.create(
          {
            quotation_id: q.id,
            version_number: version,
            quotation_snapshot: full,
            action_type: 'UPDATED',
            change_reason: 'Address filled in',
            changed_by: req.userId,
          },
          { transaction },
        );
        // Only the address copy (and the address it points at) — never the
        // items, prices, GST, status or place of supply.
        await this.db.quotations.update(
          {
            billing_address_snapshot: billSnap,
            shipping_address_snapshot: shipSnap,
            billing_address_id: Number(billRow.id),
            shipping_address_id: Number(shipRow.id),
            version_number: version + 1,
            updated_by: req.userId,
          },
          { where: { id: q.id }, transaction },
        );
        await this.db.quotation_activity_logs.create(
          {
            quotation_id: q.id,
            action: 'ADDRESS_ADDED',
            old_value: { billing: text(parseAddress(q.billing_address_snapshot) || {}), shipping: text(parseAddress(q.shipping_address_snapshot) || {}) },
            new_value: { billing: text(billSnap), shipping: text(shipSnap) },
            changed_by: req.userId,
          },
          { transaction },
        );

        // Its challans that aren't billed yet and had gaps.
        const open = await this.sel(
          `SELECT id, billing_address_snapshot, shipping_address_snapshot FROM delivery_challans
            WHERE company_id = :c AND quotation_id = :q AND is_active = 1 AND status <> 'CANCELLED' AND invoice_id IS NULL FOR UPDATE`,
          { c: req.companyId, q: q.id },
          transaction,
        );
        for (const c of open) {
          const fixBilling = missingAddress(c.billing_address_snapshot).length > 0;
          const fixShipping = missingAddress(c.shipping_address_snapshot).length > 0;
          if (!fixBilling && !fixShipping) continue;
          await this.fixChallan(c, fixBilling ? billSnap : null, fixShipping ? shipSnap : null, req.userId, transaction);
          challanIds.push(Number(c.id));
        }
      } else {
        await this.fixChallan(t.challan, billSnap, shipSnap, req.userId, transaction);
        challanIds.push(Number(t.challan.id));
      }

      await transaction.commit();
      log.info('Address filled in', { kind: t.kind, id: doc.id, challans: challanIds.length });
      return {
        success: true,
        message: challanIds.length ? `Address saved — ${challanIds.length} challan${challanIds.length === 1 ? '' : 's'} updated too` : 'Address saved',
        data: {
          customer_id: t.customerId,
          quotation_id: t.kind === 'quotation' ? Number(t.quotation.id) : null,
          challan_ids: challanIds,
          billing: billSnap,
          shipping: shipSnap,
        },
      };
    } catch (error) {
      await transaction.rollback();
      log.error('Address save failed', error);
      return fail('Could not save the address. Please try again.', 500);
    }
  }

  private async fixChallan(challan: any, billSnap: any, shipSnap: any, userId: number, transaction: Transaction) {
    const patch: Record<string, unknown> = { updated_by: userId };
    if (billSnap) patch.billing_address_snapshot = billSnap;
    if (shipSnap) patch.shipping_address_snapshot = shipSnap;
    await this.db.delivery_challans.update(patch, { where: { id: challan.id }, transaction });
    const text = (a: any) => [a?.address_line_1, a?.address_line_2, a?.city, a?.state, a?.postal_code].filter(Boolean).join(', ');
    await this.db.delivery_challan_activity_logs.create(
      {
        delivery_challan_id: challan.id,
        action: 'ADDRESS_ADDED',
        old_value: { delivery: text(parseAddress(challan.shipping_address_snapshot)) },
        new_value: { delivery: text(shipSnap || parseAddress(challan.shipping_address_snapshot)) },
        changed_by: userId,
      },
      { transaction },
    );
  }
}
