-- Papéis da base de dados para o Cobraqui multi-empresa. Correr UMA vez, como superutilizador, na base da API:
--   psql -U postgres -d cobra_aqui -v app_password="'…'" -v platform_password="'…'" -f scripts/tenancy/db-roles.sql
-- Depois: DB_USER=cobraqui_app e DB_PLATFORM_USER=cobraqui_platform na API. As migrações continuam com o utilizador
-- dono das tabelas (DB_MIGRATION_USER). Pode correr-se outra vez sem problema (por exemplo, depois de novas migrações).
--
-- cobraqui_app : a API. NÃO é superutilizador nem tem BYPASSRLS → as políticas RLS aplicam-se sempre.
-- O dono das tabelas (hoje "postgres") é quem corre as migrações e é dono das funções auth_* (que precisam de ver
-- o utilizador antes de se saber a empresa). Nunca usar o dono na API.
-- cobraqui_platform : a área da equipa Cobraqui (/plataforma). Vê todas as empresas na tabela `tenants`, mas não tem
-- acesso aos dados de cobrança; na criação de uma empresa só insere a configuração inicial, sob RLS, nessa empresa.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cobraqui_app') THEN
    CREATE ROLE cobraqui_app LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT;
  END IF;
END $$;
ALTER ROLE cobraqui_app WITH PASSWORD :app_password;
ALTER ROLE cobraqui_app NOSUPERUSER NOBYPASSRLS;

GRANT CONNECT ON DATABASE :"DBNAME" TO cobraqui_app;
GRANT USAGE ON SCHEMA public TO cobraqui_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO cobraqui_app;
GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO cobraqui_app;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO cobraqui_app;
-- tabelas e funções criadas por migrações futuras (feitas pelo mesmo dono) ficam logo acessíveis
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO cobraqui_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO cobraqui_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO cobraqui_app;
-- a API nunca mexe no esquema nem no histórico de migrações
REVOKE CREATE ON SCHEMA public FROM cobraqui_app;
REVOKE INSERT, UPDATE, DELETE ON schema_migrations FROM cobraqui_app;
-- a API das empresas lê a sua empresa, mas não a altera nem vê as tabelas da plataforma
DO $$ BEGIN
  IF to_regclass('public.tenant_status_history') IS NOT NULL THEN
    REVOKE INSERT, UPDATE, DELETE ON tenants, tenant_status_history FROM cobraqui_app;
  END IF;
  IF to_regclass('public.platform_admins') IS NOT NULL THEN
    REVOKE ALL ON platform_admins, tenant_subscription_periods, tenant_lifecycle_notices, platform_audit_logs FROM cobraqui_app;
    IF to_regclass('public.platform_password_resets') IS NOT NULL THEN REVOKE ALL ON platform_password_resets FROM cobraqui_app; END IF;
    REVOKE ALL ON FUNCTION platform_tenant_usage(), platform_tenant_admins(int) FROM cobraqui_app;
  END IF;
END $$;

-- ───────────── papel da plataforma ─────────────
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cobraqui_platform') THEN
    CREATE ROLE cobraqui_platform LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT;
  END IF;
END $$;
ALTER ROLE cobraqui_platform WITH PASSWORD :platform_password;
ALTER ROLE cobraqui_platform NOSUPERUSER NOBYPASSRLS;
GRANT CONNECT ON DATABASE :"DBNAME" TO cobraqui_platform;
-- permissões: só depois da migração TenantLifecycle (o bloco não faz nada antes disso)
DO $grants$
DECLARE
  t text;
  s text;
  platform_tables text[] := ARRAY['tenants','tenant_status_history','tenant_subscription_periods','tenant_lifecycle_notices','platform_audit_logs','platform_admins','platform_password_resets'];
  setup_tables text[] := ARRAY['roles','role_permissions','users','debtor_types','categories','contact_types','payment_methods',
                               'collection_policies','collection_policy_step_rules','collection_reminder_rules','integration_settings'];
BEGIN
  IF to_regclass('public.platform_admins') IS NULL THEN
    RAISE NOTICE 'cobraqui_platform criado; corra npm run migration:run e depois este script outra vez para lhe dar as permissões';
    RETURN;
  END IF;
  EXECUTE 'GRANT USAGE ON SCHEMA public TO cobraqui_platform';
  FOREACH t IN ARRAY platform_tables || setup_tables LOOP
    CONTINUE WHEN to_regclass('public.' || t) IS NULL;
    EXECUTE format('GRANT SELECT, INSERT ON %I TO cobraqui_platform', t);
    s := CASE WHEN EXISTS (SELECT 1 FROM information_schema.columns c WHERE c.table_schema = 'public' AND c.table_name = t AND c.column_name = 'id')
              THEN pg_get_serial_sequence(t, 'id') END;
    IF s IS NOT NULL THEN EXECUTE format('GRANT USAGE, SELECT ON SEQUENCE %s TO cobraqui_platform', s); END IF;
  END LOOP;
  FOREACH t IN ARRAY platform_tables LOOP
    CONTINUE WHEN to_regclass('public.' || t) IS NULL;
    EXECUTE format('GRANT UPDATE ON %I TO cobraqui_platform', t);
  END LOOP;
  -- reserva de avisos desfeita quando o envio falha
  EXECUTE 'GRANT DELETE ON tenant_lifecycle_notices TO cobraqui_platform';
  EXECUTE 'GRANT SELECT ON permissions, currencies TO cobraqui_platform';
  EXECUTE 'GRANT EXECUTE ON FUNCTION app_tenant_id(), platform_tenant_usage(), platform_tenant_admins(int) TO cobraqui_platform';
END $grants$;
