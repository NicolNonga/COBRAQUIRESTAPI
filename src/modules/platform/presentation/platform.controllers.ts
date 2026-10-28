import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query, Res, UseGuards } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Response } from 'express';
import { Public } from '@/modules/auth/presentation/public.decorator';
import { IdPipe } from '@/shared/presentation/id-param.dto';
import { LoginResult, PlatformAuthService } from '../application/platform-auth.service';
import { PlatformTeamService } from '../application/platform-team.service';
import { TenantAdminService } from '../application/tenant-admin.service';
import { PlatformPrincipal } from '../domain/platform-admin';
import { clearPlatformCookie, setPlatformCookie } from '../infrastructure/platform-session';
import {
  CreatePlatformAdminDto,
  CreateTenantDto,
  ListTenantsQueryDto,
  OptionalReasonDto,
  PlatformChangePasswordDto,
  PlatformCodeDto,
  PlatformDisable2faDto,
  PlatformForgotDto,
  PlatformResetDto,
  PlatformSecondFactorDto,
  PlatformLoginDto,
  ReasonDto,
  ResendInviteDto,
  SubscriptionDto,
  TrialDto,
  UpdatePlatformAdminDto,
  UpdateTenantDto,
} from './dto/platform.dto';
import { CurrentPlatformAdmin, PlatformAbilityGuard, PlatformAllowWithout2fa, PlatformCan, PlatformController, PlatformJwtGuard } from './platform-access.decorator';

@ApiTags('Plataforma — sessão')
@Controller('platform/auth')
export class PlatformAuthController {
  constructor(private readonly auth: PlatformAuthService, private readonly cfg: ConfigService) {}

  private open(r: LoginResult, res: Response) {
    if (r.mfaRequired) return { data: { mfaRequired: true, mfaToken: r.mfaToken } };
    setPlatformCookie(res, r.token, this.cfg);
    return { data: { mfaRequired: false, admin: r.admin, expiresIn: r.expiresIn, twoFactorRequired: this.auth.twoFactorRequired } };
  }

  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post()
  @HttpCode(200)
  @ApiOperation({ summary: 'Entrar na área da plataforma (com 2FA activa devolve mfaToken para o 2.º passo)' })
  async login(@Body() dto: PlatformLoginDto, @Res({ passthrough: true }) res: Response) {
    return this.open(await this.auth.login(dto.email, dto.password), res);
  }

  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('2fa')
  @HttpCode(200)
  @ApiOperation({ summary: '2.º passo do login: código da aplicação de autenticação ou código de recuperação' })
  async secondFactor(@Body() dto: PlatformSecondFactorDto, @Res({ passthrough: true }) res: Response) {
    return this.open(await this.auth.verifySecondFactor(dto.mfaToken, dto.code), res);
  }

  @Public()
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('forgot')
  @HttpCode(200)
  async forgot(@Body() dto: PlatformForgotDto) {
    const r = await this.auth.forgotPassword(dto.email);
    return { message: 'Se o email pertencer a uma conta da plataforma, receberá um link para definir uma palavra-passe nova.', ...r };
  }

  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('reset')
  @HttpCode(200)
  async reset(@Body() dto: PlatformResetDto) {
    await this.auth.resetPassword(dto.token, dto.newPassword);
    return { message: 'Palavra-passe definida. Já pode entrar.' };
  }

  @Public()
  @UseGuards(PlatformJwtGuard, PlatformAbilityGuard)
  @PlatformAllowWithout2fa()
  @Get('me')
  me(@CurrentPlatformAdmin() me: PlatformPrincipal) {
    return { data: { ...me, twoFactorRequired: this.auth.twoFactorRequired } };
  }

  @Public()
  @UseGuards(PlatformJwtGuard, PlatformAbilityGuard)
  @PlatformAllowWithout2fa()
  @Post('logout')
  @HttpCode(200)
  async logout(@CurrentPlatformAdmin() me: PlatformPrincipal, @Res({ passthrough: true }) res: Response) {
    await this.auth.logout(me.id);
    clearPlatformCookie(res, this.cfg);
    return { message: 'Sessão terminada' };
  }

  @Public()
  @UseGuards(PlatformJwtGuard, PlatformAbilityGuard)
  @PlatformAllowWithout2fa()
  @Post('password')
  @HttpCode(200)
  async password(@CurrentPlatformAdmin() me: PlatformPrincipal, @Body() dto: PlatformChangePasswordDto, @Res({ passthrough: true }) res: Response) {
    await this.auth.changePassword(me.id, dto.currentPassword, dto.newPassword);
    clearPlatformCookie(res, this.cfg); // todas as sessões terminam: entrar de novo com a palavra-passe nova
    return { message: 'Palavra-passe alterada. Entre de novo.' };
  }

  @Public()
  @UseGuards(PlatformJwtGuard, PlatformAbilityGuard)
  @PlatformAllowWithout2fa()
  @Post('2fa/setup')
  @HttpCode(200)
  @ApiOperation({ summary: 'Activar 2FA, passo 1: gera a chave para a aplicação de autenticação' })
  async setup2fa(@CurrentPlatformAdmin() me: PlatformPrincipal) {
    return { data: await this.auth.startTwoFactor(me.id) };
  }

