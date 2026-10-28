import { REMINDER_EXAMPLE_ROWS } from '@/modules/collection-ladders/infrastructure/reminder-examples.sql';

/**
 * Configuração inicial de uma empresa nova (corre dentro da transacção de criação, já com a empresa no contexto).
 * Igual ao que a instalação original recebeu das migrações e de seeds/reference-data.sql: perfis, catálogos,
 * régua master (lembretes desligados) e integração em rascunho. As permissões dos perfis vêm do catálogo do código.
 */
export const TENANT_DEFAULTS_SQL = `
INSERT INTO roles (slug, name, description, is_manager) VALUES
  ('super-admin', 'super-admin', 'Administrador do sistema', false),
  ('gestor_role', 'Gestor', 'Gestor de carteira', true),
  ('agente_role', 'Agente', 'Agente de cobrança', false);

INSERT INTO debtor_types (name, description, is_company) VALUES
  ('Empresa', 'Pessoa colectiva', true), ('Pessoa Física', 'Pessoa singular', false);

INSERT INTO categories (name) VALUES ('Júnior'), ('Pleno'), ('Sénior');

INSERT INTO contact_types (name) VALUES ('Chamada telefónica'), ('E-mail'), ('SMS'), ('Visita presencial');

INSERT INTO payment_methods (name, requires_reference) VALUES
  ('Transferência bancária', true), ('Depósito bancário', true), ('Multicaixa / Referência', true), ('Numerário', false);

INSERT INTO collection_policies (id, name, description, grace_days, max_collection_days, max_steps, max_contacts_per_process,
                                 allowed_debtor_channels, min_days_between_debtor_messages)
VALUES (app_tenant_id(), 'Régua master', 'Limites que todas as réguas de cobrança têm de cumprir.', 0, 365, 50, NULL, '{EMAIL,SMS}', 0);

INSERT INTO collection_policy_step_rules (policy_id, action_type, min_day, max_day, max_fulfillment_days, is_required)
SELECT app_tenant_id(), a, 0, 365, NULL, false
  FROM unnest(ARRAY['CONTACT_REMINDER','NEGOTIATION_SUGGESTION','ESCALATION','CUSTOM_ALERT']) AS a;

INSERT INTO integration_settings (id) VALUES (app_tenant_id());

-- régua de cobrança: linhas de exemplo, todas desligadas (a empresa revê os dias e os textos e liga as que quiser)
INSERT INTO collection_reminder_rules (policy_id, context, anchor, offset_days, to_debtor, to_agent, to_manager, channel, title, subject, message_template, is_active)
SELECT app_tenant_id(), x.*, false FROM (VALUES ${REMINDER_EXAMPLE_ROWS}) AS x(context, anchor, offset_days, to_debtor, to_agent, to_manager, channel, title, subject, message_template);
`;
