import * as Sequelize from 'sequelize';
import { DataTypes, Model, Optional } from 'sequelize';

export interface companiesAttributes {
  id: number;
  name: string;
  company_prefix?: string;
  legal_name?: string;
  registration_number?: string;
  gst_no?: string;
  gst_state_code?: string;
  website?: string;
  industry?: string;
  primary_email?: string;
  primary_phone?: string;
  status?: string;
  default_terms_conditions?: string;
  /** How the company usually sells (null = not chosen yet). Only changes defaults. */
  sales_flow?: string | null;
  /** 1 = transport on quotations and invoices carries GST at the goods' rate (the GST rule); 0 = turned off by an Admin. */
  transport_gst?: number;
  /** PDF design for quotations, invoices and challans: null = Classic, or MINIMAL / EXECUTIVE / ELEGANT. */
  pdf_template?: string | null;
  logo?: Buffer;
  /** Signature and/or stamp (PNG) printed above "Authorised Signatory"; null = none. */
  signature?: Buffer | null;
  is_active?: number;
  created_at?: Date;
  updated_at?: Date;
}

export type companiesPk = 'id';
export type companiesId = companies[companiesPk];
export type companiesOptionalAttributes =
  | 'id'
  | 'company_prefix'
  | 'legal_name'
  | 'registration_number'
  | 'gst_no'
  | 'gst_state_code'
  | 'website'
  | 'industry'
  | 'primary_email'
  | 'primary_phone'
  | 'status'
  | 'default_terms_conditions'
  | 'sales_flow'
  | 'transport_gst'
  | 'pdf_template'
  | 'logo'
  | 'signature'
  | 'is_active'
  | 'created_at'
  | 'updated_at';
export type companiesCreationAttributes = Optional<
  companiesAttributes,
  companiesOptionalAttributes
>;

export class companies
  extends Model<companiesAttributes, companiesCreationAttributes>
  implements companiesAttributes
{
  id!: number;
  name!: string;
  company_prefix?: string;
  legal_name?: string;
  registration_number?: string;
  gst_no?: string;
  gst_state_code?: string;
  website?: string;
  industry?: string;
  primary_email?: string;
  primary_phone?: string;
  status?: string;
  default_terms_conditions?: string;
  sales_flow?: string | null;
  transport_gst?: number;
  pdf_template?: string | null;
  logo?: Buffer;
  signature?: Buffer | null;
  is_active?: number;
  created_at?: Date;
  updated_at?: Date;

  static initModel(sequelize: Sequelize.Sequelize): typeof companies {
    return companies.init(
      {
        id: {
          autoIncrement: true,
          type: DataTypes.BIGINT,
          allowNull: false,
          primaryKey: true,
        },
        name: {
          type: DataTypes.STRING(255),
          allowNull: false,
        },
        company_prefix: {
          type: DataTypes.STRING(10),
          allowNull: false,
          defaultValue: '',
          unique: true,
          validate: {
            len: [1, 10],
            is: /^[A-Z0-9]+$/,
          },
        },
        legal_name: {
          type: DataTypes.STRING(255),
          allowNull: true,
        },
        registration_number: {
          type: DataTypes.STRING(150),
          allowNull: true,
        },
        gst_no: {
          type: DataTypes.STRING(150),
          allowNull: true,
        },
        gst_state_code: {
          type: DataTypes.STRING(2),
          allowNull: true,
        },
        website: {
          type: DataTypes.STRING(255),
          allowNull: true,
        },
        industry: {
          type: DataTypes.STRING(150),
          allowNull: true,
        },
        primary_email: {
          type: DataTypes.STRING(255),
          allowNull: true,
        },
        primary_phone: {
          type: DataTypes.STRING(50),
          allowNull: true,
        },
        status: {
          type: DataTypes.STRING(50),
          allowNull: true,
          defaultValue: 'active',
        },
        default_terms_conditions: {
          type: DataTypes.TEXT,
          allowNull: true,
        },
        sales_flow: {
          type: DataTypes.STRING(20),
          allowNull: true,
        },
        transport_gst: {
          type: DataTypes.TINYINT,
          allowNull: false,
          defaultValue: 1,
        },
        pdf_template: {
          type: DataTypes.STRING(20),
          allowNull: true,
        },
        logo: {
          type: DataTypes.BLOB('medium'),
          allowNull: true,
        },
        signature: {
          type: DataTypes.BLOB('medium'),
          allowNull: true,
        },
        is_active: {
          type: DataTypes.TINYINT,
          allowNull: true,
          defaultValue: 1,
        },
        created_at: {
          type: DataTypes.DATE,
          allowNull: true,
          defaultValue: Sequelize.Sequelize.literal('CURRENT_TIMESTAMP'),
        },
        updated_at: {
          type: DataTypes.DATE,
          allowNull: true,
          defaultValue: Sequelize.Sequelize.literal('CURRENT_TIMESTAMP'),
        },
      },
      {
        sequelize,
        tableName: 'companies',
        underscored: true,
        timestamps: false,
        // The signature image is read only where it is printed (GET /companies/signature),
        // never with the rest of the company; a query that needs it names it in `attributes`.
        // pdf_template likewise is read only by GET/PUT /companies/pdf-template, so the
        // backend also runs on a database where scripts/add_pdf_template.sql hasn't run yet.
        defaultScope: { attributes: { exclude: ['signature', 'pdf_template'] } },
        indexes: [
          {
            name: 'PRIMARY',
            unique: true,
            using: 'BTREE',
            fields: [{ name: 'id' }],
          },
          {
            name: 'companies_name',
            using: 'BTREE',
            fields: [{ name: 'name' }],
          },
          {
            name: 'idx_company_prefix',
            unique: true,
            using: 'BTREE',
            fields: [{ name: 'company_prefix' }],
          },
        ],
      },
    );
  }
}
