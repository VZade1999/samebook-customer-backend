import type { Sequelize } from 'sequelize';
import { attendance as _attendance } from './models/attendance';
import { leave_requests as _leave_requests } from './models/leave_requests';
import { attendance_settings as _attendance_settings } from './models/attendance_settings';
import { attendance_holidays as _attendance_holidays } from './models/attendance_holidays';
import {
  attendance_offices as _attendance_offices,
  attendance_shifts as _attendance_shifts,
  leave_types as _leave_types,
  employee_profiles as _employee_profiles,
  attendance_corrections as _attendance_corrections,
} from './models/hr-models';

/**
 * Registers the Attendance & Leave models on the shared `db` object exposed by
 * the DATABASE_CONNECTION provider, with the same keys and association aliases
 * the core init-models used to define. Owned by the feature, so the core model
 * registry knows nothing about attendance. Idempotent.
 */
export function registerAttendanceModels(sequelize: Sequelize, db: Record<string, any>) {
  if (db.attendance) return;

  const { users, companies } = db;
  const attendance = _attendance.initModel(sequelize);
  const leave_requests = _leave_requests.initModel(sequelize);
  const attendance_settings = _attendance_settings.initModel(sequelize);
  const attendance_holidays = _attendance_holidays.initModel(sequelize);

  users.hasMany(attendance, { as: 'attendance', foreignKey: 'user_id' });
  attendance.belongsTo(users, { as: 'user', foreignKey: 'user_id' });

  users.hasMany(leave_requests, { as: 'leave_requests', foreignKey: 'user_id' });
  leave_requests.belongsTo(users, { as: 'user', foreignKey: 'user_id' });
  leave_requests.belongsTo(users, { as: 'reviewer', foreignKey: 'reviewed_by' });

  companies.hasOne(attendance_settings, { as: 'attendance_settings', foreignKey: 'company_id' });
  attendance_settings.belongsTo(companies, { as: 'company', foreignKey: 'company_id' });
  attendance_settings.belongsTo(users, { as: 'updated_by_user', foreignKey: 'updated_by' });
  companies.hasMany(attendance_holidays, { as: 'attendance_holidays', foreignKey: 'company_id' });
  attendance_holidays.belongsTo(companies, { as: 'company', foreignKey: 'company_id' });
  attendance_holidays.belongsTo(users, { as: 'created_by_user', foreignKey: 'created_by' });

  // HR upgrade (scripts/add_attendance_hr.sql)
  const attendance_offices = _attendance_offices.initModel(sequelize);
  const attendance_shifts = _attendance_shifts.initModel(sequelize);
  const leave_types = _leave_types.initModel(sequelize);
  const employee_profiles = _employee_profiles.initModel(sequelize);
  const attendance_corrections = _attendance_corrections.initModel(sequelize);

  attendance.belongsTo(attendance_offices, { as: 'office', foreignKey: 'office_id' });
  attendance.belongsTo(users, { as: 'reviewer', foreignKey: 'reviewed_by' });
  leave_requests.belongsTo(leave_types, { as: 'type', foreignKey: 'leave_type_id' });
  leave_requests.belongsTo(users, { as: 'canceller', foreignKey: 'cancelled_by' });
  users.hasOne(employee_profiles, { as: 'employee_profile', foreignKey: 'user_id' });
  employee_profiles.belongsTo(users, { as: 'user', foreignKey: 'user_id' });
  employee_profiles.belongsTo(attendance_offices, { as: 'office', foreignKey: 'office_id' });
  employee_profiles.belongsTo(attendance_shifts, { as: 'shift', foreignKey: 'shift_id' });
  attendance_corrections.belongsTo(users, { as: 'user', foreignKey: 'user_id' });
  attendance_corrections.belongsTo(users, { as: 'reviewer', foreignKey: 'reviewed_by' });

  Object.assign(db, {
    attendance,
    leave_requests,
    attendance_settings,
    attendance_holidays,
    attendance_offices,
    attendance_shifts,
    leave_types,
    employee_profiles,
    attendance_corrections,
  });
}
