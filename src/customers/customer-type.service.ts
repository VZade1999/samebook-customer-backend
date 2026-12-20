import { Inject, Injectable } from '@nestjs/common';
import { QueryTypes, Transaction } from 'sequelize';

import { AppLogger } from '../common/logger/logger.service';
import { parseAddress } from '../common/address.rules';
import { BILLABLE_QUOTATION_STATUSES, leftToBillSql } from '../invoice/billing.rules';
import {
  type GstinCheck,
  type Now,
  type TypePlan,
  INDIVIDUAL_MAX_ADDRESSES,
  TYPE_LABEL,
  addressText,
  businessDetailsLost,
  changeLabel,
  checkGstin,
  contactGaps,
  defaultKeep,
  historyValues,
  mainContact,
  mustChoose,
  parseTypeChange,
  personName,
  typeOf,
} from './customer-type.rules';

/**
 * "Change type" — Individual ↔ Business, without making a new customer (which
 * would split their quotations, invoices and balance across two records).
 *
 * Invoices already made never change: they are legal records. Documents that
 * will still lead to an invoice — quotations not yet fully billed, and draft
 * challans — can take the new name, type and GSTIN, so the next invoice prints
 * the right buyer. Their prices, GST and place of supply never change.
 */

export interface TypeRequester {
  companyId: number;
  userId: number;
}
export interface TypeResult {
  success: boolean;
  message: string;
  data?: any;
  statusCode?: number;
}

const fail = (message: string, statusCode = 400): TypeResult => ({ success: false, message, statusCode });
/** Quotations that may still be billed: open or approved, with something left to invoice. */
const OPEN_QUOTATION_STATUSES = ['DRAFT', 'SENT', ...BILLABLE_QUOTATION_STATUSES];
const NO_TABLE = 1146;

const withoutGstin = (snapshot: unknown) => {
  const a = parseAddress(snapshot);
  return a && a.gst_number ? { ...a, gst_number: null } : null;
};

@Injectable()
export class CustomerTypeService {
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

  private run(sql: string, replacements: Record<string, unknown>, transaction: Transaction) {
    return this.dbProvider.sequelize.query(sql, { replacements, transaction });
  }

  /** The customer, its live contacts and addresses (locked inside a transaction). */
  private async load(customerId: number, companyId: number, transaction?: Transaction): Promise<Now | null> {
    const lock = transaction ? ' FOR UPDATE' : '';
    const [customer] = await this.sel(
      `SELECT id, customer_type, display_name, company_name, gst_number, website, industry, po_required
         FROM customers WHERE id = :id AND company_id = :c AND is_active = 1${lock}`,
      { id: customerId, c: companyId },
      transaction,
    );
    if (!customer) return null;
    // One after the other: inside a transaction they share one connection.
    const contacts = await this.sel(
      `SELECT id, first_name, last_name, phone, email, is_primary FROM customer_contacts
        WHERE customer_id = :id AND is_active = 1 ORDER BY is_primary DESC, id${lock}`,
      { id: customerId },
      transaction,
    );
    const addresses = await this.sel(
      `SELECT id, address_type, is_primary, gst_number, address_line_1, address_line_2, city, state, postal_code
         FROM customer_addresses WHERE customer_id = :id AND is_active = 1 ORDER BY id${lock}`,
      { id: customerId },
      transaction,
    );
    return { customer, contacts, addresses };
  }

  /** Quotations that may still be billed, and draft challans, of this customer. */
  private async openDocuments(customerId: number, companyId: number, transaction?: Transaction) {
    const lock = transaction ? ' FOR UPDATE' : '';
    const quotations = await this.sel(
      `SELECT q.id, q.quotation_number, q.status, q.version_number, q.customer_name, q.customer_type, q.customer_gst_number,
              q.billing_address_snapshot, q.shipping_address_snapshot
         FROM quotations q
        WHERE q.company_id = :c AND q.customer_id = :cu AND q.status IN (:st) AND ${leftToBillSql('q.id')}
        ORDER BY q.id${lock}`,
      { c: companyId, cu: customerId, st: OPEN_QUOTATION_STATUSES },
      transaction,
    );
    const challans = await this.sel(
      `SELECT id, challan_number, customer_name, customer_gst_number, billing_address_snapshot, shipping_address_snapshot
         FROM delivery_challans
        WHERE company_id = :c AND customer_id = :cu AND is_active = 1 AND status = 'DRAFT' AND invoice_id IS NULL
        ORDER BY id${lock}`,
      { c: companyId, cu: customerId },
      transaction,
    );
    return { quotations, challans };
  }

