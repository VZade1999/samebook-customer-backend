import * as Sequelize from 'sequelize';
import { DataTypes, Model, Optional } from 'sequelize';

export interface attendanceAttributes {
  id: number;
  user_id: number;
  company_id: number;
  punch_in: Date;
  punch_out?: Date;
  work_date: string;
  total_minutes?: number;
  notes?: string;
  work_mode?: string | null;
  office_id?: number | null;
  distance_m?: number | null;
  punch_in_lat?: number | null;
  punch_in_lng?: number | null;
  punch_in_accuracy_m?: number | null;
  punch_out_lat?: number | null;
  punch_out_lng?: number | null;
  remote_status?: string | null;
  remote_reason?: string | null;
  reviewed_by?: number | null;
  reviewed_at?: Date | null;
  review_note?: string | null;
  created_at?: Date;
  updated_at?: Date;
}

export type attendancePk = 'id';
export type attendanceId = attendance[attendancePk];
export type attendanceOptionalAttributes =
  | 'id'
  | 'punch_out'
  | 'total_minutes'
  | 'notes'
  | 'work_mode'
  | 'office_id'
  | 'distance_m'
  | 'punch_in_lat'
  | 'punch_in_lng'
  | 'punch_in_accuracy_m'
  | 'punch_out_lat'
  | 'punch_out_lng'
  | 'remote_status'
  | 'remote_reason'
  | 'reviewed_by'
  | 'reviewed_at'
  | 'review_note'
  | 'created_at'
  | 'updated_at';
export type attendanceCreationAttributes = Optional<
  attendanceAttributes,
  attendanceOptionalAttributes
>;

export class attendance
  extends Model<attendanceAttributes, attendanceCreationAttributes>
  implements attendanceAttributes
{
  id!: number;
  user_id!: number;
  company_id!: number;
  punch_in!: Date;
  punch_out?: Date;
  work_date!: string;
  total_minutes?: number;
  notes?: string;
  work_mode?: string | null;
  office_id?: number | null;
  distance_m?: number | null;
  punch_in_lat?: number | null;
  punch_in_lng?: number | null;
  punch_in_accuracy_m?: number | null;
  punch_out_lat?: number | null;
  punch_out_lng?: number | null;
  remote_status?: string | null;
  remote_reason?: string | null;
  reviewed_by?: number | null;
  reviewed_at?: Date | null;
  review_note?: string | null;
  created_at?: Date;
  updated_at?: Date;

  static initModel(sequelize: Sequelize.Sequelize): typeof attendance {
    return attendance.init(
      {
        id: {
          autoIncrement: true,
          type: DataTypes.BIGINT,
          allowNull: false,
          primaryKey: true,
        },
        user_id: {
          type: DataTypes.BIGINT,
          allowNull: false,
        },
        company_id: {
          type: DataTypes.BIGINT,
          allowNull: false,
        },
        punch_in: {
          type: DataTypes.DATE,
          allowNull: false,
        },
        punch_out: {
          type: DataTypes.DATE,
          allowNull: true,
        },
        work_date: {
          type: DataTypes.DATEONLY,
          allowNull: false,
        },
        total_minutes: {
          type: DataTypes.INTEGER,
          allowNull: true,
        },
        notes: {
          type: DataTypes.STRING(255),
          allowNull: true,
        },
        work_mode: { type: DataTypes.STRING(10), allowNull: true },
        office_id: { type: DataTypes.BIGINT, allowNull: true },
        distance_m: { type: DataTypes.INTEGER, allowNull: true },
        punch_in_lat: { type: DataTypes.DECIMAL(10, 7), allowNull: true },
        punch_in_lng: { type: DataTypes.DECIMAL(10, 7), allowNull: true },
        punch_in_accuracy_m: { type: DataTypes.INTEGER, allowNull: true },
        punch_out_lat: { type: DataTypes.DECIMAL(10, 7), allowNull: true },
        punch_out_lng: { type: DataTypes.DECIMAL(10, 7), allowNull: true },
        remote_status: { type: DataTypes.STRING(10), allowNull: true },
        remote_reason: { type: DataTypes.STRING(255), allowNull: true },
        reviewed_by: { type: DataTypes.BIGINT, allowNull: true },
        reviewed_at: { type: DataTypes.DATE, allowNull: true },
        review_note: { type: DataTypes.STRING(255), allowNull: true },
        created_at: {
          type: DataTypes.DATE,
          allowNull: true,
          defaultValue: Sequelize.Sequelize.literal('CURRENT_TIMESTAMP'),
        },
        updated_at: {
          type: DataTypes.DATE,
          allowNull: false,
          defaultValue: Sequelize.Sequelize.literal('CURRENT_TIMESTAMP'),
        },
      },
      {
        sequelize,
        tableName: 'attendance',
        underscored: true,
        timestamps: false,
        indexes: [
          { name: 'PRIMARY', unique: true, using: 'BTREE', fields: [{ name: 'id' }] },
          { name: 'user_id', using: 'BTREE', fields: [{ name: 'user_id' }] },
          { name: 'company_id', using: 'BTREE', fields: [{ name: 'company_id' }] },
          { name: 'work_date', using: 'BTREE', fields: [{ name: 'work_date' }] },
          {
            name: 'user_id_work_date',
            using: 'BTREE',
            fields: [{ name: 'user_id' }, { name: 'work_date' }],
          },
        ],
      },
    );
  }
}
