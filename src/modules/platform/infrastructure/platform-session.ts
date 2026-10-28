import type { ConfigService } from '@nestjs/config';
import type { Response } from 'express';
import { parseCookies, ttlToMs } from '@/modules/auth/presentation/session-cookie';

/**
 * Sessão da plataforma: cookie HttpOnly próprio, segredo e destinatário (audience) próprios. Um token de empresa não
 * serve aqui e um token da plataforma não serve nas rotas das empresas (o destinatário é diferente).
 */
export const PLATFORM_COOKIE = 'cobraqui_platform_token';

type Cfg = Pick<ConfigService, 'get'>;

export const platformJwtSecret = (cfg: Cfg): string => String(cfg.get('PLATFORM_JWT_SECRET') || cfg.get('JWT_SECRET'));
export const platformJwtAudience = (cfg: Cfg): string => String(cfg.get('PLATFORM_JWT_AUDIENCE') ?? 'cobraqui-platform');
export const platformJwtIssuer = (cfg: Cfg): string => String(cfg.get('JWT_ISSUER') ?? 'cobraqui-api');
export const platformJwtExpiresIn = (cfg: Cfg): string => String(cfg.get('PLATFORM_JWT_EXPIRES_IN') ?? '8h');

export const platformTokenFromCookie = (req: { headers: { cookie?: string } }): string | null => parseCookies(req.headers.cookie)[PLATFORM_COOKIE] || null;

const options = (cfg: Cfg) => ({
  httpOnly: true,
  secure: String(cfg.get('AUTH_COOKIE_SECURE')) === 'true',
  // a plataforma não precisa de ser aberta a partir de outro site: strict, salvo se o frontend estiver noutro domínio
  sameSite: (String(cfg.get('AUTH_COOKIE_SAMESITE') ?? 'lax').toLowerCase() === 'none' ? 'none' : 'strict') as 'none' | 'strict',
  domain: cfg.get<string>('AUTH_COOKIE_DOMAIN') || undefined,
  path: '/',
});

export const setPlatformCookie = (res: Response, token: string, cfg: Cfg): void => {
  res.cookie(PLATFORM_COOKIE, token, { ...options(cfg), maxAge: ttlToMs(platformJwtExpiresIn(cfg)) });
};
export const clearPlatformCookie = (res: Response, cfg: Cfg): void => {
  res.clearCookie(PLATFORM_COOKIE, options(cfg));
};