  /** Other live customers of the company with this GSTIN (on the customer or an address). */
  private sameGstin(gstin: string, companyId: number, customerId: number) {
    if (!gstin) return Promise.resolve([]);
    return this.sel<{ id: number; display_name: string }>(
      `SELECT DISTINCT c.id, c.display_name FROM customers c
         LEFT JOIN customer_addresses a ON a.customer_id = c.id AND a.is_active = 1
        WHERE c.company_id = :c AND c.is_active = 1 AND c.id <> :id
          AND (UPPER(REPLACE(c.gst_number, ' ', '')) = :g OR UPPER(REPLACE(a.gst_number, ' ', '')) = :g)
        ORDER BY c.display_name LIMIT 5`,
      { c: companyId, id: customerId, g: gstin },
    );
  }

  private billingState(now: Now) {
    const keep = defaultKeep(now.addresses);
    return now.addresses.find((a) => Number(a.id) === keep.billingId)?.state ?? null;
  }

  // ── GET /customer/:id/change-type[?gstin=...] ────────────────────────────

  /** What the "Change type" dialog shows: the other type, what it needs, what goes, which documents follow. */
  async preview(customerId: number, query: any, req: TypeRequester): Promise<TypeResult> {
    const log = this.appLogger.forContext('CustomerTypeService', 'preview', { companyId: req.companyId, customerId });
    try {
      const now = await this.load(customerId, req.companyId);
      if (!now) return fail('Customer not found', 404);
      const from = typeOf(now.customer.customer_type);
      const to = from === 'BUSINESS' ? 'INDIVIDUAL' : 'BUSINESS';
      const docs = await this.openDocuments(customerId, req.companyId);
      const main = mainContact(now.contacts);
      const keep = defaultKeep(now.addresses);
      const billingState = this.billingState(now);

      let gstinCheck: GstinCheck | null = null;
      if (query?.gstin) {
        const typed = String(query.gstin).toUpperCase().replace(/[\s-]/g, '');
        const others = typed.length === 15 ? await this.sameGstin(typed, req.companyId, customerId) : [];
        gstinCheck = checkGstin(typed, { billingState, others });
      }

      return {
        success: true,
        message: changeLabel(from, to),
        data: {
          customer: {
            id: Number(now.customer.id),
            name: now.customer.display_name,
            type: from,
            company_name: now.customer.company_name,
            gst_number: now.customer.gst_number,
            website: now.customer.website,
            industry: now.customer.industry,
            po_required: Number(now.customer.po_required) === 1,
          },
          from,
          to,
          label: changeLabel(from, to),
          contacts: now.contacts.map((c) => ({
            id: Number(c.id),
            name: personName(c),
            first_name: c.first_name,
            last_name: c.last_name,
            phone: c.phone,
            email: c.email ?? null,
            is_primary: Number(c.is_primary) === 1,
          })),
          addresses: now.addresses.map((a) => ({
            id: Number(a.id),
            type: String(a.address_type || 'BILLING').toUpperCase(),
            text: addressText(a) || 'No details',
            state: a.state ?? null,
            gst_number: a.gst_number || null,
            is_primary: Number(a.is_primary) === 1,
          })),
          // Going Business
          main_contact: main ? { id: Number(main.id), first_name: main.first_name, last_name: main.last_name, phone: main.phone } : null,
          contact_gaps: contactGaps(main),
          billing_state: billingState,
          // Going Individual
          default_keep: { contact_id: main ? Number(main.id) : null, billing_address_id: keep.billingId, shipping_address_id: keep.shippingId },
          must_choose: mustChoose(now),
          max_addresses: INDIVIDUAL_MAX_ADDRESSES,
          will_remove: to === 'INDIVIDUAL' ? businessDetailsLost(now.customer, now.addresses) : [],
          open_documents: {
            quotations: docs.quotations.map((q) => ({ id: Number(q.id), number: q.quotation_number, status: q.status })),
            challans: docs.challans.map((c) => ({ id: Number(c.id), number: c.challan_number })),
            count: docs.quotations.length + docs.challans.length,
          },
          gstin_check: gstinCheck,
        },
      };
    } catch (error) {
      log.error('Change-type preview failed', error);
      return fail('Could not load the customer', 500);
    }
  }

