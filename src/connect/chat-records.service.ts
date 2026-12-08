import { Injectable } from '@nestjs/common';
import { CompanyModulesService } from '../company-modules/company-modules.service';
import { STATE_SQL } from '../invoice/invoice-insights.rules';
import { LIVE_SQL as LIVE_QUOTE, STAGE_SQL } from '../quotations/quotation-insights.rules';
import { KEY_PREFIX, TaskType, isOverdue, taskKey } from '../features/tasks/tasks.rules';
import { ConnectDb, bad, forbidden, personName } from './connect-db';
import {
  Actor,
  MAX_CARDS,
  MAX_REFS,
  RECORD_NAME,
  RECORD_TYPES,
  RecordRef,
  RecordType,
  canSeeTask,
  cleanLine,
  parseRefs,
  recordLink,
  recordTypesFor,
  refKey,
} from './connect.rules';

/**
 * A record as one person may see it. `ok` carries the details; `locked` means
 * it exists but this person's role can't open it (only the label they were
 * sent shows); `missing` means it was deleted.
 */
export interface RecordCard {
  type: RecordType;
  id: number;
  access: 'ok' | 'locked' | 'missing';
  label?: string;
  /** Customer name, or the task's title. */
  title?: string | null;
  /** A second line: city · phone · GSTIN for a customer. */
  sub?: string | null;
  /** draft/sent/approved… · unpaid/partial/paid… · TODO/IN_PROGRESS… · BUSINESS/INDIVIDUAL */
  status?: string | null;
  amount?: number | null;
  balance?: number | null;
  date?: string | null;
  due?: string | null;
  overdue?: boolean;
  priority?: string | null;
  assignee?: string | null;
  link?: string;
  /** Why it's locked, in plain words. */
  note?: string;
}

interface Find {
  ids?: number[];
  text?: string;
  limit: number;
  today: string;
}

