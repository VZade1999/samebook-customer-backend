import { BadRequestException, HttpException, Inject, Injectable } from '@nestjs/common';
import {
  Op,
  QueryTypes,
  Transaction,
  WhereOptions,
  Includeable,
  literal,
} from 'sequelize';
import { fullyBilledSql, liveInvoiceSql } from '../invoice/billing.rules';

import { AppLogger } from '../common/logger/logger.service';
import { DocumentType } from '../common/enums/document-type.enum';
import { generateDocumentNumber } from '../common/utils/document-number.util';
import {
  quotations,
  quotationsAttributes,
  quotationsCreationAttributes,
} from '../models/quotations';
import { quotation_items } from '../models/quotation-items';
import { quotation_versions } from '../models/quotation-versions';
import { customers } from '../models/customers';
import { companies } from '../models/companies';
import { users } from '../models/users';

import { CreateQuotationDto } from './dto/createQuotation.dto';
import { UpdateQuotationDto } from './dto/updateQuotation.dto';
import { QuotationsListDto } from './dto/quotationsList.dto';
import { QuotationItemDto } from './dto/quotationItems.dto';
import { QuotationMapper } from './quotation.mapper';
import { IServiceResponse } from './api-response.interface';
import { quotation_activity_logs } from '../models/quotation-activity-logs';
import { customer_contacts } from '../models/customer_contacts';
import { customer_addresses } from '../models/customer_addresses';
import { CurrentUser } from '../common/interfaces/urrent-user.interface';
import {
  TaxType,
  determineTaxType,
  getStateCodeFromGstin,
  getStateCodeFromName,
  placeOfSupplyCode,
  stateCodeOf,
} from '../common/gst-state.util';
import { DocumentSeriesService } from '../document-series/document-series.service';
import { DEFAULT_TZ_MINUTES, addDays, parseTz, todayIn } from '../dashboard/dashboard.rules';
import { companyTaxesTransport } from '../common/transport-gst';
import { quotationTotals, snapshotState } from './quotation-totals.rules';
import { applyTaxType as splitGstForStates } from '../invoice/billing.rules';
import {
  APPROVED_STATUSES,
  EXPIRING_DAYS,
  LIVE_SQL,
  ListFilter,
  OPEN_STAGES,
  QUOTE_DATE_SQL,
  STAGE_SQL,
  Sort,
  approveBlocker,
  buildSummary,
  closeBlocker,
  closeReasonLabel,
  editBlocker,
  parseClose,
  parseListFilter,
  parsePo,
  parseSort,
  poBlocker,
  reopenBlocker,
  reopenStatus,
  summaryWindow,
} from './quotation-insights.rules';

@Injectable()
export class QuotationService {
  private readonly Quotations: typeof quotations;
  private readonly QuotationItems: typeof quotation_items;
  private readonly QuotationVersions: typeof quotation_versions;
  private readonly QuotationActivityLogs: typeof quotation_activity_logs;
  private readonly Customers: typeof customers;
  private readonly Companies: typeof companies;
  private readonly Users: typeof users;
  private readonly CustomerContacts: typeof customer_contacts;
  private readonly CustomerAddresses: typeof customer_addresses;
  private readonly CompanyLocations: any;

  constructor(
    @Inject('DATABASE_CONNECTION')
    private dbProvider: any,

    private readonly appLogger: AppLogger,
    private readonly documentSeries: DocumentSeriesService,
  ) {
    this.Quotations = this.dbProvider.db.quotations;
    this.QuotationItems = this.dbProvider.db.quotation_items;
    this.QuotationVersions = this.dbProvider.db.quotation_versions;
    this.QuotationActivityLogs = this.dbProvider.db.quotation_activity_logs;
    this.Customers = this.dbProvider.db.customers;
    this.Companies = this.dbProvider.db.companies;
    this.Users = this.dbProvider.db.users;
    this.CustomerContacts = this.dbProvider.db.customer_contacts;
    this.CustomerAddresses = this.dbProvider.db.customer_addresses;
    this.CompanyLocations = this.dbProvider.db.company_locations;
  }

  private getLog(operation: string, meta: Record<string, unknown> = {}) {
    return this.appLogger.forContext('QuotationService', operation, meta);
  }

  // Authoritative CGST/SGST vs IGST determination: never trust the tax split
  // the client sends, always resolve it server-side from the seller's actual
  // GST-registered state (company default, or a specific branch location if
  // this document is issued under one) vs. the buyer's place of supply (a GST
  // state code — see placeOfSupplyCode).
  private async resolveTaxType(
    companyId: number | undefined,
    issuingLocationId: number | undefined | null,
    buyerStateCode: string | null,
  ): Promise<TaxType> {
    let sellerStateCode: string | null = null;

    if (issuingLocationId) {
      const location = await this.CompanyLocations?.findOne({
        where: { id: issuingLocationId, company_id: companyId },
      });
      if (location) {
        sellerStateCode =
          location.gst_state_code ||
          getStateCodeFromGstin(location.gst_no) ||
          getStateCodeFromName(location.address_state) ||
          null;
      }
    }

    if (!sellerStateCode && companyId) {
      const company = await this.Companies.findByPk(companyId);
      if (company) {
        sellerStateCode =
          (company as any).gst_state_code ||
          getStateCodeFromGstin(company.gst_no) ||
          null;
      }
    }

    return determineTaxType(sellerStateCode, buyerStateCode);
  }

  /** A "place of supply" the person sent that isn't a known state (null = fine). */
  private badPlaceOfSupply(v: unknown): string | null {
    if (v === undefined || v === null || String(v).trim() === '') return null;
    return stateCodeOf(v) ? null : 'Choose a valid state for the place of supply';
  }

  // Zeroes out whichever of CGST+SGST / IGST doesn't apply to the resolved
  // tax type. When only the other kind was given (e.g. an edit that sends no
  // rates, after the states were judged differently), the same total rate is
  // split the right way instead of silently dropping the GST — the invoices'
  // rule (billing.rules.ts applyTaxType).
  private applyTaxType(
    taxType: TaxType,
    cgstPercent?: number,
    sgstPercent?: number,
    igstPercent?: number,
  ) {
    const r = splitGstForStates(taxType, { cgst: cgstPercent, sgst: sgstPercent, igst: igstPercent });
    return { cgstPercent: r.cgst, sgstPercent: r.sgst, igstPercent: r.igst };
  }

  // Fire-and-forget: keeps the product catalog in sync with whatever the
  // user typed on a quotation line item, WITHOUT the caller awaiting it —
  // callers invoke this without `await` right after their own transaction
  // commits, so a slow or failing sync never delays or fails the
  // create/update quotation response. Runs outside that transaction
  // entirely (it's a separate, best-effort side effect, not something the
  // quotation's durability should depend on). One bad item is logged and
  // skipped rather than aborting the rest of the batch.
  //
  // Matching is by product name (case-insensitive) within the company,
  // since a quotation line item carries no product_id — this is a
  // reasonable heuristic given the constraints, but note it means renaming
  // a product's name breaks the link (a fresh product row would be
  // created instead of updating the old one).
  private async syncProductsFromItems(
    items: QuotationItemDto[] | undefined,
    companyId: number | undefined,
  ): Promise<void> {
    if (!Array.isArray(items) || items.length === 0 || !companyId) return;

    const Products = this.dbProvider.db.products;
    const log = this.getLog('syncProductsFromItems', { companyId });

    for (const item of items) {
      const name = item.product_name?.trim();
      if (!name) continue;

      try {
        const existing = await Products.findOne({
          where: {
            company_id: companyId,
            name: { [Op.like]: name },
            is_active: 1,
          },
        });

        if (existing) {
          const updates: Record<string, any> = {};
          // product_code doubles as this app's HSN code (see QuotationItems.tsx).
          if (item.hsn_code !== undefined && item.hsn_code !== existing.product_code) {
            updates.product_code = item.hsn_code;
          }
          if (item.unit !== undefined && item.unit !== existing.unit) {
            updates.unit = item.unit;
          }
          if (item.rate !== undefined && Number(item.rate) !== Number(existing.price)) {
            updates.price = item.rate;
          }
          if (Object.keys(updates).length > 0) {
            await existing.update(updates);
            log.info('Synced existing product from quotation item', {
              productId: existing.id,
              updates,
            });
          }
        } else {
          const created = await Products.create({
            company_id: companyId,
            name,
            product_code: item.hsn_code || null,
            unit: item.unit || null,
            price: item.rate || 0,
            is_active: 1,
          });
          log.info('Created new product from quotation item', {
            productId: created.id,
            name,
          });
        }
      } catch (err) {
        log.error('Failed to sync product from quotation item — skipping', err as Error, {
          productName: name,
        });
      }
    }
  }

