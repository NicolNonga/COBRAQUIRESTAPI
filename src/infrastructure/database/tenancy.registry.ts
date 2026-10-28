/**
 * Classificação de TODAS as tabelas da base (docs/MULTI-TENANT.md §2). GERADO por scripts/tenancy/gen-tenancy-sql.py.
 * Uma tabela nova tem de entrar numa destas listas: o teste scripts/tenancy/check-isolation.ts falha se aparecer
 * uma tabela não classificada, ou uma tabela de empresa sem tenant_id NOT NULL, RLS forçado e política.
 */
/** Dados de uma empresa: tenant_id + chaves compostas + RLS. */
export const TENANT_TABLES = [
  'audit_logs',
  'categories',
  'collection_costs',
  'collection_ladder_executions',
  'collection_ladder_steps',
  'collection_ladders',
  'collection_policies',
  'collection_policy_step_rules',
  'collection_reminder_executions',
  'collection_reminder_rules',
  'contact_types',
  'contacts',
  'creditor_ledger_entries',
  'creditor_settlements',
  'debtor_contact_persons',
  'debtor_contact_restrictions',
  'debtor_credit_entries',
  'debtor_types',
  'debtor_reminder_exceptions',
  'debtors',
  'external_refs',
  'idempotency_keys',
  'import_batches',
  'integration_company_creditors',
  'integration_review_items',
  'integration_runs',
  'integration_settings',
  'invoice_disputes',
  'invoice_inclusion_requests',
  'invoices',
  'negotiation_client_links',
  'negotiation_installments',
  'negotiation_processes',
  'negotiations',
  'notifications',
  'organizations',
  'payment_allocations',
  'payment_methods',
  'payments',
  'process_assignments',
  'process_invoices',
  'process_transfers',
  'processes',
  'role_permissions',
  'roles',
  'user_permissions',
  'user_wallets',
  'users',
  'wallet_agents'
] as const;
/** Tenant opcional: linhas sem empresa são eventos da plataforma, invisíveis para as empresas. */
export const TENANT_NULLABLE_TABLES = ['audit_logs'] as const;
/** Referência global ou infraestrutura da plataforma (sem RLS). */
export const GLOBAL_TABLES = [
  'currencies',
  'inbox_messages',
  'invoice_states',
  'login_attempts',
  'outbox_messages',
  'password_reset_tokens',
  'permissions',
  'process_states'
] as const;
/** Tabelas da plataforma criadas pelo multi-empresa (RLS própria ou sem dados de empresa). */
export const PLATFORM_TABLES = [
  'tenants',
  'tenant_status_history',
  'schema_migrations',
  'platform_admins',
  'tenant_subscription_periods',
  'tenant_lifecycle_notices',
  'platform_audit_logs',
  'platform_password_resets'
] as const;
/** Só a plataforma (papel cobraqui_platform); a API das empresas não tem acesso nenhum. */
export const PLATFORM_ONLY_TABLES = [
  'platform_admins',
  'tenant_subscription_periods',
  'tenant_lifecycle_notices',
  'platform_audit_logs',
  'platform_password_resets'
] as const;
