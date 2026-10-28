/**
 * Permissões do papel `cobraqui_platform` (API da plataforma). Igual ao bloco em scripts/tenancy/db-roles.sql;
 * a migração TenantLifecycle aplica-o quando o papel já existe.
 *
 *  - tabelas da plataforma: ler e escrever;
 *  - criação de empresas: ler e inserir só nas tabelas de configuração inicial, e sempre sob RLS (na empresa nova);
 *  - nenhuma permissão sobre devedores, facturas, processos, pagamentos ou contactos.
 */
export const PLATFORM_GRANTS_SQL = `
DO $grants$
DECLARE
  t text;
  s text;
  platform_tables text[] := ARRAY['tenants','tenant_status_history','tenant_subscription_periods','tenant_lifecycle_notices','platform_audit_logs','platform_admins','platform_password_resets'];
  setup_tables text[] := ARRAY['roles','role_permissions','users','debtor_types','categories','contact_types','payment_methods',
                               'collection_policies','collection_policy_step_rules','collection_reminder_rules','integration_settings'];
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cobraqui_platform') THEN RETURN; END IF;
  EXECUTE 'GRANT USAGE ON SCHEMA public TO cobraqui_platform';
  FOREACH t IN ARRAY platform_tables || setup_tables LOOP
    CONTINUE WHEN to_regclass('public.' || t) IS NULL; -- tabela criada por uma migração posterior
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
`;
