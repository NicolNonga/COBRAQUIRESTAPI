import { applyDecorators, CanActivate, createParamDecorator, ExecutionContext, HttpException, HttpStatus, Injectable, SetMetadata, UseGuards } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { AuthGuard } from '@nestjs/passport';
import { ApiCookieAuth, ApiTags } from '@nestjs/swagger';
import { Public } from '@/modules/auth/presentation/public.decorator';
import { ForbiddenError } from '@/shared/domain/errors';
import { can, PlatformAbility, PlatformPrincipal } from '../domain/platform-admin';
import { PLATFORM_JWT } from '../infrastructure/platform-jwt.strategy';

const ABILITY_KEY = 'platformAbility';
const WITHOUT_2FA_KEY = 'platformWithout2fa';

/** Rotas que uma conta sem 2FA pode usar mesmo quando a 2FA é obrigatória (activá-la, sair, ver a sessão). */
export const PlatformAllowWithout2fa = () => SetMetadata(WITHOUT_2FA_KEY, true);

@Injectable()
export class PlatformJwtGuard extends AuthGuard(PLATFORM_JWT) {}

@Injectable()
export class PlatformAbilityGuard implements CanActivate {
  constructor(private readonly reflector: Reflector, private readonly cfg: ConfigService) {}
  canActivate(ctx: ExecutionContext): boolean {
    const targets = [ctx.getHandler(), ctx.getClass()];
    const ability = this.reflector.getAllAndOverride<PlatformAbility | undefined>(ABILITY_KEY, targets) ?? 'view';
    const me: PlatformPrincipal | undefined = ctx.switchToHttp().getRequest().user;
    if (!me) throw new ForbiddenError('A sua conta da plataforma não pode fazer esta operação.');
    const required = String(this.cfg.get('PLATFORM_REQUIRE_2FA') ?? 'false') === 'true';
    if (required && !me.twoFactor && !this.reflector.getAllAndOverride<boolean>(WITHOUT_2FA_KEY, targets)) {
      throw new HttpException(
        { code: 'PLATFORM_2FA_REQUIRED', message: 'Active a verificação em dois passos para usar a área da plataforma.' },
        HttpStatus.FORBIDDEN,
      );
    }
    if (!can(me.role, ability)) throw new ForbiddenError('A sua conta da plataforma não pode fazer esta operação.');
    return true;
  }
}

/**
 * Rota da área da plataforma. Fica fora da autenticação das empresas (`Public` só desliga o guard global das empresas)
 * e passa pela autenticação própria da plataforma e pela verificação do papel.
 */
export const PlatformController = (tag: string) => applyDecorators(ApiTags(tag), ApiCookieAuth(), Public(), UseGuards(PlatformJwtGuard, PlatformAbilityGuard));

/** Papel mínimo para a rota (por omissão `view`). */
export const PlatformCan = (ability: PlatformAbility) => SetMetadata(ABILITY_KEY, ability);

export const CurrentPlatformAdmin = createParamDecorator((_: unknown, ctx: ExecutionContext): PlatformPrincipal => ctx.switchToHttp().getRequest().user);
