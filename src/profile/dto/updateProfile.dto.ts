import { IsBoolean, IsOptional, IsString, MaxLength } from 'class-validator';

// Shape only — format checks (PAN, Aadhaar, IFSC, dates…) live in
// profile.rules.ts so one message per field can go back to the person.
// Send '' or null to clear a field.
export class UpdateProfileDto {
  @IsOptional()
  @IsString()
  first_name?: string;

  @IsOptional()
  @IsString()
  last_name?: string | null;

  @IsOptional()
  @IsString()
  phone?: string | null;

  @IsOptional()
  @IsString()
  date_of_birth?: string | null;

  @IsOptional()
  @IsString()
  gender?: string | null;

  @IsOptional()
  @IsString()
  marital_status?: string | null;

  @IsOptional()
  @IsString()
  blood_group?: string | null;

  @IsOptional()
  @IsString()
  permanent_address?: string | null;

  @IsOptional()
  @IsString()
  aadhar_no?: string | null;

  @IsOptional()
  @IsString()
  pan_no?: string | null;

  @IsOptional()
  @IsString()
  emergency_contact?: string | null;

  @IsOptional()
  @IsString()
  bank_name?: string | null;

  @IsOptional()
  @IsString()
  branch_name?: string | null;

  @IsOptional()
  @IsString()
  account_number?: string | null;

  @IsOptional()
  @IsString()
  account_type?: string | null;

  @IsOptional()
  @IsString()
  ifsc_code?: string | null;

  @IsOptional()
  @IsString()
  micr_code?: string | null;

  @IsOptional()
  @IsString()
  salary_payment_mode?: string | null;

  // Base64 data URI (image/png|jpeg|jpg|webp) — null/'' explicitly clears it.
  @IsOptional()
  @IsString()
  avatar?: string | null;
}

export class ChangePasswordDto {
  @IsString()
  @MaxLength(200)
  current_password!: string;

  @IsString()
  @MaxLength(200)
  new_password!: string;

  /** Log out every other device too (default true). */
  @IsOptional()
  @IsBoolean()
  sign_out_others?: boolean;
}
