import { MigrationInterface, QueryRunner } from 'typeorm';
import { PLATFORM_GRANTS_SQL } from '../platform-grants.sql';

/**
 * Ciclo de vida das empresas (docs/MULTI-TENANT.md §6 e §14).
 *
 * - Equipa Cobraqui com contas próprias (`platform_admins`), separadas dos utilizadores das empresas.
 * - A API da plataforma liga-se com o papel `cobraqui_platform` (scripts/tenancy/db-roles.sql): vê todas as linhas de
 *   `tenants` e do histórico, mas nos dados das empresas continua sujeita ao RLS (só toca na empresa que está a criar).
 * - O papel da API das empresas (`cobraqui_app`) deixa de poder alterar `tenants` e não vê as tabelas da plataforma.
 * - Assinatura paga até uma data (`paid_until`), períodos registados, avisos de fim (7/3/1 dias) sem repetição.
 */
export class TenantLifecycle1794500003000 implements MigrationInterface {
  name = 'TenantLifecycle1794500003000';

  async up(q: QueryRunner): Promise<void> {
    await q.query(`
      -- ───────────── equipa Cobraqui ─────────────
      CREATE TABLE platform_admins (
        id             serial PRIMARY KEY,
        email          varchar(254) NOT NULL,
        full_name      varchar(150) NOT NULL,
        password_hash  varchar(100) NOT NULL,
        role           varchar(10)  NOT NULL DEFAULT 'ADMIN' CHECK (role IN ('OWNER','ADMIN','VIEWER')),
        is_active      boolean NOT NULL DEFAULT true,
        token_version  int NOT NULL DEFAULT 0,
        last_login_at  timestamptz,
        created_at     timestamptz NOT NULL DEFAULT now(),
        updated_at     timestamptz NOT NULL DEFAULT now()
      );
      CREATE UNIQUE INDEX ux_platform_admins_email ON platform_admins (lower(email));

      -- ───────────── dados da empresa e assinatura ─────────────
      ALTER TABLE tenants
        ADD COLUMN plan                 varchar(40),
        ADD COLUMN paid_until           timestamptz,
        ADD COLUMN contact_email        varchar(254),
        ADD COLUMN contact_phone        varchar(30),
        ADD COLUMN address              text,
        ADD COLUMN notes                text,
        ADD COLUMN owner_user_id        int,
        ADD COLUMN created_by_admin_id  int REFERENCES platform_admins(id),
        ADD COLUMN status_changed_by_admin_id int REFERENCES platform_admins(id);
      CREATE INDEX ix_tenants_status ON tenants (status);
      CREATE INDEX ix_tenants_trial_end ON tenants (trial_end_at) WHERE status = 'TRIAL';
      CREATE INDEX ix_tenants_paid_until ON tenants (paid_until) WHERE status = 'ACTIVE';

      ALTER TABLE tenant_status_history ADD COLUMN changed_by_admin_id int REFERENCES platform_admins(id);

      -- pagamentos/renovações registados pela plataforma (sem cobrança automática nesta fase)
      CREATE TABLE tenant_subscription_periods (
        id                    bigserial PRIMARY KEY,
        tenant_id             int NOT NULL REFERENCES tenants(id),
        plan                  varchar(40) NOT NULL,
        starts_at             timestamptz NOT NULL,
        ends_at               timestamptz NOT NULL,
        amount                numeric(18,2) CHECK (amount IS NULL OR amount >= 0),
        currency_code         varchar(3),
        reference             varchar(100),
        notes                 text,
        recorded_by_admin_id  int REFERENCES platform_admins(id),
        created_at            timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT ck_tenant_subscription_period CHECK (ends_at > starts_at)
      );
      CREATE INDEX ix_tenant_subscription_periods_tenant ON tenant_subscription_periods (tenant_id, created_at DESC);

      -- avisos de fim já enviados: a mesma combinação nunca se envia duas vezes (job idempotente)
      CREATE TABLE tenant_lifecycle_notices (
        id           bigserial PRIMARY KEY,
        tenant_id    int NOT NULL REFERENCES tenants(id),
        kind         varchar(15) NOT NULL CHECK (kind IN ('TRIAL','SUBSCRIPTION')),
        period_end   timestamptz NOT NULL,
        days_before  int NOT NULL,
        recipients   int NOT NULL DEFAULT 0,
        sent_at      timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT ux_tenant_lifecycle_notice UNIQUE (tenant_id, kind, period_end, days_before)
      );

      -- tudo o que a equipa Cobraqui faz fica registado (quem, o quê, em que empresa, de onde)
      CREATE TABLE platform_audit_logs (
        id          bigserial PRIMARY KEY,
        admin_id    int REFERENCES platform_admins(id),
        action      varchar(60) NOT NULL,
        tenant_id   int REFERENCES tenants(id),
        details     jsonb NOT NULL DEFAULT '{}'::jsonb,
        ip          varchar(64),
        request_id  varchar(100),
        created_at  timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX ix_platform_audit_logs_tenant ON platform_audit_logs (tenant_id, created_at DESC);
      CREATE INDEX ix_platform_audit_logs_created ON platform_audit_logs (created_at DESC);

      -- ───────────── RLS: a plataforma vê todas as empresas, a API das empresas só a sua ─────────────
      -- Políticas permissivas somam-se: tenant_isolation (todos os papéis) OU platform_access (só cobraqui_platform).
      DROP POLICY IF EXISTS platform_access ON tenants;
      CREATE POLICY platform_access ON tenants
        USING (current_user = 'cobraqui_platform') WITH CHECK (current_user = 'cobraqui_platform');
      DROP POLICY IF EXISTS platform_access ON tenant_status_history;
      CREATE POLICY platform_access ON tenant_status_history
        USING (current_user = 'cobraqui_platform') WITH CHECK (current_user = 'cobraqui_platform');

      -- ───────────── funções ─────────────
      -- empresas que trabalham: teste dentro do prazo, ou activas com a assinatura em dia (sem data = sem fim)
      CREATE OR REPLACE FUNCTION operational_tenant_ids() RETURNS TABLE (id int)
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
      AS $$ SELECT t.id FROM tenants t
             WHERE (t.status = 'ACTIVE' AND (t.paid_until IS NULL OR t.paid_until > now()))
                OR (t.status = 'TRIAL'  AND (t.trial_end_at IS NULL OR t.trial_end_at > now()))
             ORDER BY t.id $$;

      -- números de utilização por empresa, sem dados das empresas (só contagens)
      CREATE OR REPLACE FUNCTION platform_tenant_usage() RETURNS TABLE (
        tenant_id int, users_total int, users_active int, debtors int, open_processes int, last_login_at timestamptz)
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
      AS $$
        SELECT t.id,
               COALESCE(u.total, 0)::int, COALESCE(u.active, 0)::int, COALESCE(d.n, 0)::int, COALESCE(p.n, 0)::int, l.at
          FROM tenants t
          LEFT JOIN (SELECT tenant_id, count(*) AS total, count(*) FILTER (WHERE is_active) AS active FROM users GROUP BY tenant_id) u ON u.tenant_id = t.id
          LEFT JOIN (SELECT tenant_id, count(*) AS n FROM debtors GROUP BY tenant_id) d ON d.tenant_id = t.id
          LEFT JOIN (SELECT tenant_id, count(*) AS n FROM processes WHERE closed_at IS NULL GROUP BY tenant_id) p ON p.tenant_id = t.id
          LEFT JOIN (SELECT tenant_id, max(created_at) AS at FROM audit_logs WHERE action = 'USER_LOGIN' GROUP BY tenant_id) l ON l.tenant_id = t.id
      $$;

      -- administradores de uma empresa (perfil super-admin): para o detalhe e para reenviar o convite
      CREATE OR REPLACE FUNCTION platform_tenant_admins(p_tenant int) RETURNS TABLE (
        id int, full_name text, email text, is_active boolean, first_access boolean, last_login_at timestamptz)
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
      AS $$
        SELECT u.id, u.full_name::text, u.email::text, u.is_active, u.first_access,
               (SELECT max(a.created_at) FROM audit_logs a
                 WHERE a.tenant_id = u.tenant_id AND a.action = 'USER_LOGIN' AND a.entity_id = u.id::text)
          FROM users u JOIN roles r ON r.tenant_id = u.tenant_id AND r.id = u.role_id
         WHERE u.tenant_id = p_tenant AND r.slug = 'super-admin'
         ORDER BY u.id
      $$;

      REVOKE ALL ON FUNCTION operational_tenant_ids() FROM PUBLIC;
      REVOKE ALL ON FUNCTION platform_tenant_usage() FROM PUBLIC;
      REVOKE ALL ON FUNCTION platform_tenant_admins(int) FROM PUBLIC;

      -- ───────────── permissões dos papéis (se já existirem; db-roles.sql repete isto) ─────────────
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cobraqui_app') THEN
          GRANT EXECUTE ON FUNCTION operational_tenant_ids() TO cobraqui_app;
          -- a API das empresas lê a sua empresa, mas não a altera nem vê a plataforma
          REVOKE INSERT, UPDATE, DELETE ON tenants, tenant_status_history FROM cobraqui_app;
          REVOKE ALL ON platform_admins, tenant_subscription_periods, tenant_lifecycle_notices, platform_audit_logs FROM cobraqui_app;
          REVOKE ALL ON FUNCTION platform_tenant_usage(), platform_tenant_admins(int) FROM cobraqui_app;
        END IF;
      END $$;
    `);
    // papel da plataforma: se já existir, recebe já as permissões (senão, db-roles.sql trata disso ao criá-lo)
    await q.query(PLATFORM_GRANTS_SQL);
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(`
      DROP POLICY IF EXISTS platform_access ON tenants;
      DROP POLICY IF EXISTS platform_access ON tenant_status_history;
      DROP FUNCTION IF EXISTS platform_tenant_usage();
      DROP FUNCTION IF EXISTS platform_tenant_admins(int);
      CREATE OR REPLACE FUNCTION operational_tenant_ids() RETURNS TABLE (id int)
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
      AS $$ SELECT t.id FROM tenants t
             WHERE t.status = 'ACTIVE' OR (t.status = 'TRIAL' AND (t.trial_end_at IS NULL OR t.trial_end_at > now()))
             ORDER BY t.id $$;
      DROP TABLE IF EXISTS platform_audit_logs, tenant_lifecycle_notices, tenant_subscription_periods;
      ALTER TABLE tenant_status_history DROP COLUMN IF EXISTS changed_by_admin_id;
      ALTER TABLE tenants DROP COLUMN IF EXISTS plan, DROP COLUMN IF EXISTS paid_until, DROP COLUMN IF EXISTS contact_email,
        DROP COLUMN IF EXISTS contact_phone, DROP COLUMN IF EXISTS address, DROP COLUMN IF EXISTS notes,
        DROP COLUMN IF EXISTS owner_user_id, DROP COLUMN IF EXISTS created_by_admin_id, DROP COLUMN IF EXISTS status_changed_by_admin_id;
      DROP TABLE IF EXISTS platform_admins;
    `);
  }
}
