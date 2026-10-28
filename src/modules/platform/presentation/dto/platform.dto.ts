import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsDateString,
  IsEmail,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Length,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { TENANT_STATUSES } from '@/shared/domain/tenant';
import { PLATFORM_ROLES, PlatformRole } from '../../domain/platform-admin';

export class PlatformLoginDto {
  @ApiProperty() @IsEmail() @MaxLength(254) email!: string;
  @ApiProperty() @IsString() @MinLength(1) @MaxLength(200) password!: string;
}

export class PlatformSecondFactorDto {
  @ApiProperty() @IsString() @MaxLength(2000) mfaToken!: string;
  @ApiProperty({ description: 'código de 6 dígitos ou código de recuperação' }) @IsString() @MaxLength(20) code!: string;
}

export class PlatformCodeDto {
  @ApiProperty() @IsString() @MaxLength(20) code!: string;
}

export class PlatformDisable2faDto {
  @ApiProperty() @IsString() @MaxLength(200) password!: string;
  @ApiProperty() @IsString() @MaxLength(20) code!: string;
}

export class PlatformForgotDto {
  @ApiProperty() @IsEmail() @MaxLength(254) email!: string;
}

export class PlatformResetDto {
  @ApiProperty() @IsString() @Length(64, 64) token!: string;
  @ApiProperty() @IsString() @MinLength(12) @MaxLength(200) newPassword!: string;
}

export class PlatformChangePasswordDto {
  @ApiProperty() @IsString() @MaxLength(200) currentPassword!: string;
  @ApiProperty() @IsString() @MinLength(12) @MaxLength(200) newPassword!: string;
}

export class ListTenantsQueryDto {
  @ApiPropertyOptional({ enum: TENANT_STATUSES }) @IsOptional() @IsIn(TENANT_STATUSES as unknown as string[]) status?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(100) q?: string;
  @ApiPropertyOptional({ description: 'só as que terminam o teste ou a assinatura nos próximos N dias' })
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(90) expiringDays?: number;
  @ApiPropertyOptional() @IsOptional() @Type(() => Number) @IsInt() @Min(1) page?: number;
  @ApiPropertyOptional() @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) perPage?: number;
}

export class TenantAdminUserDto {
  @ApiProperty() @IsString() @Length(2, 150) fullName!: string;
  @ApiProperty() @IsEmail() @MaxLength(254) email!: string;
}

class TenantInfoDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(200) legalName?: string | null;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(30) nif?: string | null;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(254) contactEmail?: string | null;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(30) contactPhone?: string | null;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(500) address?: string | null;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(2000) notes?: string | null;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(40) plan?: string | null;
}

export class CreateTenantDto extends TenantInfoDto {
  @ApiProperty() @IsString() @Length(2, 200) name!: string;
  @ApiPropertyOptional({ enum: ['TRIAL', 'ACTIVE', 'PENDING'], default: 'TRIAL' }) @IsOptional() @IsIn(['TRIAL', 'ACTIVE', 'PENDING']) start?: 'TRIAL' | 'ACTIVE' | 'PENDING';
  @ApiPropertyOptional({ description: 'dias de teste (por omissão PLATFORM_DEFAULT_TRIAL_DAYS)' }) @IsOptional() @IsInt() @Min(1) @Max(365) trialDays?: number;
  @ApiPropertyOptional({ description: 'com start=ACTIVE: assinatura paga até' }) @IsOptional() @IsDateString() paidUntil?: string;
  @ApiPropertyOptional() @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) amount?: number;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(100) reference?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(3, 3) baseCurrency?: string;
  @ApiProperty({ type: TenantAdminUserDto }) @ValidateNested() @Type(() => TenantAdminUserDto) admin!: TenantAdminUserDto;
}

export class UpdateTenantDto extends TenantInfoDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(2, 200) name?: string;
}

export class TrialDto {
  @ApiPropertyOptional({ description: 'dias a partir de hoje' }) @IsOptional() @IsInt() @Min(1) @Max(365) days?: number;
  @ApiPropertyOptional({ description: 'ou a data de fim' }) @IsOptional() @IsDateString() trialEndAt?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(500) reason?: string;
}

export class SubscriptionDto {
  @ApiProperty() @IsString() @Length(1, 40) plan!: string;
  @ApiProperty() @IsDateString() paidUntil!: string;
  @ApiPropertyOptional() @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) amount?: number;
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(3, 3) currencyCode?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(100) reference?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(1000) notes?: string;
}

export class ReasonDto {
  @ApiProperty() @IsString() @MinLength(5) @MaxLength(500) reason!: string;
}

export class OptionalReasonDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(500) reason?: string;
}

export class ResendInviteDto {
  @ApiPropertyOptional({ description: 'administrador (por omissão o primeiro)' }) @IsOptional() @IsInt() userId?: number;
}

export class CreatePlatformAdminDto {
  @ApiProperty() @IsString() @Length(2, 150) fullName!: string;
  @ApiProperty() @IsEmail() @MaxLength(254) email!: string;
  @ApiProperty({ enum: PLATFORM_ROLES }) @IsIn(PLATFORM_ROLES as unknown as string[]) role!: PlatformRole;
  @ApiProperty() @IsString() @MinLength(12) @MaxLength(200) password!: string;
}

export class UpdatePlatformAdminDto {
  @ApiPropertyOptional({ enum: PLATFORM_ROLES }) @IsOptional() @IsIn(PLATFORM_ROLES as unknown as string[]) role?: PlatformRole;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() isActive?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsString() @MinLength(12) @MaxLength(200) password?: string;
  @ApiPropertyOptional({ description: 'apaga a 2FA da conta (telemóvel perdido); a pessoa volta a activá-la' }) @IsOptional() @IsBoolean() resetTwoFactor?: boolean;
}
