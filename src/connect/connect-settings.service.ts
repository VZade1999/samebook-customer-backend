import { Injectable } from '@nestjs/common';
import { ConnectDb, ConnectError, forbidden } from './connect-db';
import { type Actor, type ConnectSettings, type SettingKey, NOT_ALLOWED, canManage, cleanSettings, mayDo, settingsOf } from './connect.rules';

/**
 * Chat & Meetings settings: who may create groups and who may schedule
 * meetings ("Everyone" or "Only these roles"; Admins always may). One row per
 * company in connect_settings; no row = everyone.
 */
@Injectable()
export class ConnectSettingsService {
  constructor(private readonly db: ConnectDb) {}

  async get(companyId: number): Promise<ConnectSettings> {
    return settingsOf(await this.db.one('SELECT * FROM connect_settings WHERE company_id = :c', { c: companyId }));
  }

  /** The company's roles (not SameBook's own), for the "Only these roles" pickers. */
  private roles(companyId: number): Promise<{ id: number; name: string }[]> {
    return this.db
      .sel("SELECT id, name FROM roles WHERE company_id = :c AND (scope IS NULL OR scope <> 'PLATFORM') ORDER BY level, name", { c: companyId })
      .then((rows) => rows.map((r) => ({ id: Number(r.id), name: String(r.name) })));
  }

  private async myRoleIds(a: Actor): Promise<number[]> {
    const rows = await this.db.sel('SELECT ur.role_id FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = :u AND r.company_id = :c', {
      u: a.user_id,
      c: a.company_id,
    });
    return rows.map((r) => Number(r.role_id));
  }

  /** May this person do it? Skips the role look-up when everyone may. */
  async allowed(a: Actor, what: SettingKey, settings?: ConnectSettings): Promise<boolean> {
    const s = settings || (await this.get(a.company_id));
    const by = what === 'groups' ? s.groups_by : s.meetings_by;
    if (by === 'everyone' || canManage(a)) return true;
    return mayDo(what, s, a, await this.myRoleIds(a));
  }

  async assert(a: Actor, what: SettingKey): Promise<void> {
    if (!(await this.allowed(a, what))) throw new ConnectError(403, NOT_ALLOWED[what]);
  }

  /** What the pages need: may I create groups / schedule meetings; Admins also get the settings and roles. */
  async view(a: Actor) {
    const s = await this.get(a.company_id);
    const [groups, meetings] = await Promise.all([this.allowed(a, 'groups', s), this.allowed(a, 'meetings', s)]);
    const manage = canManage(a);
    return { can: { groups, meetings }, manage, ...(manage ? { settings: s, roles: await this.roles(a.company_id) } : {}) };
  }

  async save(a: Actor, body: any) {
    if (!canManage(a)) throw forbidden('Only an Admin can change these settings');
    const current = await this.get(a.company_id);
    const roles = await this.roles(a.company_id);
    const next = cleanSettings(body, current, roles.map((r) => r.id));
    if (typeof next === 'string') throw new ConnectError(400, next);
    await this.db.run(
      `INSERT INTO connect_settings (company_id, groups_by, group_role_ids, meetings_by, meeting_role_ids, updated_by)
       VALUES (:c, :gb, :gr, :mb, :mr, :u)
       ON DUPLICATE KEY UPDATE groups_by = VALUES(groups_by), group_role_ids = VALUES(group_role_ids),
         meetings_by = VALUES(meetings_by), meeting_role_ids = VALUES(meeting_role_ids), updated_by = VALUES(updated_by)`,
      {
        c: a.company_id,
        gb: next.groups_by,
        gr: next.group_role_ids.length ? JSON.stringify(next.group_role_ids) : null,
        mb: next.meetings_by,
        mr: next.meeting_role_ids.length ? JSON.stringify(next.meeting_role_ids) : null,
        u: a.user_id,
      },
    );
    return this.view(a);
  }
}
