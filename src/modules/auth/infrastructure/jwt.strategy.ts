import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PassportStrategy } from '@nestjs/passport';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { inTenantTx } from '@/infrastructure/database/transaction-context';
import { assertTenantOperational } from '@/infrastructure/database/tenant-access';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { PermissionRepository } from '@/modules/access-control/domain/access-control.repository';
import { UserRepository } from '@/modules/users/domain/user.repository';
import { AuthenticatedUser } from '@/shared/application/authenticated-user';
import { RequestContext } from '@/shared/application/request-context';
import { UnauthorizedError } from '@/shared/domain/errors';
import { AccessTokenPayload } from '../application/token-issuer.port';
import { tokenFromCookie } from '../presentation/session-cookie';

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(
    cfg: ConfigService,
    private readonly users: UserRepository,
    private readonly perms: PermissionRepository,
    @InjectDataSource() private readonly ds: DataSource,
  ) {
    super({
      jwtFromRequest: ExtractJwt.fromExtractors([ExtractJwt.fromAuthHeaderAsBearerToken(), (req) => tokenFromCookie(req)]),
      ignoreExpiration: false,
      secretOrKey: cfg.getOrThrow<string>('JWT_SECRET'),
      algorithms: ['HS256'],
      issuer: cfg.get<string>('JWT_ISSUER', 'cobraqui-api'),
      audience: cfg.get<string>('JWT_AUDIENCE', 'cobraqui-app'),
    });
  }

  /**
   * Validação por pedido: utilizador activo, perfil activo e token_version igual.
   * Assim desactivar um utilizador ou trocar palavra-passe corta o acesso imediatamente.
   */
  async validate(payload: AccessTokenPayload): Promise<AuthenticatedUser> {
    // tokens anteriores ao multi-empresa não têm empresa: novo login
    if (!Number.isInteger(payload.tid) || payload.tid <= 0) throw new UnauthorizedError('Sessão inválida ou expirada');
    RequestContext.setTenant(payload.tid);
    // a leitura corre já com a empresa do token: um utilizador de outra empresa simplesmente não aparece (RLS)
    const { snap, permissions } = await inTenantTx(this.ds, async (m) => {
      await assertTenantOperational(m); // empresa suspensa/expirada → 403 com a razão, no pedido seguinte
      const s = await this.users.findAuthSnapshot(payload.sub);
      if (!s || !s.isActive || s.tokenVersion !== payload.tv) throw new UnauthorizedError('Sessão inválida ou expirada');
      // perfil (se activo) + o que foi dado a este utilizador em particular
      return { snap: s, permissions: await this.perms.activeSlugsForUser(s.id, s.roleId && s.roleActive ? s.roleId : null) };
    });
    RequestContext.setUser(snap.id);
    return {
      id: snap.id,
      tenantId: payload.tid,
      email: snap.email,
      roleId: snap.roleId,
      organizationId: snap.organizationId,
      isManager: snap.isManager,
      permissions,
    };
  }
}