  private buildSearchFilters(
    query: QuotationsListDto,
  ): WhereOptions<quotationsAttributes> {
    const conditions: WhereOptions<quotationsAttributes>[] = [];
    if (query.status) {
      conditions.push({
        status: query.status,
        has_invoice: false,
      });
    }

    if (query.search?.trim()) {
      conditions.push({
        [Op.or]: [
          {
            quotation_number: {
              [Op.like]: `%${query.search}%`,
            },
          },
          {
            status: {
              [Op.like]: `%${query.search}%`,
            },
          },
          {
            customer_name: {
              [Op.like]: `%${query.search}%`,
            },
          },
          {
            contact_person_name: {
              [Op.like]: `%${query.search}%`,
            },
          },
          {
            contact_person_email: {
              [Op.like]: `%${query.search}%`,
            },
          },
          {
            contact_person_phone: {
              [Op.like]: `%${query.search}%`,
            },
          },
          {
            customer_po_number: {
              [Op.like]: `%${query.search}%`,
            },
          },
        ],
      });
    }

    return conditions.length > 0 ? { [Op.and]: conditions } : {};
  }

  // ── Quotation page list: live rows, stage filters, sort ──────────────────
  /** Soft-deleted quotations and other document types never show. */
  private liveConditions(): WhereOptions<quotationsAttributes>[] {
    return [
      { [Op.or]: [{ status: { [Op.ne]: 'DELETED' } }, { status: null }] },
      { [Op.or]: [{ document_type: 'QT' }, { document_type: null }] },
    ] as any;
  }

  /** Mirrors STAGE_SQL in quotation-insights.rules.ts. */
  private stageConditions(filter: ListFilter, today: string): WhereOptions<quotationsAttributes>[] {
    const notInvoiced: any = { [Op.or]: [{ has_invoice: false }, { has_invoice: null }] };
    const draft: any = { [Op.or]: [{ status: { [Op.in]: ['DRAFT', ''] } }, { status: null }] };
    const open: any = {
      [Op.or]: [{ status: { [Op.in]: ['DRAFT', '', 'SENT', ...APPROVED_STATUSES] } }, { status: null }],
    };
    switch (filter) {
      case 'INVOICED':
        return [{ has_invoice: true } as any];
      case 'DRAFT':
        return [notInvoiced, draft];
      case 'APPROVED':
        return [notInvoiced, { status: { [Op.in]: APPROVED_STATUSES } } as any];
      case 'EXPIRING':
        return [notInvoiced, open, { validity_date: { [Op.between]: [today, addDays(today, EXPIRING_DAYS)] } } as any];
      case 'LAPSED':
        return [notInvoiced, open, { validity_date: { [Op.lt]: today } } as any];
      default:
        // SENT, REJECTED, EXPIRED
        return [notInvoiced, { status: filter } as any];
    }
  }

  private listOrder(sort: Sort, filter: ListFilter | null): any[] {
    // The attention views read best by date unless a sort was picked.
    if (sort === 'newest' && filter === 'EXPIRING') return [['validity_date', 'ASC'], ['grand_total', 'DESC']];
    if (sort === 'newest' && filter === 'LAPSED') return [['validity_date', 'DESC'], ['id', 'DESC']];
    switch (sort) {
      case 'oldest':
        return [['created_at', 'ASC'], ['id', 'ASC']];
      case 'value_high':
        return [['grand_total', 'DESC'], ['id', 'DESC']];
      case 'value_low':
        return [['grand_total', 'ASC'], ['id', 'DESC']];
      default:
        return [['created_at', 'DESC'], ['id', 'DESC']];
    }
  }

  /**
   * Figures for the quotation page: stage totals, the open pipeline, what is
   * about to expire, the last six months and the biggest customers. Computed
   * live in SQL (billing data is never cached), in the caller's time zone.
   */
  async getSummary(companyId: number, tzRaw: unknown): Promise<IServiceResponse> {
    const log = this.getLog('getSummary', { companyId });
    try {
      const tz = parseTz(tzRaw);
      const today = todayIn(new Date(), tz);
      const { from, soon, prevFrom, prevTo } = summaryWindow(today);
      const replacements = { c: companyId, tz, today, soon, from, prevFrom, prevTo };
      const rows = (sql: string): Promise<any[]> =>
        this.dbProvider.sequelize.query(sql, { replacements, type: QueryTypes.SELECT });
      const openList = OPEN_STAGES.map((s) => `'${s}'`).join(', ');

      const [stageRows, monthRows, expiringRows, customerRows, prevRows, closedRows] = await Promise.all([
        rows(`
          SELECT stage, COUNT(*) AS n, COALESCE(SUM(v), 0) AS v,
                 COALESCE(SUM(is_open AND vd < :today), 0) AS lapsed_n,
                 COALESCE(SUM(CASE WHEN is_open AND vd < :today THEN v END), 0) AS lapsed_v,
                 COALESCE(SUM(is_open AND vd BETWEEN :today AND :soon), 0) AS soon_n,
                 COALESCE(SUM(CASE WHEN is_open AND vd BETWEEN :today AND :soon THEN v END), 0) AS soon_v,
                 COALESCE(SUM(stage IN ('sent', 'approved') AND (vd IS NULL OR vd >= :today)), 0) AS pipe_n,
                 COALESCE(SUM(CASE WHEN stage IN ('sent', 'approved') AND (vd IS NULL OR vd >= :today) THEN v END), 0) AS pipe_v
          FROM (
            SELECT ${STAGE_SQL} AS stage, COALESCE(q.grand_total, 0) AS v, q.validity_date AS vd,
                   ${STAGE_SQL} IN (${openList}) AS is_open
            FROM quotations q
            WHERE q.company_id = :c AND ${LIVE_SQL}
          ) x
          GROUP BY stage`),
        rows(`
          SELECT DATE_FORMAT(d, '%Y-%m') AS m, COUNT(*) AS n, COALESCE(SUM(v), 0) AS v,
                 COALESCE(SUM(stage = 'invoiced'), 0) AS inv_n,
                 COALESCE(SUM(CASE WHEN stage = 'invoiced' THEN v END), 0) AS inv_v
          FROM (
            SELECT ${QUOTE_DATE_SQL} AS d, COALESCE(q.grand_total, 0) AS v, ${STAGE_SQL} AS stage
            FROM quotations q
            WHERE q.company_id = :c AND ${LIVE_SQL}
          ) x
          WHERE d BETWEEN :from AND :today
          GROUP BY m`),
        rows(`
          SELECT q.id, q.quotation_number, q.customer_name,
                 DATE_FORMAT(q.validity_date, '%Y-%m-%d') AS validity_date,
                 q.grand_total, ${STAGE_SQL} AS stage
          FROM quotations q
          WHERE q.company_id = :c AND ${LIVE_SQL}
            AND ${STAGE_SQL} IN (${openList})
            AND q.validity_date BETWEEN :today AND :soon
          ORDER BY q.validity_date ASC, q.grand_total DESC
          LIMIT 6`),
        rows(`
          SELECT MAX(q.customer_id) AS id, MAX(q.customer_name) AS name, COUNT(*) AS n,
                 COALESCE(SUM(q.grand_total), 0) AS v,
                 COALESCE(SUM(CASE WHEN ${STAGE_SQL} = 'invoiced' THEN q.grand_total END), 0) AS won
          FROM quotations q
          WHERE q.company_id = :c AND ${LIVE_SQL}
          GROUP BY COALESCE(CAST(q.customer_id AS CHAR), q.customer_name)
          ORDER BY v DESC
          LIMIT 5`),
        rows(`
          SELECT COUNT(*) AS n, COALESCE(SUM(v), 0) AS v
          FROM (
            SELECT ${QUOTE_DATE_SQL} AS d, COALESCE(q.grand_total, 0) AS v
            FROM quotations q
            WHERE q.company_id = :c AND ${LIVE_SQL}
          ) x
          WHERE d BETWEEN :prevFrom AND :prevTo`),
        rows(`
          SELECT q.status AS outcome, q.close_reason AS reason, COUNT(*) AS n, COALESCE(SUM(q.grand_total), 0) AS v
          FROM quotations q
          WHERE q.company_id = :c AND ${LIVE_SQL}
            AND q.status IN ('REJECTED', 'EXPIRED') AND COALESCE(q.has_invoice, 0) = 0
          GROUP BY q.status, q.close_reason`),
      ]);

      return {
        success: true,
        message: 'Quotation summary',
        data: buildSummary({ today, prevToDate: prevRows[0], stageRows, monthRows, expiringRows, customerRows, closedRows }),
      };
    } catch (error) {
      log.error('Failed to build the quotation summary', error as Error);
      return { success: false, message: 'Failed to load the quotation summary', data: null };
    }
  }

