import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Os jobs e o arranque da API precisam da lista de empresas, mas a tabela `tenants` só mostra a do contexto (RLS).
 * Estas funções (do dono das tabelas) devolvem apenas os ids. O histórico de estados passa a ter RLS como o resto.
 */
export class TenancyJobs1794500002000 implements MigrationInterface {
  name = 'TenancyJobs1794500002000';

  async up(q: QueryRunner): Promise<void> {
    await q.query(`
      -- empresas que trabalham: teste ainda dentro do prazo ou activas (as restantes não correm jobs nem enviam mensagens)
      CREATE OR REPLACE FUNCTION operational_tenant_ids() RETURNS TABLE (id int)
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
      AS $$ SELECT t.id FROM tenants t
             WHERE t.status = 'ACTIVE' OR (t.status = 'TRIAL' AND (t.trial_end_at IS NULL OR t.trial_end_at > now()))
             ORDER BY t.id $$;
      -- todas as que ainda existem (por exemplo, para sincronizar o catálogo de permissões)
      CREATE OR REPLACE FUNCTION all_tenant_ids() RETURNS TABLE (id int)
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
      AS $$ SELECT t.id FROM tenants t WHERE t.status <> 'DELETED' ORDER BY t.id $$;
      REVOKE ALL ON FUNCTION operational_tenant_ids() FROM PUBLIC;
      REVOKE ALL ON FUNCTION all_tenant_ids() FROM PUBLIC;
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cobraqui_app') THEN
          GRANT EXECUTE ON FUNCTION operational_tenant_ids(), all_tenant_ids() TO cobraqui_app;
        END IF;
      END $$;

      ALTER TABLE tenant_status_history ENABLE ROW LEVEL SECURITY;
      ALTER TABLE tenant_status_history FORCE ROW LEVEL SECURITY;
      DROP POLICY IF EXISTS tenant_isolation ON tenant_status_history;
      CREATE POLICY tenant_isolation ON tenant_status_history USING (tenant_id = app_tenant_id()) WITH CHECK (tenant_id = app_tenant_id());
    `);
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(`
      DROP POLICY IF EXISTS tenant_isolation ON tenant_status_history;
      ALTER TABLE tenant_status_history NO FORCE ROW LEVEL SECURITY;
      ALTER TABLE tenant_status_history DISABLE ROW LEVEL SECURITY;
      DROP FUNCTION IF EXISTS operational_tenant_ids();
      DROP FUNCTION IF EXISTS all_tenant_ids();
    `);
  }
}
