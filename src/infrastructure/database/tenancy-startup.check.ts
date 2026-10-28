import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { allTenantIds } from './tenant-directory';

/**
 * O RLS só protege se a API se ligar com um papel que não seja superutilizador nem tenha BYPASSRLS (scripts/tenancy/db-roles.sql).
 * Com uma só empresa a API arranca e avisa; com mais de uma recusa arrancar, porque as empresas ficariam sem a segunda barreira.
 * TENANCY_ALLOW_BYPASS=true desliga a recusa (só para diagnóstico).
 */
@Injectable()
export class TenancyStartupCheck implements OnApplicationBootstrap {
  private readonly logger = new Logger('Multi-empresa');
  constructor(@InjectDataSource() private readonly ds: DataSource, private readonly cfg: ConfigService) {}

  async onApplicationBootstrap(): Promise<void> {
    if (this.cfg.get('NODE_ENV') === 'test') return;
    const [role]: Array<{ name: string; bypass: boolean }> = await this.ds.query(
      'SELECT current_user AS name, (rolsuper OR rolbypassrls) AS bypass FROM pg_roles WHERE rolname = current_user',
    );
    if (!role?.bypass) return this.logger.log(`Ligação à base como ${role?.name}: isolamento entre empresas (RLS) activo`);
    const tenants = (await allTenantIds(this.ds)).length;
    const msg = `A API liga-se à base como "${role.name}", que ignora o RLS. Use o papel cobraqui_app (scripts/tenancy/db-roles.sql).`;
    if (tenants > 1 && String(this.cfg.get('TENANCY_ALLOW_BYPASS')) !== 'true') {
      throw new Error(`${msg} Há ${tenants} empresas: a API não arranca sem isolamento.`);
    }
    this.logger.warn(`${msg} Com ${tenants} empresa(s) a API arranca, mas sem a segunda barreira.`);
  }
}