  private buildQuotationIncludeRelations(): Includeable[] {
    return [
      {
        model: this.QuotationItems,
        as: 'items',
      },

      {
        model: this.Customers,
        as: 'customer',

        attributes: [
          'id',
          'customer_type',
          'display_name',
          'company_name',
          'gst_number',
          'website',
          'industry',
          'notes',
          'po_required',
        ],

        include: [
          {
            model: this.CustomerContacts,
            as: 'contacts',

            where: {
              is_active: 1,
            },

            required: false,

            attributes: [
              'id',
              'first_name',
              'last_name',
              'email',
              'phone',
              'department',
              'designation',
              'is_primary',
            ],
          },

          {
            model: this.CustomerAddresses,
            as: 'addresses',

            where: {
              is_active: 1,
            },

            required: false,

            attributes: [
              'id',
              'address_type',
              'label',
              'gst_number',
              'address_line_1',
              'address_line_2',
              'city',
              'state',
              'country',
              'postal_code',
              'is_primary',
            ],
          },
        ],
      },

      {
        model: this.Users,
        as: 'created_by_user',

        attributes: ['id', 'first_name', 'last_name', 'email'],
      },

      {
        model: this.Users,
        as: 'updated_by_user',

        attributes: ['id', 'first_name', 'last_name', 'email'],
      },
    ];
  }

  private buildQuotationDetailIncludes(): Includeable[] {
    return [
      ...this.buildQuotationIncludeRelations(),
      {
        model: this.QuotationVersions,
        as: 'versions',
        include: [
          {
            model: this.Users,
            as: 'changed_by_user',
            attributes: ['id', 'first_name', 'last_name', 'email'],
          },
        ],
      },
    ];
  }

  private buildItemPayloads(
    items: QuotationItemDto[],
    quotationId: number,
  ): Array<{
    quotation_id: number;
    product_name: string;
    description?: string;
    hsn_code?: string;
    unit?: string;
    qty?: number;
    rate?: number;
    discount_percent?: number;
    discount_amount?: number;
    discounted_rate?: number;
    total: number;
  }> {
    return items.map((item) => {
      const lineSubtotal = Number((item.qty || 0) * (item.rate || 0));
      const lineDiscount = Number(
        ((item.discount_percent ?? 0) / 100) * lineSubtotal,
      );
      const discountedLineTotal = Number(lineSubtotal - lineDiscount);
      const discountedRate =
        item.qty && item.qty > 0 ? discountedLineTotal / item.qty : 0;

      return {
        quotation_id: quotationId,
        product_name: item.product_name,
        description: item.description,
        hsn_code: item.hsn_code,
        unit: item.unit,
        qty: item.qty,
        rate: item.rate,
        discount_percent: item.discount_percent,
        discount_amount: Number(lineDiscount.toFixed(2)),
        discounted_rate: Number(discountedRate.toFixed(2)),
        total: Number(discountedLineTotal.toFixed(2)),
      };
    });
  }

  // Compute totals for a quotation from its items and overall adjustments
  // (quotation-totals.rules.ts). `transportGst`: the company charges GST on
  // transport (companies.transport_gst).
  private computeTotalsFromItems(
    items: QuotationItemDto[],
    overallDiscount: number | undefined,
    transportCharges: number | undefined,
    cgstPercent: number | undefined,
    sgstPercent: number | undefined,
    igstPercent: number | undefined,
    transportGst: boolean,
  ) {
    return quotationTotals(items, overallDiscount, transportCharges, cgstPercent, sgstPercent, igstPercent, transportGst);
  }

  private buildCreateQuotationPayload(
    data: CreateQuotationDto,
    transportGst: boolean,
  ): quotationsCreationAttributes {
    // compute totals from items to avoid trusting client calculations
    const totals = this.computeTotalsFromItems(
      data.items || [],
      data.discount_amount,
      data.transport_charges,
      data.cgst_percent,
      data.sgst_percent,
      data.igst_percent,
      transportGst,
    );

    return {
      company_id: data.company_id,
      quotation_number: data.quotation_number || '',
      document_type: data.document_type || DocumentType.QUOTATION,
      daily_sequence: data.daily_sequence,
      overall_sequence: data.overall_sequence,
      customer_id: data.customer_id,
      quotation_date: data.quotation_date
        ? new Date(data.quotation_date)
        : undefined,
      validity_date: data.validity_date
        ? new Date(data.validity_date)
        : undefined,
      status: 'DRAFT',
      sub_total: totals.sub_total,
      discount_percent: totals.discount_percent,
      discount_amount: totals.discount_amount,
      cgst_percent: totals.cgst_percent,
      cgst_amount: totals.cgst_amount,
      sgst_percent: totals.sgst_percent,
      sgst_amount: totals.sgst_amount,
      igst_percent: totals.igst_percent,
      igst_amount: totals.igst_amount,
      transport_charges: totals.transport_charges,
      transport_gst: totals.transport_gst,
      grand_total: totals.grand_total,
      notes: data.notes,
      terms_conditions: data.terms_conditions,
      place_of_supply_state_id: data.place_of_supply_state_id,
      place_of_supply_code: (data as any).place_of_supply_code ?? null,
      issuing_location_id: data.issuing_location_id,
      created_by: data.user_id,
      updated_by: data.user_id,
      contact_person_id: data.contact_person_id,
      billing_address_id: data.billing_address_id,
      shipping_address_id: data.shipping_address_id,
      customer_name: data.customer_name,
      customer_type: data.customer_type as 'INDIVIDUAL' | 'BUSINESS',
      customer_gst_number: data.customer_gst_number,
      contact_person_name: data.contact_person_name,
      contact_person_email: data.contact_person_email,
      contact_person_phone: data.contact_person_phone,
      billing_address_snapshot: data.billing_address_snapshot,
      shipping_address_snapshot: data.shipping_address_snapshot,
      business_details_snapshot: data.business_details_snapshot,
      payment_details_snapshot: (() => {
        if (
          data.payment_details_snapshot === undefined ||
          data.payment_details_snapshot === null
        ) {
          return undefined;
        }

        if (typeof data.payment_details_snapshot === 'string') {
          try {
            return JSON.parse(data.payment_details_snapshot);
          } catch {
            return data.payment_details_snapshot;
          }
        }

        return data.payment_details_snapshot;
      })(),
    };
  }

  private async generateQuotationNumber(
    companyId: number,
    transaction?: Transaction,
    seriesId?: number,
  ): Promise<{
    quotationNumber: string;
    dailySequence: number;
    overallSequence: number;
  }> {
    const company = await this.Companies.findByPk(companyId, {
      transaction,
      lock: transaction ? transaction.LOCK.UPDATE : undefined,
    });

    if (!company) {
      throw new Error(`Company not found for id=${companyId}`);
    }

    const companyPrefix =
      company.company_prefix?.trim().toUpperCase() ||
      company.name?.trim().substring(0, 4).toUpperCase() ||
      'COMP';

    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);

    const tomorrowStart = new Date(todayStart);
    tomorrowStart.setDate(tomorrowStart.getDate() + 1);

    const [dailyResult] = await this.dbProvider.sequelize.query(
      `SELECT COUNT(*) AS daily_count
       FROM quotations
       WHERE company_id = :companyId
         AND document_type = :documentType
         AND created_at >= :todayStart
         AND created_at < :tomorrowStart
       FOR UPDATE`,
      {
        replacements: {
          companyId,
          documentType: DocumentType.QUOTATION,
          todayStart,
          tomorrowStart,
        },
        transaction,
        type: QueryTypes.SELECT,
      },
    );

    const dailySequence = Number((dailyResult as any).daily_count || 0) + 1;

    const [overallResult] = await this.dbProvider.sequelize.query(
      `SELECT COALESCE(MAX(overall_sequence), 0) AS max_overall
       FROM quotations
       WHERE company_id = :companyId
         AND document_type = :documentType
       FOR UPDATE`,
      {
        replacements: {
          companyId,
          documentType: DocumentType.QUOTATION,
        },
        transaction,
        type: QueryTypes.SELECT,
      },
    );

    const overallSequence = Number((overallResult as any).max_overall || 0) + 1;

    // The company's own numbering series, when it has one (company row locked above).
    const issued = transaction
      ? await this.documentSeries.issue(companyId, 'QUOTATION', transaction, seriesId)
      : null;
    if (issued) {
      return { quotationNumber: issued.number, dailySequence, overallSequence };
    }

