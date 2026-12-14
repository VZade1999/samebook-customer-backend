import { IsNumber, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';

export class PunchDto {
  @IsOptional()
  @IsString()
  @MaxLength(255)
  notes?: string;

  // Where the browser says the person is (optional: location may be denied).
  @IsOptional() @IsNumber() @Min(-90) @Max(90) lat?: number;
  @IsOptional() @IsNumber() @Min(-180) @Max(180) lng?: number;
  @IsOptional() @IsNumber() @Min(0) @Max(100000) accuracy_m?: number;

  /** Why they're working away from the office (shown to the manager). */
  @IsOptional()
  @IsString()
  @MaxLength(255)
  remote_reason?: string;
}
