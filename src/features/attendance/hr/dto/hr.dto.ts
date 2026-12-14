import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import {
  EMPLOYMENT_TYPES,
  MAX_OFFICE_RADIUS_M,
  MAX_ONBOARDING_ITEMS,
  MIN_OFFICE_RADIUS_M,
  REMOTE_POLICIES,
} from '../hr.rules';

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Location sent by the browser with a punch (all optional: it may be denied). */
export class LocationDto {
  @IsOptional() @IsNumber() @Min(-90) @Max(90) lat?: number;
  @IsOptional() @IsNumber() @Min(-180) @Max(180) lng?: number;
  @IsOptional() @IsNumber() @Min(0) @Max(100000) accuracy_m?: number;
}

export class OfficeDto {
  @IsString() @IsNotEmpty() @MaxLength(100) name: string;
  @IsOptional() @IsString() @MaxLength(255) address?: string | null;
  @IsNumber() @Min(-90) @Max(90) latitude: number;
  @IsNumber() @Min(-180) @Max(180) longitude: number;
  @IsInt() @Min(MIN_OFFICE_RADIUS_M) @Max(MAX_OFFICE_RADIUS_M) radius_m: number;
  @IsOptional() @IsBoolean() is_active?: boolean;
}

export class ShiftDto {
  @IsString() @IsNotEmpty() @MaxLength(60) name: string;
  @Matches(HHMM, { message: 'shift_start must look like 09:30' }) shift_start: string;
  @Matches(HHMM, { message: 'shift_end must look like 18:30' }) shift_end: string;
  @IsInt() @Min(0) @Max(240) grace_minutes: number;
  @IsInt() @Min(30) @Max(1440) half_day_minutes: number;
  @IsInt() @Min(30) @Max(1440) full_day_minutes: number;
  @IsArray() @ArrayMaxSize(7) @IsInt({ each: true }) @Min(0, { each: true }) @Max(6, { each: true }) weekly_offs: number[];
  @IsOptional() @IsBoolean() is_active?: boolean;
}

export class LeaveTypeDto {
  @IsString() @IsNotEmpty() @MaxLength(60) name: string;
  @IsOptional() @IsString() @MaxLength(10) code?: string | null;
  /** null / missing = no limit (e.g. Unpaid). */
  @IsOptional() @IsNumber() @Min(0) @Max(365) yearly_days?: number | null;
  @IsBoolean() is_paid: boolean;
  @IsOptional() @IsString() @MaxLength(9) color?: string | null;
  @IsOptional() @IsBoolean() is_active?: boolean;
  @IsOptional() @IsInt() @Min(0) @Max(999) sort_order?: number;
}

export class EmployeeProfileDto {
  @IsOptional() @IsString() @MaxLength(30) employee_code?: string | null;
  @IsOptional() @IsDateString() joining_date?: string | null;
  @IsOptional() @IsIn([...EMPLOYMENT_TYPES]) employment_type?: string | null;
  @IsOptional() @IsDateString() probation_end?: string | null;
  @IsOptional() @IsDateString() exit_date?: string | null;
  @IsOptional() @IsString() @MaxLength(255) exit_reason?: string | null;
  @IsOptional() @IsInt() office_id?: number | null;
  @IsOptional() @IsInt() shift_id?: number | null;
  /** null = follow the company rule. */
  @IsOptional() @IsIn(REMOTE_POLICIES) remote_rule?: string | null;
  @IsOptional() @IsArray() @ArrayMaxSize(MAX_ONBOARDING_ITEMS) @IsString({ each: true }) onboarding_done?: string[];
}

export class HrSettingsDto {
  @IsOptional() @IsIn(REMOTE_POLICIES) remote_policy?: string;
  @IsOptional() @IsArray() @ArrayMaxSize(MAX_ONBOARDING_ITEMS) @IsString({ each: true }) onboarding_items?: string[];
}

export class CorrectionDto {
  @IsDateString() work_date: string;
  @Matches(HHMM, { message: 'Punch-in time must look like 09:30' }) in_time: string;
  @Matches(HHMM, { message: 'Punch-out time must look like 18:30' }) out_time: string;
  @IsString() @MinLength(10, { message: 'Reason must be at least 10 characters' }) @MaxLength(500) reason: string;
}

export class DecideDto {
  @IsOptional() @IsString() @MaxLength(255) note?: string;
}
