import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Row-Level Security em todas as tabelas de empresa (ENABLE + FORCE, política tenant_id = app_tenant_id()).
 * Só protege quando a API se liga com um papel sem BYPASSRLS e que não seja superutilizador (scripts/db-roles.sql);
 * com "postgres" a API continua a funcionar, mas sem esta segunda barreira.
 * O down() é o interruptor de emergência: desliga o RLS sem tocar em dados.
 */
export class TenancyRls1794500001000 implements MigrationInterface {
  name = 'TenancyRls1794500001000';

  async up(q: QueryRunner): Promise<void> {
    await q.query(readFileSync(join(__dirname, 'tenancy-rls.sql'), 'utf8'));
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(`
      DO $$ DECLARE t text; BEGIN
        FOR t IN SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                  WHERE n.nspname = 'public' AND c.relrowsecurity LOOP
          EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', t);
          EXECUTE format('ALTER TABLE %I NO FORCE ROW LEVEL SECURITY', t);
          EXECUTE format('ALTER TABLE %I DISABLE ROW LEVEL SECURITY', t);
        END LOOP;
      END $$;`);
  }
}
