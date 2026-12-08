import { Inject, Injectable } from '@nestjs/common';
import { QueryTypes } from 'sequelize';

/** A refusal or failure with the HTTP status to answer with. */
export class ConnectError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
export const bad = (message: string) => new ConnectError(400, message);
export const forbidden = (message = "You don't have permission for this — ask your Admin") => new ConnectError(403, message);
export const notFound = (what: string) => new ConnectError(404, `${what} not found`);

/** "Ravi Kumar", else the e-mail, else "Someone". */
export const personName = (first?: string | null, last?: string | null, email?: string | null): string =>
  [first, last].filter((s) => s && String(s).trim()).join(' ').trim() || email || 'Someone';

/** meta TEXT column → object (never throws). */
export const parseMeta = (raw: unknown): Record<string, any> => {
  if (!raw) return {};
  if (typeof raw === 'object') return raw as Record<string, any>;
  try {
    const v = JSON.parse(String(raw));
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
};

/** A DATETIME (stored in UTC) as an ISO string. */
export const iso = (v: unknown): string | null => {
  if (v === null || v === undefined || v === '') return null;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString();
  const s = String(v);
  if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}/.test(s) && !/[zZ]|[+-]\d{2}:?\d{2}$/.test(s)) {
    return `${s.replace(' ', 'T').slice(0, 19)}Z`;
  }
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};

/** Raw SQL for Chat & Meetings, in the caller's transaction when given. */
@Injectable()
export class ConnectDb {
  constructor(@Inject('DATABASE_CONNECTION') private readonly db: any) {}

  get sequelize(): any {
    return this.db.sequelize;
  }

  sel(sql: string, replacements: Record<string, unknown> = {}, transaction?: any): Promise<any[]> {
    return this.db.sequelize.query(sql, { replacements, type: QueryTypes.SELECT, transaction });
  }

  async one(sql: string, replacements: Record<string, unknown> = {}, transaction?: any): Promise<any | null> {
    const rows = await this.sel(sql, replacements, transaction);
    return rows[0] ?? null;
  }

  /** INSERT … → the new row's id. */
  async insert(sql: string, replacements: Record<string, unknown>, transaction?: any): Promise<number> {
    const [id] = await this.db.sequelize.query(sql, { replacements, type: QueryTypes.INSERT, transaction });
    return Number(id);
  }

  /** UPDATE / DELETE / INSERT … ON DUPLICATE → rows affected. */
  async run(sql: string, replacements: Record<string, unknown>, transaction?: any): Promise<number> {
    const [res, meta] = await this.db.sequelize.query(sql, { replacements, transaction });
    const head: any = res && typeof res === 'object' && 'affectedRows' in res ? res : meta;
    return Number(head?.affectedRows ?? 0) || 0;
  }

  async tx<T>(fn: (t: any) => Promise<T>): Promise<T> {
    const t = await this.db.sequelize.transaction();
    try {
      const out = await fn(t);
      await t.commit();
      return out;
    } catch (e) {
      await t.rollback();
      throw e;
    }
  }
}