  /**
   * Checks a change without making it (the AI Assistant's confirm card):
   * the plan, plus what it will keep, remove and update, in words.
   */
  async dryRun(customerId: number, body: any, req: TypeRequester): Promise<TypeResult> {
    const now = await this.load(customerId, req.companyId);
    if (!now) return fail('Customer not found', 404);
    const parsed = parseTypeChange(body, now);
    if (!parsed.ok) return fail(parsed.message);
    const plan = parsed.value;
    const from = typeOf(now.customer.customer_type);
    const docs = plan.updateDocuments ? await this.openDocuments(customerId, req.companyId) : { quotations: [], challans: [] };
    const lines: string[] = [];
    if (plan.to === 'BUSINESS') {
      lines.push(`Company name: ${plan.customer.company_name}${plan.customer.gst_number ? ` · GSTIN ${plan.customer.gst_number}` : ' · no GSTIN (unregistered business)'}`);
      lines.push(`Contact person: ${plan.contact.first_name} ${plan.contact.last_name} · ${plan.contact.phone}`);
      if (plan.customer.gst_number) {
        const others = await this.sameGstin(plan.customer.gst_number, req.companyId, customerId);
        lines.push(...checkGstin(plan.customer.gst_number, { billingState: this.billingState(now), others }).warnings.map((w) => `Note: ${w}`));
      }
    } else {
      const lost = businessDetailsLost(now.customer, now.addresses);
      if (lost.length) lines.push(`Removes ${lost.join(', ')} (kept in the history)`);
      const byId = new Map(now.contacts.map((x) => [Number(x.id), x]));
      if (plan.keepContactId) lines.push(`Keeps ${personName(byId.get(plan.keepContactId)) || 'the main contact'} as the contact`);
      if (plan.archiveContactIds.length) lines.push(`Archives ${plan.archiveContactIds.length} other contact${plan.archiveContactIds.length === 1 ? '' : 's'}`);
      if (plan.archiveAddressIds.length) lines.push(`Keeps the main billing${plan.keepShippingId ? ' and delivery' : ''} address, archives ${plan.archiveAddressIds.length} other${plan.archiveAddressIds.length === 1 ? '' : 's'}`);
    }
    const n = docs.quotations.length + docs.challans.length;
    lines.push(n ? `Updates ${n} open document${n === 1 ? '' : 's'} (${[...docs.quotations.map((q) => q.quotation_number), ...docs.challans.map((c) => c.challan_number)].slice(0, 4).join(', ')}${n > 4 ? '…' : ''}) — prices and GST don't change` : 'No open quotations or draft challans to update');
    lines.push('Invoices already made stay as they are');
    return { success: true, message: changeLabel(from, plan.to), data: { from, to: plan.to, name: plan.customer.display_name, lines } };
  }

  // ── POST /customer/:id/change-type ───────────────────────────────────────

