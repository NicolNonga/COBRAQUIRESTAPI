import { Injectable, Logger, Module, OnApplicationBootstrap } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PassportModule } from '@nestjs/passport';
import { PayloadCipher } from '@/infrastructure/messaging/payload-cipher';
import { AuthModule } from '../auth/auth.module';
import { PlatformAuthService } from './application/platform-auth.service';
import { PlatformTeamService } from './application/platform-team.service';
import { TenantAdminService } from './application/tenant-admin.service';
import { TenantLifecycleJob } from './application/tenant-lifecycle.job';
import { TenantMessagesService } from './application/tenant-messages.service';
import { PlatformDb } from './infrastructure/platform-db';
import { PlatformJwtStrategy } from './infrastructure/platform-jwt.strategy';
import { PlatformAbilityGuard, PlatformJwtGuard } from './presentation/platform-access.decorator';
import { PlatformAuthController, PlatformTeamController, PlatformTenantsController } from './presentation/platform.controllers';

/**
 * A ligação da plataforma tem de usar o papel cobraqui_platform (ou o dono, em desenvolvimento). Com outro papel a área
 * da plataforma e o job das empresas não funcionam: avisa logo no arranque em vez de falhar no primeiro clique.
 */
@Injectable()
export class PlatformStartupCheck implements OnApplicationBootstrap {
  private readonly logger = new Logger('Plataforma');
  constructor(private readonly db: PlatformDb, private readonly cfg: ConfigService) {}

  async onApplicationBootstrap(): Promise<void> {
    if (this.cfg.get('NODE_ENV') === 'test') return;
    try {
      const [r] = await this.db.query<Array<{ name: string; bypass: boolean }>>(
        'SELECT current_user AS name, (rolsuper OR rolbypassrls) AS bypass FROM pg_roles WHERE rolname = current_user',
      );
      if (r.name === 'cobraqui_platform') return this.logger.log('Área da plataforma ligada como cobraqui_platform');
      if (r.bypass) return this.logger.warn(`Área da plataforma ligada como "${r.name}" (dono/superutilizador). Em produção use DB_PLATFORM_USER=cobraqui_platform.`);
      this.logger.error(`Área da plataforma ligada como "${r.name}", que não a pode gerir. Defina DB_PLATFORM_USER=cobraqui_platform (scripts/tenancy/db-roles.sql).`);
    } catch (e) {
      this.logger.error(`Não foi possível verificar a ligação da plataforma: ${(e as Error).message}`);
    }
  }
}

@Module({
  imports: [PassportModule, AuthModule],
  controllers: [PlatformAuthController, PlatformTenantsController, PlatformTeamController],
  providers: [
    PayloadCipher, // cifra a chave da 2FA (mesma chave da fila de envio)
    PlatformDb,
    PlatformJwtStrategy,
    PlatformJwtGuard,
    PlatformAbilityGuard,
    PlatformAuthService,
    PlatformTeamService,
    TenantAdminService,
    TenantMessagesService,
    TenantLifecycleJob,
    PlatformStartupCheck,
  ],
  exports: [TenantLifecycleJob],
})
export class PlatformModule {}