  @Public()
  @UseGuards(PlatformJwtGuard, PlatformAbilityGuard)
  @PlatformAllowWithout2fa()
  @Post('2fa/enable')
  @HttpCode(200)
  @ApiOperation({ summary: 'Activar 2FA, passo 2: confirma com um código; devolve os códigos de recuperação (uma vez)' })
  async enable2fa(@CurrentPlatformAdmin() me: PlatformPrincipal, @Body() dto: PlatformCodeDto) {
    return { data: await this.auth.enableTwoFactor(me.id, dto.code) };
  }

  @Public()
  @UseGuards(PlatformJwtGuard, PlatformAbilityGuard)
  @Post('2fa/disable')
  @HttpCode(200)
  async disable2fa(@CurrentPlatformAdmin() me: PlatformPrincipal, @Body() dto: PlatformDisable2faDto) {
    await this.auth.disableTwoFactor(me.id, dto.password, dto.code);
    return { message: 'Verificação em dois passos desactivada' };
  }
}

@PlatformController('Plataforma — empresas')
@Controller('platform/tenants')
export class PlatformTenantsController {
  constructor(private readonly tenants: TenantAdminService) {}

  @Get()
  async list(@Query() q: ListTenantsQueryDto) {
    return this.tenants.list(q);
  }

  @Get('summary')
  async summary() {
    return { data: await this.tenants.summary() };
  }

  @Get(':id')
  async get(@Param('id', IdPipe) id: number) {
    return { data: await this.tenants.get(id) };
  }

  @Get(':id/history')
  async history(@Param('id', IdPipe) id: number) {
    return { data: await this.tenants.history(id) };
  }

  @PlatformCan('manage')
  @Post()
  @ApiOperation({ summary: 'Criar empresa (numa só transacção) e convidar o primeiro administrador' })
  async create(@Body() dto: CreateTenantDto, @CurrentPlatformAdmin() me: PlatformPrincipal) {
    return { data: await this.tenants.create(dto, me) };
  }

  @PlatformCan('manage')
  @Patch(':id')
  async update(@Param('id', IdPipe) id: number, @Body() dto: UpdateTenantDto, @CurrentPlatformAdmin() me: PlatformPrincipal) {
    return { data: await this.tenants.update(id, dto, me) };
  }

  @PlatformCan('manage')
  @Post(':id/trial')
  @HttpCode(200)
  @ApiOperation({ summary: 'Iniciar ou prolongar o período de teste' })
  async trial(@Param('id', IdPipe) id: number, @Body() dto: TrialDto, @CurrentPlatformAdmin() me: PlatformPrincipal) {
    return { data: await this.tenants.trial(id, dto, me) };
  }

  @PlatformCan('manage')
  @Post(':id/subscription')
  @HttpCode(200)
  @ApiOperation({ summary: 'Registar pagamento: activar, converter um teste ou renovar' })
  async subscription(@Param('id', IdPipe) id: number, @Body() dto: SubscriptionDto, @CurrentPlatformAdmin() me: PlatformPrincipal) {
    return { data: await this.tenants.subscription(id, dto, me) };
  }

  @PlatformCan('manage')
  @Post(':id/suspend')
  @HttpCode(200)
  async suspend(@Param('id', IdPipe) id: number, @Body() dto: ReasonDto, @CurrentPlatformAdmin() me: PlatformPrincipal) {
    return { data: await this.tenants.suspend(id, dto.reason, me) };
  }

  @PlatformCan('manage')
  @Post(':id/reactivate')
  @HttpCode(200)
  async reactivate(@Param('id', IdPipe) id: number, @Body() dto: OptionalReasonDto, @CurrentPlatformAdmin() me: PlatformPrincipal) {
    return { data: await this.tenants.reactivate(id, dto.reason, me) };
  }

  @PlatformCan('manage')
  @Post(':id/deactivate')
  @HttpCode(200)
  async deactivate(@Param('id', IdPipe) id: number, @Body() dto: ReasonDto, @CurrentPlatformAdmin() me: PlatformPrincipal) {
    return { data: await this.tenants.deactivate(id, dto.reason, me) };
  }

  @PlatformCan('manage')
  @Post(':id/invite')
  @HttpCode(200)
  @ApiOperation({ summary: 'Reenviar o convite ao administrador da empresa' })
  async invite(@Param('id', IdPipe) id: number, @Body() dto: ResendInviteDto, @CurrentPlatformAdmin() me: PlatformPrincipal) {
    return { data: await this.tenants.resendInvite(id, dto.userId, me) };
  }
}

@PlatformController('Plataforma — equipa')
@Controller('platform/admins')
export class PlatformTeamController {
  constructor(private readonly team: PlatformTeamService) {}

  @Get()
  async list() {
    return { data: await this.team.list() };
  }

  @PlatformCan('team')
  @Post()
  async create(@Body() dto: CreatePlatformAdminDto, @CurrentPlatformAdmin() me: PlatformPrincipal) {
    return { data: await this.team.create(dto, me) };
  }

  @PlatformCan('team')
  @Patch(':id')
  async update(@Param('id', IdPipe) id: number, @Body() dto: UpdatePlatformAdminDto, @CurrentPlatformAdmin() me: PlatformPrincipal) {
    return { data: await this.team.update(id, dto, me) };
  }
}