  async apply(customerId: number, body: any, req: TypeRequester): Promise<TypeResult> {
    const log = this.appLogger.forContext('CustomerTypeService', 'apply', { companyId: req.companyId, userId: req.userId, customerId });
    const transaction: Transaction = await this.dbProvider.sequelize.transaction();
    try {
      const now = await this.load(customerId, req.companyId, transaction);
      if (!now) {
        await transaction.rollback();
        return fail('Customer not found', 404);
      }
      const parsed = parseTypeChange(body, now);
      if (!parsed.ok) {
        await transaction.rollback();
        return fail(parsed.message);
      }
      const plan = parsed.value;
      const from = typeOf(now.customer.customer_type);
      const c = plan.customer;

      // 1. The customer.
      await this.run(
        `UPDATE customers SET customer_type = :t, display_name = :dn, company_name = :cn, gst_number = :g,
                website = :w, industry = :i, po_required = :po, updated_by = :u, updated_at = NOW()
          WHERE id = :id AND company_id = :c`,
        { t: c.customer_type, dn: c.display_name, cn: c.company_name, g: c.gst_number, w: c.website, i: c.industry, po: c.po_required, u: req.userId, id: customerId, c: req.companyId },
        transaction,
      );

      // 2. Contacts and addresses.
      if (plan.to === 'BUSINESS') {
        const p = plan.contact;
        if (p.id) {
          await this.run(
            `UPDATE customer_contacts SET first_name = :f, last_name = :l, phone = :p, is_primary = 1, updated_at = NOW() WHERE id = :id AND customer_id = :cu`,
            { f: p.first_name, l: p.last_name, p: p.phone, id: p.id, cu: customerId },
            transaction,
          );
          await this.run(`UPDATE customer_contacts SET is_primary = 0 WHERE customer_id = :cu AND id <> :id`, { cu: customerId, id: p.id }, transaction);
        } else {
          await this.run(
            `INSERT INTO customer_contacts (customer_id, first_name, last_name, phone, is_primary, is_active, created_at, updated_at)
             VALUES (:cu, :f, :l, :p, 1, 1, NOW(), NOW())`,
            { cu: customerId, f: p.first_name, l: p.last_name, p: p.phone },
            transaction,
          );
        }
      } else {
        if (plan.archiveContactIds.length) {
          await this.run(`UPDATE customer_contacts SET is_active = 0, is_primary = 0, updated_at = NOW() WHERE customer_id = :cu AND id IN (:ids)`, { cu: customerId, ids: plan.archiveContactIds }, transaction);
        }
        if (plan.keepContactId) {
          await this.run(`UPDATE customer_contacts SET is_primary = 1, updated_at = NOW() WHERE id = :id AND customer_id = :cu`, { id: plan.keepContactId, cu: customerId }, transaction);
        }
        if (plan.archiveAddressIds.length) {
          await this.run(`UPDATE customer_addresses SET is_active = 0, is_primary = 0, updated_at = NOW() WHERE customer_id = :cu AND id IN (:ids)`, { cu: customerId, ids: plan.archiveAddressIds }, transaction);
        }
        // A person has no GSTIN: the kept addresses lose theirs too.
        for (const [id, type] of [
          [plan.keepBillingId, 'BILLING'],
          [plan.keepShippingId, 'SHIPPING'],
        ] as const) {
          if (!id) continue;
          await this.run(
            `UPDATE customer_addresses SET address_type = :t, is_primary = 1, gst_number = NULL, updated_at = NOW() WHERE id = :id AND customer_id = :cu`,
            { t: type, id, cu: customerId },
            transaction,
          );
        }
      }

      // 3. Documents that will still lead to an invoice.
      let quotationsUpdated = 0;
      let challansUpdated = 0;
      if (plan.updateDocuments) {
        const docs = await this.openDocuments(customerId, req.companyId, transaction);
        const reason = `Customer changed to ${TYPE_LABEL[c.customer_type]}`;
        for (const q of docs.quotations) {
          const patch: Record<string, unknown> = {
            customer_name: c.display_name,
            customer_type: c.customer_type,
            customer_gst_number: c.gst_number,
          };
          if (plan.to === 'INDIVIDUAL') {
            const b = withoutGstin(q.billing_address_snapshot);
            const s = withoutGstin(q.shipping_address_snapshot);
            if (b) patch.billing_address_snapshot = b;
            if (s) patch.shipping_address_snapshot = s;
          }
          const version = Number(q.version_number || 1);
          const full = (await this.db.quotations.findByPk(q.id, { transaction }))?.toJSON();
          await this.db.quotation_versions.create(
            { quotation_id: q.id, version_number: version, quotation_snapshot: full, action_type: 'UPDATED', change_reason: reason, changed_by: req.userId },
            { transaction },
          );
          await this.db.quotations.update({ ...patch, version_number: version + 1, updated_by: req.userId }, { where: { id: q.id }, transaction });
          await this.db.quotation_activity_logs.create(
            {
              quotation_id: q.id,
              action: 'CUSTOMER_TYPE_CHANGED',
              old_value: { customer_type: typeOf(q.customer_type), customer_name: q.customer_name, gst_number: q.customer_gst_number || null },
              new_value: { customer_type: c.customer_type, customer_name: c.display_name, gst_number: c.gst_number },
              changed_by: req.userId,
            },
            { transaction },
          );
          quotationsUpdated++;
        }
        for (const d of docs.challans) {
          const patch: Record<string, unknown> = { customer_name: c.display_name, customer_gst_number: c.gst_number, updated_by: req.userId };
          if (plan.to === 'INDIVIDUAL') {
            const b = withoutGstin(d.billing_address_snapshot);
            const s = withoutGstin(d.shipping_address_snapshot);
            if (b) patch.billing_address_snapshot = b;
            if (s) patch.shipping_address_snapshot = s;
          }
          await this.db.delivery_challans.update(patch, { where: { id: d.id }, transaction });
          await this.db.delivery_challan_activity_logs.create(
            {
              delivery_challan_id: d.id,
              action: 'CUSTOMER_UPDATED',
              old_value: { customer_name: d.customer_name, gst_number: d.customer_gst_number || null },
              new_value: { customer_name: c.display_name, gst_number: c.gst_number, reason },
              changed_by: req.userId,
            },
            { transaction },
          );
          challansUpdated++;
        }
      }

      // 4. History. Until the table exists (scripts/add_customer_activity_logs.sql)
      //    the change still goes through, just unrecorded.
      const { before, after } = historyValues(now, plan);
      let recorded = true;
      try {
        await this.run(
          `INSERT INTO customer_activity_logs (company_id, customer_id, action, old_value, new_value, note, documents, changed_by, created_at)
           VALUES (:c, :cu, 'TYPE_CHANGED', :o, :n, :note, :docs, :u, NOW())`,
          { c: req.companyId, cu: customerId, o: JSON.stringify(before), n: JSON.stringify(after), note: plan.note, docs: quotationsUpdated + challansUpdated, u: req.userId },
          transaction,
        );
      } catch (e: any) {
        if (e?.original?.errno !== NO_TABLE && e?.parent?.errno !== NO_TABLE) throw e;
        recorded = false;
        log.warn('customer_activity_logs is missing — run scripts/add_customer_activity_logs.sql');
      }

      await transaction.commit();

      const docsDone = quotationsUpdated + challansUpdated;
      const warnings: string[] = [];
      if (plan.to === 'BUSINESS' && c.gst_number) {
        const others = await this.sameGstin(c.gst_number, req.companyId, customerId);
        warnings.push(...checkGstin(c.gst_number, { billingState: this.billingState(now), others }).warnings);
      }
      log.info('Customer type changed', { from, to: c.customer_type, quotationsUpdated, challansUpdated });
      return {
        success: true,
        message: `${c.display_name} is now ${c.customer_type === 'BUSINESS' ? 'a business' : 'an individual'}${docsDone ? ` — ${docsDone} open document${docsDone === 1 ? '' : 's'} updated too` : ''}`,
        data: {
          customer_id: customerId,
          from,
          to: c.customer_type,
          quotations_updated: quotationsUpdated,
          challans_updated: challansUpdated,
          archived_contacts: plan.to === 'INDIVIDUAL' ? plan.archiveContactIds.length : 0,
          archived_addresses: plan.to === 'INDIVIDUAL' ? plan.archiveAddressIds.length : 0,
          recorded,
          warnings,
        },
      };
    } catch (error) {
      await transaction.rollback().catch(() => {});
      log.error('Change type failed', error);
      return fail('Could not change the customer type. Please try again.', 500);
    }
  }

