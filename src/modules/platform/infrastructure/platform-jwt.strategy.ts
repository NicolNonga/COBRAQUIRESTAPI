import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { UnauthorizedError } from '@/shared/domain/errors';
import { PlatformPrincipal, PlatformRole, PlatformTokenPayload } from '../domain/platform-admin';
import { PlatformDb } from './platform-db';
import { platformJwtAudience, platformJwtIssuer, platformJwtSecret, platformTokenFromCookie } from './platform-session';

export const PLATFORM_JWT = 'platform-jwt';

/** Validação por pedido: conta activa e versão do token igual (terminar sessão ou desactivar corta logo o acesso). */
@Injectable()
export class PlatformJwtStrategy extends PassportStrategy(Strategy, PLATFORM_JWT) {
  constructor(cfg: ConfigService, private readonly db: PlatformDb) {
    super({
      jwtFromRequest: ExtractJwt.fromExtractors([(req) => platformTokenFromCookie(req), ExtractJwt.fromAuthHeaderAsBearerToken()]),
      ignoreExpiration: false,
      secretOrKey: platformJwtSecret(cfg),
      algorithms: ['HS256'],
      issuer: platformJwtIssuer(cfg),
      audience: platformJwtAudience(cfg),
    });
  }

  async validate(payload: PlatformTokenPayload): Promise<PlatformPrincipal> {
    if (payload.scope !== 'platform' || !Number.isInteger(payload.sub)) throw new UnauthorizedError('Sessão inválida ou expirada');
    const [a]: Array<{ id: number; email: string; fullName: string; role: PlatformRole; isActive: boolean; tokenVersion: number; twoFactor: boolean }> = await this.db.query(
      `SELECT id, email, full_name AS "fullName", role, is_active AS "isActive", token_version AS "tokenVersion",
              totp_secret IS NOT NULL AS "twoFactor"
         FROM platform_admins WHERE id = $1`,
      [payload.sub],
    );
    if (!a || !a.isActive || a.tokenVersion !== payload.tv) throw new UnauthorizedError('Sessão inválida ou expirada');
    return { id: a.id, email: a.email, fullName: a.fullName, role: a.role, twoFactor: a.twoFactor };
  }
}
