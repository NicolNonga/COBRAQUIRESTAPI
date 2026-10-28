import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { syncPermissionCatalog } from './permission-catalog.sync';
import { allTenantIds } from '@/infrastructure/database/tenant-directory';

/** No arranque da API mantém a tabela `permissions` igual ao catálogo do código. */
@Injectable()
export class PermissionCatalogBootstrap implements OnApplicationBootstrap {
  private readonly logger = new Logger('Permissões');
  constructor(@InjectDataSource() private readonly ds: DataSource) {}

  async onApplicationBootstrap(): Promise<void> {
    if (process.env.NODE_ENV === 'test') return;
    await this.sync();
  }

  /** Sincroniza o catálogo em todas as empresas (no arranque; os testes chamam-no directamente). */
  async sync(): Promise<void> {
    try {
      // os perfis são de cada empresa: a sincronização corre em cada uma, com a empresa definida (RLS)
      const tenants = await allTenantIds(this.ds);
      const created = new Set<string>();
      for (const tenantId of tenants) {
        const r = await this.ds.transaction(async (m) => {
          await m.query("SELECT set_config('app.tenant_id', $1, true)", [String(tenantId)]);
          return syncPermissionCatalog((sql, p) => m.query(sql, p));
        });
        r.created.forEach((c) => created.add(c));
      }
      this.logger.log(created.size ? `Catálogo sincronizado em ${tenants.length} empresa(s); novas: ${[...created].join(', ')}` : `Catálogo de permissões sincronizado em ${tenants.length} empresa(s)`);
    } catch (e) {
      this.logger.error(`Falha ao sincronizar o catálogo de permissões: ${(e as Error).message}`);
    }
  }
}