    const quotationNumber = generateDocumentNumber(
      DocumentType.QUOTATION,
      companyPrefix,
      dailySequence,
      overallSequence,
    );

    return {
      quotationNumber,
      dailySequence,
      overallSequence,
    };
  }

  private async createVersionSnapshot(
    quotation: quotations,
    actionType: string,
    changedBy: number | undefined,
    transaction: Transaction,
  ) {
    const quotationItems = await this.QuotationItems.findAll({
      where: { quotation_id: quotation.id },
      transaction,
    });

    return this.QuotationVersions.create(
      {
        quotation_id: quotation.id,
        version_number: quotation.version_number || 1,
        quotation_snapshot: {
          quotation: quotation.toJSON(),
          items: quotationItems.map((item) => item.toJSON()),
        },
        action_type: actionType,
        changed_by: changedBy,
      },
      { transaction },
    );
  }

  private async createActivityLog(
    quotationId: number,
    action: string,
    oldValue: object | null | undefined,
    newValue: object | null | undefined,
    changedBy: number | undefined,
    transaction: Transaction,
  ) {
    return this.QuotationActivityLogs.create(
      {
        quotation_id: quotationId,
        action,
        old_value: oldValue ?? undefined,
        new_value: newValue ?? undefined,
        changed_by: changedBy,
      },
      { transaction },
    );
  }

  // Tenant guard: loads a customer only if it belongs to the given company,
  // together with its contacts/addresses so referenced ids can be checked.
  private async findCompanyCustomer(
    customerId: number | undefined | null,
    companyId: number | undefined | null,
    transaction?: Transaction,
  ): Promise<customers | null> {
    if (customerId == null || companyId == null) return null;
    return this.Customers.findOne({
      where: { id: customerId, company_id: companyId },
      include: [
        {
          model: this.CustomerContacts,
          as: 'contacts',
        },
        {
          model: this.CustomerAddresses,
          as: 'addresses',
        },
      ],
      transaction,
    });
  }

  // True when every non-null contact/address id belongs to the given customer.
  private customerOwnsRefs(
    customer: customers,
    contactId?: number | null,
    billingAddressId?: number | null,
    shippingAddressId?: number | null,
  ): boolean {
    const owns = (list: any[] | undefined, refId?: number | null) =>
      refId == null ||
      (list || []).some((row: any) => Number(row.id) === Number(refId));
    return (
      owns((customer as any).contacts, contactId) &&
      owns((customer as any).addresses, billingAddressId) &&
      owns((customer as any).addresses, shippingAddressId)
    );
  }

  // Tenant guard for issuing_location_id taken from the request body.
  private async isCompanyLocation(
    locationId: number | undefined | null,
    companyId: number,
    transaction?: Transaction,
  ): Promise<boolean> {
    if (locationId == null) return true;
    if (!this.CompanyLocations) return false;
    const location = await this.CompanyLocations.findOne({
      where: { id: locationId, company_id: companyId },
      transaction,
    });
    return Boolean(location);
  }

  private async fetchQuotationById(
    id: number,
    transaction?: Transaction,
  ): Promise<quotations | null> {
    return this.Quotations.findByPk(id, {
      attributes: { include: this.linkAttributes() },
      include: this.buildQuotationDetailIncludes(),
      transaction,
    });
  }

  /**
   * What was sent and billed against the quotation, for the screens: editing
   * locks once it has live challans, "Create invoice" stays while something
   * is left to bill, and ready_challans says how many wait to be billed.
   */
  private linkAttributes(): any[] {
    const self = '`quotations`';
    return [
      [
        literal(
          `(SELECT COUNT(*) FROM delivery_challans dc WHERE dc.company_id = ${self}.company_id AND dc.quotation_id = ${self}.id
             AND dc.is_active = 1 AND dc.status <> 'CANCELLED')`,
        ),
        'live_challans',
      ],
      [
        literal(
          `(SELECT COUNT(*) FROM delivery_challans dc WHERE dc.company_id = ${self}.company_id AND dc.quotation_id = ${self}.id
             AND dc.is_active = 1 AND dc.status IN ('DISPATCHED', 'DELIVERED') AND dc.invoice_id IS NULL)`,
        ),
        'ready_challans',
      ],
      [literal(fullyBilledSql(`${self}.id`)), 'fully_billed'],
    ];
  }

  async getQuotations(
    query: QuotationsListDto,
    currentUser: {
      company_id: number;
      user_id: number;
    },
  ): Promise<IServiceResponse> {
    const log = this.getLog('getQuotations');

    log.info('Fetching quotations list', {
      companyId: currentUser.company_id,
      filters: query,
    });

    try {
      // =========================================
      // PAGINATION
      // =========================================

      const page = Number(query.page) > 0 ? Number(query.page) : 1;

      const limit =
        Number(query.limit) > 0 && Number(query.limit) <= 100
          ? Number(query.limit)
          : 10;

      const offset = (page - 1) * limit;

      // =========================================
      // FILTERS: live rows only (deleted ones are gone), an optional
      // stage / attention view, and the search box.
      // =========================================

      const today = todayIn(new Date(), parseTz(query.tz));
      const filter = parseListFilter(query.status);
      const sort = parseSort(query.sort);
      const search = this.buildSearchFilters({ search: query.search } as QuotationsListDto);

      const whereClause: any = {
        company_id: currentUser.company_id,
        [Op.and]: [
          ...this.liveConditions(),
          ...(filter ? this.stageConditions(filter, today) : []),
          ...(Object.keys(search).length || Object.getOwnPropertySymbols(search).length ? [search] : []),
        ],
      };

      log.debug('Executing quotation query', {
        page,
        limit,
        offset,
        filter,
        sort,
      });

      // =========================================
      // QUERY
      // =========================================

      // Keep customer include only for display purposes; filtering is snapshot-driven on quotations.
      const includeRelations = this.buildQuotationIncludeRelations();

      const [statusCounts, result] = await Promise.all([
        this.Quotations.findAll({
          attributes: [
            'status',
            [
              this.dbProvider.sequelize.fn(
                'COUNT',
                this.dbProvider.sequelize.col('id'),
              ),
              'count',
            ],
          ],

          where: {
            company_id: currentUser.company_id,
            [Op.and]: this.liveConditions(),
          },

          group: ['status'],

          raw: true,
        }),
        this.Quotations.findAndCountAll({
          where: whereClause,

          attributes: { include: this.linkAttributes() },

          include: includeRelations,

          distinct: true,

          order: this.listOrder(sort, filter),

          limit,

          offset,
        }),
      ]);

      const statusSummary = {
        DRAFT: 0,
        SENT: 0,
        APPROVED: 0,
        REJECTED: 0,
        EXPIRED: 0,
        INVOICED: 0,
      };

      statusCounts.forEach((item: any) => {
        statusSummary[item.status] = Number(item.count);
      });

      const total = Number(result.count) || 0;

      const totalPages = total > 0 ? Math.ceil(total / limit) : 0;

      log.info('Quotations fetched successfully', {
        total,
        fetched: result.rows.length,
        page,
        totalPages,
      });

      return {
        success: true,

        message: 'Quotations fetched successfully',

        data: {
          rows: result.rows,
          statusCounts: statusSummary,
          pagination: {
            total,

            page,

            limit,

            totalPages,

            hasNextPage: page < totalPages,

            hasPrevPage: page > 1,
          },
        },
      };
    } catch (error) {
      log.error('Failed to fetch quotations', error as Error);

      return {
        success: false,

        message: 'Failed to fetch quotations',

        data: {
          rows: [],

          pagination: {
            total: 0,
            page: 1,
            limit: 10,
            totalPages: 0,
            hasNextPage: false,
            hasPrevPage: false,
          },
        },
      };
    }
  }

  async getQuotationsListForInvoice(
    query: QuotationsListDto,
    currentUser: {
      company_id: number;
      user_id: number;
    },
  ): Promise<IServiceResponse> {
    const log = this.getLog('getQuotationsListForInvoice');

    log.info('Fetching quotations list', {
      companyId: currentUser.company_id,
      filters: query,
    });

    try {
      // =========================================
      // PAGINATION
      // =========================================

      const page = Number(query.page) > 0 ? Number(query.page) : 1;

      const limit =
        Number(query.limit) > 0 && Number(query.limit) <= 100
          ? Number(query.limit)
          : 10;

      const offset = (page - 1) * limit;

      // =========================================
      // SEARCH FILTERS
      // =========================================

      const whereClause: any = {
        company_id: currentUser.company_id,

        ...this.buildSearchFilters(query),
      };

      log.debug('Executing quotation query', {
        page,
        limit,
        offset,
        whereClause,
      });

      // =========================================
      // QUERY
      // =========================================

      // Keep customer include only for display purposes; filtering is snapshot-driven on quotations.
      const includeRelations = this.buildQuotationIncludeRelations();

      const result = await this.Quotations.findAndCountAll({
        where: whereClause,

        include: includeRelations,

        distinct: true,

        order: [['created_at', 'DESC']],

        limit,

        offset,
      });

      const total = Number(result.count) || 0;

      const totalPages = total > 0 ? Math.ceil(total / limit) : 0;

      log.info('Quotations fetched successfully', {
        total,
        fetched: result.rows.length,
        page,
        totalPages,
      });

      return {
        success: true,

        message: 'Quotations fetched successfully',

        data: {
          rows: result.rows,

          pagination: {
            total,

            page,

            limit,

            totalPages,

            hasNextPage: page < totalPages,

            hasPrevPage: page > 1,
          },
        },
      };
    } catch (error) {
      log.error('Failed to fetch quotations', error as Error);

      return {
        success: false,

        message: 'Failed to fetch quotations',

        data: {
          rows: [],

          pagination: {
            total: 0,
            page: 1,
            limit: 10,
            totalPages: 0,
            hasNextPage: false,
            hasPrevPage: false,
          },
        },
      };
    }
  }

  async createQuotation(data: CreateQuotationDto): Promise<IServiceResponse> {
    const log = this.getLog('createQuotation', {
      customerId: data.customer_id,
      companyId: data.company_id,
    });
    log.info('Creating quotation');

    const transaction = await this.dbProvider.sequelize.transaction();

    try {
      // Scoped to the caller's company: a customer of another company is
      // reported exactly like a non-existent one.
      const customer = await this.findCompanyCustomer(
        data.customer_id,
        data.company_id,
      );

      if (!customer) {
        await transaction.rollback();
        return {
          success: false,
          message: `Customer with id ${data.customer_id} not found`,
          data: null,
        };
      }

      if (
        !this.customerOwnsRefs(
          customer,
          data.contact_person_id,
          data.billing_address_id,
          data.shipping_address_id,
        ) ||
        !(await this.isCompanyLocation(
          data.issuing_location_id,
          data.company_id,
        ))
      ) {
        await transaction.rollback();
        return {
          success: false,
          message: 'Invalid contact, address or location for this customer',
          data: null,
        };
      }

      const selectedContact = (customer as any).contacts.find(
        (c) => Number(c.id) === Number(data.contact_person_id),
      );

      const billingAddress = (customer as any).addresses.find(
        (a) => Number(a.id) === Number(data.billing_address_id),
      );

      const shippingAddress = (customer as any).addresses.find(
        (a) => Number(a.id) === Number(data.shipping_address_id),
      );

      data.customer_name = customer.display_name;

      data.customer_type = customer.customer_type;

      data.customer_gst_number = customer.gst_number;

      data.contact_person_name = selectedContact
        ? `${selectedContact.first_name} ${selectedContact.last_name}`
        : undefined;

      data.contact_person_email = selectedContact?.email;

      data.contact_person_phone = selectedContact?.phone;

      data.billing_address_snapshot = billingAddress;

      data.shipping_address_snapshot = shippingAddress;

      // The place of supply picked on the form wins — a customer saved without
      // an address used to be charged IGST even when picked in your state.
      const badPlace = this.badPlaceOfSupply(data.place_of_supply);
      if (badPlace) {
        await transaction.rollback();
        return { success: false, message: badPlace, data: null };
      }
      const placeCode = placeOfSupplyCode({
        chosen: data.place_of_supply,
        billingState: billingAddress?.state,
        shippingState: shippingAddress?.state,
        gstin: customer.gst_number,
      });
      (data as any).place_of_supply_code = placeCode;
      const taxType = await this.resolveTaxType(
        data.company_id,
        data.issuing_location_id,
        placeCode,
      );
      const adjustedTax = this.applyTaxType(
        taxType,
        data.cgst_percent,
        data.sgst_percent,
        data.igst_percent,
      );
      data.cgst_percent = adjustedTax.cgstPercent;
      data.sgst_percent = adjustedTax.sgstPercent;
      data.igst_percent = adjustedTax.igstPercent;

      const numberInfo = await this.generateQuotationNumber(
        data.company_id,
        transaction,
        data.series_id,
      );

      data.quotation_number = numberInfo.quotationNumber;
      data.document_type = DocumentType.QUOTATION;
      data.daily_sequence = numberInfo.dailySequence;
      data.overall_sequence = numberInfo.overallSequence;

      const transportGst = await companyTaxesTransport(this.dbProvider.sequelize, data.company_id, transaction);
      const quotationPayload = this.buildCreateQuotationPayload(data, transportGst);
      const quotation = await this.Quotations.create(quotationPayload, {
        transaction,
      });

      if (data.items?.length) {
        const itemsPayload = this.buildItemPayloads(data.items, quotation.id);

        await this.QuotationItems.bulkCreate(itemsPayload, {
          transaction,
        });
      }

      await this.createVersionSnapshot(
        quotation,
        'CREATED',
        data.user_id,
        transaction,
      );

      const createdQuotation = await this.fetchQuotationById(
        quotation.id,
        transaction,
      );

      await this.createActivityLog(
        quotation.id,
        'CREATED',
        null,
        createdQuotation ? createdQuotation.toJSON() : null,
        data.user_id,
        transaction,
      );

      await transaction.commit();

      // Not awaited on purpose — see syncProductsFromItems' comment.
      this.syncProductsFromItems(data.items, data.company_id).catch((err) => {
        log.error('Background product sync failed after quotation create', err as Error);
      });

      log.info('Quotation created successfully', {
        quotationId: quotation.id,
      });

      return {
        success: true,
        message: 'Quotation created successfully',
        data: createdQuotation,
      };
    } catch (error: unknown) {
      await transaction.rollback();
      log.error('Failed to create quotation', error as Error);

      return {
        success: false,
        // e.g. a numbering series that was archived meanwhile
        message:
          error instanceof HttpException ? error.message : 'Failed to create quotation',
        data: null,
      };
    }
  }

  async updateQuotation(
    id: number,
    companyId: number,
    data: UpdateQuotationDto,
  ): Promise<IServiceResponse> {
    const log = this.getLog('updateQuotation', {
      quotationId: id,
    });
    log.info('Updating quotation');

    // Validate before opening the transaction — returning early with an open
    // transaction leaks a pooled DB connection.
    if (
      data.validity_date &&
      new Date(data.validity_date) < new Date(new Date().setHours(0, 0, 0, 0))
    ) {
      return {
        success: true,
        message: 'Validity date must be a future date',
        data: null,
      };
    }

    const transaction = await this.dbProvider.sequelize.transaction();

    try {
      const quotation = await this.Quotations.findByPk(id, {
        include: [
          {
            model: this.QuotationItems,
            as: 'items',
          },
        ],
        transaction,
      });

      if (!quotation || quotation.company_id !== companyId) {
        await transaction.rollback();
        log.warn('Quotation not found', { quotationId: id });

        return {
          success: false,
          message: 'Quotation not found',
          data: null,
        };
      }

      // Tenant guard: any customer/contact/address/location id supplied in
      // the body must belong to this company (and to the target customer).
      if (
        data.customer_id != null ||
        data.contact_person_id != null ||
        data.billing_address_id != null ||
        data.shipping_address_id != null
      ) {
        const refCustomer = await this.findCompanyCustomer(
          data.customer_id ?? quotation.customer_id,
          companyId,
          transaction,
        );
        if (
          !refCustomer ||
          !this.customerOwnsRefs(
            refCustomer,
            data.contact_person_id,
            data.billing_address_id,
            data.shipping_address_id,
          )
        ) {
          await transaction.rollback();
          return {
            success: false,
            message: 'Invalid customer, contact or address',
            data: null,
          };
        }
      }

      if (
        !(await this.isCompanyLocation(
          data.issuing_location_id,
          companyId,
          transaction,
        ))
      ) {
        await transaction.rollback();
        return {
          success: false,
          message: 'Invalid issuing location',
          data: null,
        };
      }

      // Locked once goods were sent or billed against it: an edit rebuilds the
      // items (new ids) and resets the status, which would cut challans and
      // invoices loose from what they were made for.
      const [links]: any[] = await this.dbProvider.sequelize.query(
        `SELECT
           (SELECT COUNT(*) FROM delivery_challans dc
             WHERE dc.company_id = :c AND dc.quotation_id = :id AND dc.is_active = 1 AND dc.status <> 'CANCELLED') AS challans,
           (SELECT COUNT(*) FROM invoices li
             WHERE li.company_id = :c AND ${liveInvoiceSql('li')}
               AND (li.quotation_id = :id OR EXISTS (
                     SELECT 1 FROM invoice_items lii JOIN quotation_items lqi ON lqi.id = lii.quotation_item_id
                      WHERE lii.invoice_id = li.id AND lqi.quotation_id = :id))) AS invoices`,
        { replacements: { id: quotation.id, c: companyId }, type: QueryTypes.SELECT, transaction },
      );
      const locked = editBlocker(links || {});
      if (locked) {
        await transaction.rollback();
        return { success: false, message: locked, data: null };
      }

      const currentVersion = Number(quotation.version_number || 1);
      const changedBy = data.user_id ?? quotation.updated_by;
      const oldSnapshot = quotation.toJSON();

      await this.QuotationVersions.create(
        {
          quotation_id: quotation.id,
          version_number: currentVersion,
          quotation_snapshot: oldSnapshot,
          action_type: 'UPDATED',
          changed_by: changedBy,
        },
        { transaction },
      );

      const updatePayload = QuotationMapper.buildUpdatePayload(
        data,
        currentVersion,
      );

      const shouldRecalcTotals = Boolean(
        (data.items && data.items.length > 0) ||
        data.discount_amount !== undefined ||
        data.transport_charges !== undefined ||
        data.cgst_percent !== undefined ||
        data.sgst_percent !== undefined ||
        data.igst_percent !== undefined ||
        data.billing_address_id !== undefined ||
        data.shipping_address_id !== undefined ||
        data.issuing_location_id !== undefined ||
        data.place_of_supply !== undefined,
      );
      const badPlace = this.badPlaceOfSupply(data.place_of_supply);
      if (badPlace) {
        await transaction.rollback();
        return { success: false, message: badPlace, data: null };
      }

      if (shouldRecalcTotals) {
        const itemsToRecalc =
          data.items && data.items.length > 0
            ? data.items
            : ((quotation as any).items || []).map((item: any) => ({
                product_name: item.product_name,
                qty: item.qty,
                rate: item.rate,
                discount_percent: item.discount_percent,
              }));

        // The place of supply: the one sent with this edit; else a new address
        // sent with it; else the one saved; else the saved addresses or the
        // GSTIN. Saved snapshots come back as JSON text — read them properly,
        // or an edit that doesn't resend the address judges the customer
        // out-of-state.
        const placeCode =
          stateCodeOf(data.place_of_supply) ||
          getStateCodeFromName(snapshotState((updatePayload as any).billing_address_snapshot)) ||
          getStateCodeFromName(snapshotState((updatePayload as any).shipping_address_snapshot)) ||
          stateCodeOf((quotation as any).place_of_supply_code) ||
          placeOfSupplyCode({
            billingState: snapshotState((quotation as any).billing_address_snapshot),
            shippingState: snapshotState((quotation as any).shipping_address_snapshot),
            gstin: (updatePayload as any).customer_gst_number ?? quotation.customer_gst_number,
          });
        (updatePayload as any).place_of_supply_code = placeCode;

        const taxType = await this.resolveTaxType(
          quotation.company_id,
          data.issuing_location_id !== undefined
            ? data.issuing_location_id
            : (quotation as any).issuing_location_id,
          placeCode,
        );

        const adjustedTax = this.applyTaxType(
          taxType,
          data.cgst_percent !== undefined
            ? data.cgst_percent
            : quotation.cgst_percent,
          data.sgst_percent !== undefined
            ? data.sgst_percent
            : quotation.sgst_percent,
          data.igst_percent !== undefined
            ? data.igst_percent
            : quotation.igst_percent,
        );

        // Saving works the totals out again, so they follow the company's
        // current transport-GST setting (an older quotation becomes correct).
        const transportGst = await companyTaxesTransport(this.dbProvider.sequelize, quotation.company_id, transaction);
        const totals = this.computeTotalsFromItems(
          itemsToRecalc,
          data.discount_amount !== undefined
            ? data.discount_amount
            : quotation.discount_amount,
          data.transport_charges !== undefined
            ? data.transport_charges
            : quotation.transport_charges,
          adjustedTax.cgstPercent,
          adjustedTax.sgstPercent,
          adjustedTax.igstPercent,
          transportGst,
        );

        Object.assign(updatePayload, {
          sub_total: totals.sub_total,
          discount_percent: totals.discount_percent,
          discount_amount: totals.discount_amount,
          cgst_percent: totals.cgst_percent,
          cgst_amount: totals.cgst_amount,
          sgst_percent: totals.sgst_percent,
          sgst_amount: totals.sgst_amount,
          igst_percent: totals.igst_percent,
          igst_amount: totals.igst_amount,
          transport_charges: totals.transport_charges,
          transport_gst: totals.transport_gst,
          grand_total: totals.grand_total,
          status: 'DRAFT', // Reset to DRAFT on any change that affects totals
        });
      }

      await quotation.update(updatePayload, { transaction });

      // Replace the items only when new ones are sent — an update without
      // items (e.g. just the notes) used to delete them all.
      if (data.items?.length) {
        await this.QuotationItems.destroy({
          where: { quotation_id: quotation.id },
          transaction,
        });

        const itemsPayload = this.buildItemPayloads(data.items, quotation.id);

        await this.QuotationItems.bulkCreate(itemsPayload, {
          transaction,
        });
      }

      const updatedQuotation = await this.fetchQuotationById(
        quotation.id,
        transaction,
      );

      await this.createActivityLog(
        quotation.id,
        'UPDATED',
        oldSnapshot,
        updatedQuotation ? updatedQuotation.toJSON() : null,
        changedBy,
        transaction,
      );

      await transaction.commit();

      // Not awaited on purpose — see syncProductsFromItems' comment.
      this.syncProductsFromItems(data.items, quotation.company_id).catch((err) => {
        log.error('Background product sync failed after quotation update', err as Error);
      });

      log.info('Quotation updated successfully', {
        quotationId: quotation.id,
      });

      return {
        success: true,
        message: 'Quotation updated successfully',
        data: updatedQuotation,
      };
    } catch (error: unknown) {
      await transaction.rollback();
      log.error('Failed to update quotation', error as Error);

      return {
        success: false,
        message: 'Failed to update quotation',
        data: null,
      };
    }
  }

  async getQuotationDetails(
    id: number,
    companyId: number,
  ): Promise<IServiceResponse> {
    const log = this.getLog('getQuotationDetails', { quotationId: id });
    log.info('Fetching quotation details');

    try {
      const quotation = await this.fetchQuotationById(id);

      if (!quotation || quotation.company_id !== companyId) {
        log.warn('Quotation not found', { quotationId: id });

        return {
          success: false,
          message: 'Quotation not found',
          data: null,
        };
      }

      return {
        success: true,
        message: 'Quotation fetched successfully',
        data: quotation,
      };
    } catch (error: unknown) {
      log.error('Failed to fetch quotation details', error as Error);

      return {
        success: false,
        message: 'Failed to fetch quotation details',
        data: null,
      };
    }
  }

  async getQuotationHistory(
    id: number,
    companyId: number,
  ): Promise<IServiceResponse> {
    const log = this.getLog('getQuotationHistory', { quotationId: id });
    log.info('Fetching quotation history');

    try {
      const quotation = await this.Quotations.findByPk(id);
      if (!quotation || quotation.company_id !== companyId) {
        log.warn('Quotation not found', { quotationId: id });
        return {
          success: false,
          message: 'Quotation not found',
          data: null,
        };
      }

      const history = await this.QuotationVersions.findAll({
        where: {
          quotation_id: id,
        },
        order: [['version_number', 'DESC']],
        include: [
          {
            model: this.Users,
            as: 'changed_by_user',
            attributes: ['id', 'first_name', 'last_name', 'email'],
          },
        ],
      });

      return {
        success: true,
        message: 'Quotation history fetched successfully',
        data: history,
      };
    } catch (error: unknown) {
      log.error('Failed to fetch quotation history', error as Error);

      return {
        success: false,
        message: 'Failed to fetch quotation history',
        data: null,
      };
    }
  }

  async getQuotationTimeline(
    id: number,
    companyId: number,
  ): Promise<IServiceResponse> {
    const log = this.getLog('getQuotationTimeline', { quotationId: id });
    log.info('Fetching quotation timeline');

    try {
      const quotation = await this.Quotations.findByPk(id);
      if (!quotation || quotation.company_id !== companyId) {
        log.warn('Quotation not found', { quotationId: id });
        return {
          success: false,
          message: 'Quotation not found',
          data: null,
        };
      }

      // The activity log (created, edited, sent, approved, closed, reopened…).
      // Edits store whole quotation copies, so the values are only read for
      // close / reopen, where they hold the reason and the customer's remark.
      const rows: any[] = await this.dbProvider.sequelize.query(
        `SELECT l.id, l.action, l.changed_by, l.created_at,
                CASE WHEN l.action IN ('REJECTED', 'EXPIRED', 'REOPENED') THEN l.new_value END AS detail,
                u.first_name, u.last_name, u.email
         FROM quotation_activity_logs l
         LEFT JOIN users u ON u.id = l.changed_by
         WHERE l.quotation_id = :id
         ORDER BY l.created_at DESC, l.id DESC
         LIMIT 200`,
        { replacements: { id }, type: QueryTypes.SELECT },
      );
      const parse = (v: unknown) => {
        if (v === null || v === undefined || typeof v !== 'string') return v ?? null;
        try {
          return JSON.parse(v);
        } catch {
          return null;
        }
      };
      const timeline = rows.map((r) => {
        const detail = parse(r.detail);
        return {
          id: Number(r.id),
          quotation_id: id,
          action_type: r.action,
          changed_by: r.changed_by,
          created_at: r.created_at,
          changed_by_user: r.changed_by ? { id: r.changed_by, first_name: r.first_name, last_name: r.last_name, email: r.email } : null,
          detail: detail
            ? {
                status: detail.status ?? null,
                previous_status: detail.previous_status ?? null,
                reason: detail.reason ?? null,
                reason_label: detail.reason_label ?? closeReasonLabel(detail.status, detail.reason),
                remark: detail.remark ?? null,
              }
            : null,
        };
      });

      return {
        success: true,
        message: 'Quotation timeline fetched successfully',
        data: timeline,
      };
    } catch (error: unknown) {
      log.error('Failed to fetch quotation timeline', error as Error);

      return {
        success: false,
        message: 'Failed to fetch quotation timeline',
        data: null,
      };
    }
  }

  async sendQuotation(
    id: number,
    companyId: number,
    userId?: number,
  ): Promise<IServiceResponse> {
    const log = this.getLog('sendQuotation', { quotationId: id });
    log.info('Sending quotation');

    const transaction = await this.dbProvider.sequelize.transaction();

    try {
      const quotation = await this.Quotations.findByPk(id, {
        transaction,
      });

      if (!quotation || quotation.company_id !== companyId) {
        await transaction.rollback();
        log.warn('Quotation not found', { quotationId: id });

        return {
          success: false,
          message: 'Quotation not found',
          data: null,
        };
      }

      // Only DRAFT (send) and SENT (resend) quotations can be sent. Sending an
      // approved/invoiced/deleted quotation would silently push it back to
      // SENT — e.g. an approved quotation that already has delivery challans.
      if (!['DRAFT', 'SENT'].includes(quotation.status ?? '') || quotation.has_invoice) {
        await transaction.rollback();
        log.warn('Quotation cannot be sent in its current status', {
          quotationId: id,
          status: quotation.status,
        });

        return {
          success: false,
          message: `Quotation cannot be sent in status ${quotation.status}`,
          data: null,
        };
      }

      const currentVersion = Number(quotation.version_number || 1);
      const changedBy = userId ?? quotation.updated_by;

      await this.QuotationVersions.create(
        {
          quotation_id: quotation.id,
          version_number: currentVersion,
          quotation_snapshot: quotation.toJSON(),
          action_type: 'SENT',
          changed_by: changedBy,
        },
        { transaction },
      );

      await quotation.update(
        {
          status: 'SENT',
          version_number: currentVersion + 1,
          updated_by: changedBy,
        },
        { transaction },
      );

      const updatedQuotation = await this.fetchQuotationById(
        quotation.id,
        transaction,
      );

      await this.createActivityLog(
        quotation.id,
        'SENT',
        quotation.toJSON(),
        updatedQuotation ? updatedQuotation.toJSON() : null,
        changedBy,
        transaction,
      );

      await transaction.commit();

      log.info('Quotation sent successfully', {
        quotationId: quotation.id,
      });

      return {
        success: true,
        message: 'Quotation sent successfully',
        data: updatedQuotation,
      };
    } catch (error: unknown) {
      await transaction.rollback();
      log.error('Failed to send quotation', error as Error);

      return {
        success: false,
        message: 'Failed to send quotation',
        data: null,
      };
    }
  }

  /** The PO rules for this quotation's customer ("PO required" customers must give one). */
  private async checkPo(
    quotation: quotations,
    body: { customer_po_number?: unknown; customer_po_date?: unknown } | null | undefined,
    transaction: Transaction,
  ) {
    const customer = quotation.customer_id
      ? await this.Customers.findOne({
          where: { id: quotation.customer_id, company_id: quotation.company_id },
          attributes: ['id', 'po_required'],
          transaction,
        })
      : null;
    return parsePo(body, {
      today: todayIn(new Date(), DEFAULT_TZ_MINUTES),
      required: Number(customer?.po_required) === 1,
    });
  }

  async approveQuotation(
    id: number,
    companyId: number,
    userId?: number,
    body?: { customer_po_number?: unknown; customer_po_date?: unknown },
  ): Promise<IServiceResponse> {
    const log = this.getLog('approveQuotation', { quotationId: id });
    log.info('Approving quotation');

    const transaction = await this.dbProvider.sequelize.transaction();

    try {
      const quotation = await this.Quotations.findByPk(id, {
        transaction,
        lock: transaction.LOCK.UPDATE,
      });

      if (!quotation || quotation.company_id !== companyId) {
        await transaction.rollback();
        log.warn('Quotation not found', { quotationId: id });

        return {
          success: false,
          message: 'Quotation not found',
          data: null,
        };
      }

      // Deleted, already-approved, closed or invoiced quotations must not be
      // (re-)approved — otherwise a soft-deleted quotation could be revived
      // and invoiced, or a dispatched one pushed back to plain "approved".
      const blocked = approveBlocker(quotation);
      if (blocked) {
        await transaction.rollback();
        log.warn('Quotation cannot be approved in its current status', {
          quotationId: id,
          status: quotation.status,
        });

        return {
          success: false,
          message: blocked,
          data: null,
        };
      }

      const po = await this.checkPo(quotation, body, transaction);
      if (!po.ok) {
        await transaction.rollback();
        return { success: false, message: po.message, data: null };
      }

      const currentVersion = Number(quotation.version_number || 1);
      const changedBy = userId ?? quotation.updated_by;

      await this.QuotationVersions.create(
        {
          quotation_id: quotation.id,
          version_number: currentVersion,
          quotation_snapshot: quotation.toJSON(),
          action_type: 'APPROVED',
          changed_by: changedBy,
        },
        { transaction },
      );

      await quotation.update(
        {
          status: 'APPROVED',
          version_number: currentVersion + 1,
          updated_by: changedBy,
          customer_po_number: po.number,
          customer_po_date: po.date,
        },
        { transaction },
      );

      const updatedQuotation = await this.fetchQuotationById(
        quotation.id,
        transaction,
      );

      await this.createActivityLog(
        quotation.id,
        'APPROVED',
        quotation.toJSON(),
        updatedQuotation ? updatedQuotation.toJSON() : null,
        changedBy,
        transaction,
      );

      await transaction.commit();

      log.info('Quotation approved successfully', {
        quotationId: quotation.id,
      });

      return {
        success: true,
        message: po.number
          ? `${quotation.quotation_number} approved with PO ${po.number}`
          : `${quotation.quotation_number} approved`,
        data: updatedQuotation,
      };
    } catch (error: unknown) {
      await transaction.rollback();
      log.error('Failed to approve quotation', error as Error);

      return {
        success: false,
        message: 'Failed to approve quotation',
        data: null,
      };
    }
  }

  /**
   * Adds, changes or clears the customer's PO on an approved quotation. It
   * locks once an invoice is made, because the invoice prints it.
   */
  async setCustomerPo(
    id: number,
    companyId: number,
    userId: number,
    body: { customer_po_number?: unknown; customer_po_date?: unknown },
  ): Promise<IServiceResponse> {
    const log = this.getLog('setCustomerPo', { quotationId: id, companyId });
    const transaction = await this.dbProvider.sequelize.transaction();
    try {
      const quotation = await this.Quotations.findOne({
        where: { id, company_id: companyId },
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      if (!quotation) {
        await transaction.rollback();
        return { success: false, message: 'Quotation not found', data: null };
      }
      const blocked = poBlocker(quotation);
      if (blocked) {
        await transaction.rollback();
        return { success: false, message: blocked, data: null };
      }
      const po = await this.checkPo(quotation, body, transaction);
      if (!po.ok) {
        await transaction.rollback();
        return { success: false, message: po.message, data: null };
      }

      const before = { customer_po_number: quotation.customer_po_number ?? null, customer_po_date: quotation.customer_po_date ?? null };
      const after = { customer_po_number: po.number, customer_po_date: po.date };
      if (before.customer_po_number === after.customer_po_number && before.customer_po_date === after.customer_po_date) {
        await transaction.rollback();
        return { success: true, message: 'Nothing changed', data: await this.fetchQuotationById(id) };
      }

      await quotation.update({ ...after, updated_by: userId }, { transaction });
      await this.createActivityLog(quotation.id, 'PO_UPDATED', before, after, userId, transaction);
      await transaction.commit();
      log.info('Customer PO updated', { cleared: !po.number });

      return {
        success: true,
        message: po.number ? `PO ${po.number} saved on ${quotation.quotation_number}` : `PO removed from ${quotation.quotation_number}`,
        data: await this.fetchQuotationById(id),
      };
    } catch (error: unknown) {
      await transaction.rollback();
      log.error('Failed to update customer PO', error as Error);
      return { success: false, message: "The PO wasn't saved. Please try again.", data: null };
    }
  }

  /**
   * Closes an open quotation as REJECTED (the customer said no) or EXPIRED
   * (no reply / the validity ran out), with a reason and the customer's
   * feedback. Nothing is deleted: the history stays and it can be reopened.
   */
  async closeQuotation(
    id: number,
    companyId: number,
    userId: number,
    body: { outcome?: unknown; reason?: unknown; remark?: unknown },
  ): Promise<IServiceResponse> {
    const log = this.getLog('closeQuotation', { quotationId: id, companyId });
    const parsed = parseClose(body || {});
    if (!parsed.ok) return { success: false, message: parsed.message, data: null };

    const transaction = await this.dbProvider.sequelize.transaction();
    try {
      const quotation = await this.Quotations.findOne({
        where: { id, company_id: companyId },
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      if (!quotation) {
        await transaction.rollback();
        return { success: false, message: 'Quotation not found', data: null };
      }
      const blocked = closeBlocker(quotation);
      if (blocked) {
        await transaction.rollback();
        return { success: false, message: blocked, data: null };
      }
      // Challans made against it tie it to real goods: it can't be closed as lost.
      const [challans]: any[] = await this.dbProvider.sequelize.query(
        `SELECT COUNT(*) AS n FROM delivery_challans dc
          WHERE dc.company_id = :c AND dc.quotation_id = :id AND dc.is_active = 1 AND dc.status <> 'CANCELLED'`,
        { replacements: { id: quotation.id, c: companyId }, type: QueryTypes.SELECT, transaction },
      );
      if (Number(challans?.n) > 0) {
        await transaction.rollback();
        return {
          success: false,
          message: "This quotation has delivery challans, so it can't be closed. Cancel or delete them first.",
          data: null,
        };
      }

      const before = quotation.toJSON();
      const label = closeReasonLabel(parsed.outcome, parsed.reason);
      const verb = parsed.outcome === 'REJECTED' ? 'Rejected' : 'Expired';
      const versionNumber = Number(quotation.version_number || 1);
      await this.QuotationVersions.create(
        {
          quotation_id: quotation.id,
          version_number: versionNumber,
          quotation_snapshot: before,
          // The versions table has no EXPIRED action; the reason says it.
          action_type: parsed.outcome === 'REJECTED' ? 'REJECTED' : 'UPDATED',
          change_reason: `${verb}: ${label}${parsed.remark ? ` — ${parsed.remark}` : ''}`,
          changed_by: userId,
        },
        { transaction },
      );
      await quotation.update(
        {
          status: parsed.outcome,
          close_reason: parsed.reason,
          close_remark: parsed.remark,
          closed_at: new Date(),
          closed_by: userId,
          version_number: versionNumber + 1,
          updated_by: userId,
        },
        { transaction },
      );
      await this.createActivityLog(
        quotation.id,
        parsed.outcome,
        { status: before.status ?? '' },
        { status: parsed.outcome, previous_status: before.status ?? '', reason: parsed.reason, reason_label: label, remark: parsed.remark },
        userId,
        transaction,
      );
      await transaction.commit();
      log.info('Quotation closed', { outcome: parsed.outcome, reason: parsed.reason });

      return {
        success: true,
        message: `Quotation closed as ${verb.toLowerCase()}`,
        data: await this.fetchQuotationById(id),
      };
    } catch (error: unknown) {
      await transaction.rollback();
      log.error('Failed to close quotation', error as Error);
      return { success: false, message: 'Failed to close the quotation', data: null };
    }
  }

  /** Undoes a close: back to the open status it had (draft, sent or approved). */
  async reopenQuotation(id: number, companyId: number, userId: number): Promise<IServiceResponse> {
    const log = this.getLog('reopenQuotation', { quotationId: id, companyId });
    const transaction = await this.dbProvider.sequelize.transaction();
    try {
      const quotation = await this.Quotations.findOne({
        where: { id, company_id: companyId },
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      if (!quotation) {
        await transaction.rollback();
        return { success: false, message: 'Quotation not found', data: null };
      }
      const blocked = reopenBlocker(quotation);
      if (blocked) {
        await transaction.rollback();
        return { success: false, message: blocked, data: null };
      }

      // The status before the last close, as recorded when it was closed.
      const lastClose: any = await this.QuotationActivityLogs.findOne({
        where: { quotation_id: id, action: { [Op.in]: ['REJECTED', 'EXPIRED'] } },
        order: [['id', 'DESC']],
        transaction,
      });
      const recorded = typeof lastClose?.new_value === 'string' ? (() => {
        try {
          return JSON.parse(lastClose.new_value);
        } catch {
          return null;
        }
      })() : lastClose?.new_value;
      const status = reopenStatus(recorded?.previous_status);

      const before = quotation.toJSON();
      const versionNumber = Number(quotation.version_number || 1);
      await this.QuotationVersions.create(
        {
          quotation_id: quotation.id,
          version_number: versionNumber,
          quotation_snapshot: before,
          action_type: 'UPDATED',
          change_reason: `Reopened (was ${String(before.status).toLowerCase()})`,
          changed_by: userId,
        },
        { transaction },
      );
      await quotation.update(
        {
          status,
          close_reason: null,
          close_remark: null,
          closed_at: null,
          closed_by: null,
          version_number: versionNumber + 1,
          updated_by: userId,
        },
        { transaction },
      );
      await this.createActivityLog(
        quotation.id,
        'REOPENED',
        { status: before.status, reason: before.close_reason, remark: before.close_remark },
        { status },
        userId,
        transaction,
      );
      await transaction.commit();
      log.info('Quotation reopened', { status });

      return { success: true, message: 'Quotation reopened', data: await this.fetchQuotationById(id) };
    } catch (error: unknown) {
      await transaction.rollback();
      log.error('Failed to reopen quotation', error as Error);
      return { success: false, message: 'Failed to reopen the quotation', data: null };
    }
  }

  async deleteQuotation(
    id: number,
    companyId: number,
    userId: number,
  ): Promise<IServiceResponse> {
    const log = this.getLog('deleteQuotation', {
      quotationId: id,
    });

    const transaction = await this.dbProvider.sequelize.transaction();

    try {
      const quotation = await this.Quotations.findByPk(id, {
        transaction,
      });

      if (!quotation || quotation.company_id !== companyId) {
        await transaction.rollback();

        return {
          success: false,
          message: 'Quotation not found',
          data: null,
        };
      }

      const oldSnapshot = quotation.toJSON();

      await this.QuotationVersions.create(
        {
          quotation_id: quotation.id,

          version_number: Number(quotation.version_number || 1),

          quotation_snapshot: oldSnapshot,

          action_type: 'UPDATED',

          changed_by: userId,
        },
        { transaction },
      );

      await quotation.update(
        {
          status: 'DELETED',

          updated_by: userId,

          version_number: Number(quotation.version_number || 1) + 1,
        },
        { transaction },
      );

      const updatedQuotation = await this.fetchQuotationById(
        quotation.id,
        transaction,
      );

      await this.createActivityLog(
        quotation.id,
        'DELETED',
        oldSnapshot,
        updatedQuotation ? updatedQuotation.toJSON() : null,
        userId,
        transaction,
      );

      await transaction.commit();

      return {
        success: true,
        message: 'Quotation deleted successfully',
        data: updatedQuotation,
      };
    } catch (error) {
      await transaction.rollback();

      log.error('Failed to delete quotation', error as Error);

      return {
        success: false,
        message: 'Failed to delete quotation',
        data: null,
      };
    }
  }
}
