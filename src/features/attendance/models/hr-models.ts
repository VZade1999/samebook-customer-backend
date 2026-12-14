import * as Sequelize from 'sequelize';
import { DataTypes, Model } from 'sequelize';

// The HR upgrade's tables (scripts/add_attendance_hr.sql). Kept compact in one
// file: services read them through dbProvider.db.<table> like every other model.

const id = { autoIncrement: true, type: DataTypes.BIGINT, allowNull: false, primaryKey: true };
const big = (allowNull = true) => ({ type: DataTypes.BIGINT, allowNull });
const str = (len: number, allowNull = true) => ({ type: DataTypes.STRING(len), allowNull });
const flag = (dflt = 1) => ({ type: DataTypes.TINYINT, allowNull: false, defaultValue: dflt });
const stamps = {
  created_at: { type: DataTypes.DATE, allowNull: true, defaultValue: Sequelize.Sequelize.literal('CURRENT_TIMESTAMP') },
  updated_at: { type: DataTypes.DATE, allowNull: false, defaultValue: Sequelize.Sequelize.literal('CURRENT_TIMESTAMP') },
};
const opts = (sequelize: Sequelize.Sequelize, tableName: string) => ({
  sequelize,
  tableName,
  underscored: true,
  timestamps: false,
});

/** An office: map pin + radius. */
export class attendance_offices extends Model<any, any> {
  static initModel(sequelize: Sequelize.Sequelize): typeof attendance_offices {
    return attendance_offices.init(
      {
        id,
        company_id: big(false),
        name: str(100, false),
        address: str(255),
        latitude: { type: DataTypes.DECIMAL(10, 7), allowNull: false },
        longitude: { type: DataTypes.DECIMAL(10, 7), allowNull: false },
        radius_m: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 300 },
        is_active: flag(1),
        created_by: big(),
        ...stamps,
      },
      opts(sequelize, 'attendance_offices'),
    ) as any;
  }
}

/** A day shift (start before end). */
export class attendance_shifts extends Model<any, any> {
  static initModel(sequelize: Sequelize.Sequelize): typeof attendance_shifts {
    return attendance_shifts.init(
      {
        id,
        company_id: big(false),
        name: str(60, false),
        shift_start: { type: DataTypes.TIME, allowNull: false },
        shift_end: { type: DataTypes.TIME, allowNull: false },
        grace_minutes: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 15 },
        half_day_minutes: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 240 },
        full_day_minutes: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 480 },
        weekly_offs: { type: DataTypes.STRING(20), allowNull: false, defaultValue: '0' },
        is_active: flag(1),
        ...stamps,
      },
      opts(sequelize, 'attendance_shifts'),
    ) as any;
  }
}

/** A leave type with a yearly quota (null = no limit). */
export class leave_types extends Model<any, any> {
  static initModel(sequelize: Sequelize.Sequelize): typeof leave_types {
    return leave_types.init(
      {
        id,
        company_id: big(false),
        name: str(60, false),
        code: str(10),
        yearly_days: { type: DataTypes.DECIMAL(5, 1), allowNull: true },
        is_paid: flag(1),
        color: str(9),
        is_active: flag(1),
        sort_order: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
        ...stamps,
      },
      opts(sequelize, 'leave_types'),
    ) as any;
  }
}

/** One person's HR details. */
export class employee_profiles extends Model<any, any> {
  static initModel(sequelize: Sequelize.Sequelize): typeof employee_profiles {
    return employee_profiles.init(
      {
        id,
        user_id: big(false),
        company_id: big(false),
        employee_code: str(30),
        joining_date: { type: DataTypes.DATEONLY, allowNull: true },
        employment_type: str(20),
        probation_end: { type: DataTypes.DATEONLY, allowNull: true },
        exit_date: { type: DataTypes.DATEONLY, allowNull: true },
        exit_reason: str(255),
        office_id: big(),
        shift_id: big(),
        remote_rule: str(10),
        onboarding_done: { type: DataTypes.TEXT, allowNull: true },
        updated_by: big(),
        ...stamps,
      },
      opts(sequelize, 'employee_profiles'),
    ) as any;
  }
}

/** A punch fix waiting for (or decided by) the manager. */
export class attendance_corrections extends Model<any, any> {
  static initModel(sequelize: Sequelize.Sequelize): typeof attendance_corrections {
    return attendance_corrections.init(
      {
        id,
        company_id: big(false),
        user_id: big(false),
        work_date: { type: DataTypes.DATEONLY, allowNull: false },
        punch_in: { type: DataTypes.DATE, allowNull: false },
        punch_out: { type: DataTypes.DATE, allowNull: true },
        reason: str(500, false),
        status: { type: DataTypes.STRING(20), allowNull: false, defaultValue: 'pending' },
        attendance_id: big(),
        old_punch_in: { type: DataTypes.DATE, allowNull: true },
        old_punch_out: { type: DataTypes.DATE, allowNull: true },
        reviewed_by: big(),
        reviewed_at: { type: DataTypes.DATE, allowNull: true },
        review_note: str(255),
        ...stamps,
      },
      opts(sequelize, 'attendance_corrections'),
    ) as any;
  }
}