  // ── GET /customer/:id/history ────────────────────────────────────────────

  async history(customerId: number, req: TypeRequester): Promise<TypeResult> {
    const log = this.appLogger.forContext('CustomerTypeService', 'history', { companyId: req.companyId, customerId });
    try {
      const [owned] = await this.sel(`SELECT id FROM customers WHERE id = :id AND company_id = :c`, { id: customerId, c: req.companyId });
      if (!owned) return fail('Customer not found', 404);
      let rows: any[] = [];
      try {
        rows = await this.sel(
          `SELECT l.id, l.action, l.old_value, l.new_value, l.note, l.documents,
                  DATE_FORMAT(l.created_at, '%Y-%m-%dT%H:%i:%s') AS at,
                  TRIM(CONCAT(COALESCE(u.first_name, ''), ' ', COALESCE(u.last_name, ''))) AS by_name
             FROM customer_activity_logs l LEFT JOIN users u ON u.id = l.changed_by
            WHERE l.company_id = :c AND l.customer_id = :id
            ORDER BY l.id DESC LIMIT 50`,
          { c: req.companyId, id: customerId },
        );
      } catch (e: any) {
        if (e?.original?.errno !== NO_TABLE && e?.parent?.errno !== NO_TABLE) throw e;
      }
      const json = (v: unknown) => {
        try {
          return typeof v === 'string' ? JSON.parse(v) : v ?? null;
        } catch {
          return null;
        }
      };
      return {
        success: true,
        message: 'History',
        data: rows.map((r) => {
          const before = json(r.old_value) || {};
          const after = json(r.new_value) || {};
          return {
            id: Number(r.id),
            action: r.action,
            label: r.action === 'TYPE_CHANGED' ? changeLabel(before.customer_type, after.customer_type) : r.action,
            at: r.at,
            by: r.by_name || null,
            note: r.note || null,
            documents: Number(r.documents) || 0,
            before,
            after,
          };
        }),
      };
    } catch (error) {
      log.error('History failed', error);
      return fail('Could not load the history', 500);
    }
  }
}