const num = (v: unknown) => Number(v) || 0;
const money = (v: unknown) => Math.round(num(v) * 100) / 100;
const text = (v: unknown) => {
  const s = String(v ?? '').trim();
  return s || null;
};
/** Every word typed must match one of the fields (like the app's other searches). */
const words = (s: string) => s.split(/\s+/).filter(Boolean).slice(0, 5);
const like = (w: string) => `%${w.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
const isIsoDay = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
const serverDay = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const OPEN_QUOTE = ['draft', 'sent', 'approved'];
const OPEN_INVOICE = ['unpaid', 'partial'];
const PREFIX_TYPE = Object.fromEntries(Object.entries(KEY_PREFIX).map(([type, prefix]) => [prefix, type])) as Record<string, TaskType>;

/**
 * Quotations, invoices, customers and tasks inside chat: the "#" picker's
 * search, the cards under messages, and the check before a record is shared.
 * Every card is worked out for the person looking at it, with the same rules
 * as the record's own page — sharing a quotation never shows its amount to
 * someone whose role can't open quotations.
 */
@Injectable()
export class ChatRecordsService {
  constructor(
    private readonly db: ConnectDb,
    private readonly modules: CompanyModulesService,
  ) {}

  /** Kinds this person may share and see now (tasks only while the Tasks add-on is on). */
  async typesFor(a: Actor): Promise<RecordType[]> {
    const types = recordTypesFor(a);
    if (types.includes('task') && !(await this.modules.isEnabled(a.company_id, 'tasks'))) return types.filter((t) => t !== 'task');
    return types;
  }

  /** The "#" picker: a few matches of each kind (the newest when nothing is typed). */
  async search(a: Actor, q: any): Promise<{ types: RecordType[]; results: RecordCard[] }> {
    const types = await this.typesFor(a);
    const only = RECORD_TYPES.includes(q?.type) ? types.filter((t) => t === q.type) : types;
    const typed = cleanLine(q?.q, 80).replace(/^#/, '');
    const limit = only.length === 1 ? 10 : typed ? 5 : 3;
    const today = isIsoDay(q?.today) ? q.today : serverDay();
    const results: RecordCard[] = [];
    // One kind after another: one database connection per request.
    for (const t of only) results.push(...(await this.find(a, t, { text: typed, limit, today })));
    return { types, results };
  }

  /** Cards for these records, as this person may see them (in the order asked). */
  async cards(a: Actor, raw: unknown, today?: unknown): Promise<RecordCard[]> {
    const refs = parseRefs(raw, MAX_CARDS);
    if (!refs.length) return [];
    const types = await this.typesFor(a);
    const day = isIsoDay(today) ? today : serverDay();
    const found = new Map<string, RecordCard>();
    for (const t of RECORD_TYPES) {
      const ids = refs.filter((r) => r.type === t).map((r) => r.id);
      if (!ids.length) continue;
      if (!types.includes(t)) {
        const note = t === 'task' && recordTypesFor(a).includes('task') ? 'Tasks is switched off for your company' : `Your role can't open ${RECORD_NAME[t].toLowerCase()}s`;
        ids.forEach((id) => found.set(refKey({ type: t, id }), { type: t, id, access: 'locked', note }));
        continue;
      }
      for (const c of await this.find(a, t, { ids, limit: ids.length, today: day })) found.set(refKey(c), c);
    }
    return refs.map((r) => found.get(refKey(r)) || { type: r.type, id: r.id, access: 'missing' });
  }

  /** Records someone is about to put on a message: each must exist and be theirs to see. */
  async check(a: Actor, raw: unknown): Promise<RecordRef[]> {
    if (Array.isArray(raw) && raw.length > MAX_REFS) throw bad(`Link at most ${MAX_REFS} records in one message`);
    const wanted = parseRefs(raw);
    if (!wanted.length) return [];
    const cards = await this.cards(a, wanted);
    for (const c of cards) {
      const name = RECORD_NAME[c.type].toLowerCase();
      if (c.access === 'missing') throw bad(`That ${name} wasn't found — it may have been deleted`);
      if (c.access === 'locked') throw forbidden(`You can't share this ${name}: ${c.note || "you don't have access to it"}`);
    }
    return cards.map((c) => ({ type: c.type, id: c.id, label: String(c.label || `#${c.id}`).slice(0, 120) }));
  }

  // ── one query per kind, shared by search and cards ───────────────────────

  private find(a: Actor, type: RecordType, f: Find): Promise<RecordCard[]> {
    switch (type) {
      case 'quotation':
        return this.quotations(a, f);
      case 'invoice':
        return this.invoices(a, f);
      case 'customer':
        return this.customers(a, f);
      case 'task':
        return this.tasks(a, f);
    }
  }

  /** WHERE parts for "these ids" or "every typed word matches one of these fields". */
  private filter(f: Find, idCol: string, fields: string[], where: string[], r: Record<string, unknown>) {
    if (f.ids) {
      where.push(`${idCol} IN (:ids)`);
      r.ids = f.ids;
      return;
    }
    words(f.text || '').forEach((w, i) => {
      where.push(`(${fields.map((x) => `${x} LIKE :w${i}`).join(' OR ')})`);
      r[`w${i}`] = like(w);
    });
  }

  private async quotations(a: Actor, f: Find): Promise<RecordCard[]> {
    const where = ['q.company_id = :c', LIVE_QUOTE];
    const r: Record<string, unknown> = { c: a.company_id };
    this.filter(f, 'q.id', ['q.quotation_number', 'q.customer_name', 'cu.display_name', 'q.customer_po_number'], where, r);
    const rows = await this.db.sel(
      `SELECT q.id, q.quotation_number AS number, ${STAGE_SQL} AS stage, COALESCE(cu.display_name, q.customer_name) AS customer,
              q.grand_total, DATE_FORMAT(COALESCE(q.quotation_date, q.created_at), '%Y-%m-%d') AS date,
              DATE_FORMAT(q.validity_date, '%Y-%m-%d') AS valid_till
       FROM quotations q LEFT JOIN customers cu ON cu.id = q.customer_id AND cu.company_id = q.company_id
       WHERE ${where.join(' AND ')} ORDER BY q.id DESC LIMIT ${Math.max(1, Math.min(MAX_CARDS, f.limit))}`,
      r,
    );
    return rows.map((x) => ({
      type: 'quotation',
      id: num(x.id),
      access: 'ok',
      label: String(x.number || `#${x.id}`),
      title: text(x.customer),
      status: String(x.stage),
      amount: money(x.grand_total),
      date: x.date || null,
      due: x.valid_till || null,
      overdue: OPEN_QUOTE.includes(String(x.stage)) && !!x.valid_till && x.valid_till < f.today,
      link: recordLink('quotation', num(x.id)),
    }));
  }

  private async invoices(a: Actor, f: Find): Promise<RecordCard[]> {
    const where = ['i.company_id = :c'];
    const r: Record<string, unknown> = { c: a.company_id };
    this.filter(f, 'i.id', ['i.invoice_number', 'i.customer_name', 'i.quotation_number'], where, r);
    // The picker offers live invoices; a card still shows a cancelled one as cancelled.
    if (!f.ids) where.push(`COALESCE(i.status, '') NOT IN ('CANCELLED', 'SUPERSEDED')`);
    const rows = await this.db.sel(
      `SELECT i.id, i.invoice_number AS number, ${STATE_SQL} AS state, i.customer_name AS customer, i.grand_total, i.balance_amount,
              DATE_FORMAT(i.invoice_date, '%Y-%m-%d') AS date, DATE_FORMAT(i.due_date, '%Y-%m-%d') AS due
       FROM invoices i WHERE ${where.join(' AND ')} ORDER BY i.id DESC LIMIT ${Math.max(1, Math.min(MAX_CARDS, f.limit))}`,
      r,
    );
    return rows.map((x) => ({
      type: 'invoice',
      id: num(x.id),
      access: 'ok',
      label: String(x.number || `#${x.id}`),
      title: text(x.customer),
      status: String(x.state),
      amount: money(x.grand_total),
      balance: money(x.balance_amount),
      date: x.date || null,
      due: x.due || null,
      overdue: OPEN_INVOICE.includes(String(x.state)) && !!x.due && x.due < f.today,
      link: recordLink('invoice', num(x.id)),
    }));
  }

  private async customers(a: Actor, f: Find): Promise<RecordCard[]> {
    const where = ['c.company_id = :c', 'c.is_active = 1'];
    const r: Record<string, unknown> = { c: a.company_id };
    this.filter(f, 'c.id', ['c.display_name', 'c.company_name', 'c.phone', 'c.gst_number', 'c.email'], where, r);
    const rows = await this.db.sel(
      `SELECT c.id, c.display_name, c.company_name, c.customer_type, c.phone, c.gst_number,
              (SELECT ca.city FROM customer_addresses ca WHERE ca.customer_id = c.id AND COALESCE(ca.is_active, 1) = 1
                ORDER BY ca.is_primary DESC, ca.id LIMIT 1) AS city
       FROM customers c WHERE ${where.join(' AND ')} ORDER BY c.id DESC LIMIT ${Math.max(1, Math.min(MAX_CARDS, f.limit))}`,
      r,
    );
    return rows.map((x) => {
      const name = String(x.display_name || `Customer #${x.id}`);
      const company = text(x.company_name);
      return {
        type: 'customer',
        id: num(x.id),
        access: 'ok',
        label: name,
        title: company && company.toLowerCase() !== name.toLowerCase() ? company : null,
        sub: [text(x.city), text(x.phone), x.gst_number ? `GSTIN ${String(x.gst_number).trim()}` : null].filter(Boolean).join(' · ') || null,
        status: text(x.customer_type),
        link: recordLink('customer', num(x.id)),
      } as RecordCard;
    });
  }

  private async tasks(a: Actor, f: Find): Promise<RecordCard[]> {
    const where = ['t.company_id = :c', 't.is_deleted = 0'];
    const r: Record<string, unknown> = { c: a.company_id, me: a.user_id };
    if (f.ids) {
      where.push('t.id IN (:ids)');
      r.ids = f.ids;
    } else {
      // The picker lists only tasks this person may open.
      if (!a.permissions.includes('tasks.manage')) where.push('(t.created_by = :me OR t.assignee_id = :me)');
      const typed = (f.text || '').trim();
      const key = /^([a-z]{2})-?(\d+)$/i.exec(typed);
      const bare = /^#?(\d+)$/.exec(typed);
      if (key && PREFIX_TYPE[key[1].toUpperCase()]) {
        where.push('t.type = :tt AND t.task_number = :n');
        r.tt = PREFIX_TYPE[key[1].toUpperCase()];
        r.n = Number(key[2]);
      } else if (bare) {
        where.push('(t.task_number = :n OR t.title LIKE :w0)');
        r.n = Number(bare[1]);
        r.w0 = like(bare[1]);
      } else {
        words(typed).forEach((w, i) => {
          where.push(`t.title LIKE :w${i}`);
          r[`w${i}`] = like(w);
        });
      }
    }
    const rows = await this.db.sel(
      `SELECT t.id, t.type, t.task_number, t.title, t.status, t.priority, DATE_FORMAT(t.due_date, '%Y-%m-%d') AS due_date,
              t.created_by, t.assignee_id, u.first_name, u.last_name, u.email
       FROM tasks t LEFT JOIN users u ON u.id = t.assignee_id
       WHERE ${where.join(' AND ')} ORDER BY t.id DESC LIMIT ${Math.max(1, Math.min(MAX_CARDS, f.limit))}`,
      r,
    );
    return rows.map((x) => {
      const id = num(x.id);
      if (!canSeeTask(x, a)) return { type: 'task', id, access: 'locked', note: 'Only the people on this task and managers can open it' } as RecordCard;
      return {
        type: 'task',
        id,
        access: 'ok',
        label: taskKey(x.type, num(x.task_number)),
        title: text(x.title),
        status: String(x.status),
        priority: text(x.priority),
        due: x.due_date || null,
        overdue: isOverdue({ due_date: x.due_date, status: x.status }, f.today),
        assignee: x.assignee_id ? personName(x.first_name, x.last_name, x.email) : null,
        link: recordLink('task', id),
      } as RecordCard;
    });
  }
}
