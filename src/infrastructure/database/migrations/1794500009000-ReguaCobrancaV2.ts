import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Régua de cobrança v2 (docs do projecto: regua-cobranca-v2.md).
 *
 *  - Linhas da régua com destinatários múltiplos (cliente, agente, gestor) em vez de DEBTOR/MANAGER/BOTH.
 *  - "Contar a partir de": vencimento (factura ou parcela) ou entrada em cobrança do processo (só alertas internos).
 *  - Parcelas ao cliente passam a sair automaticamente: as linhas de parcelas para o cliente que já existiam ficam
 *    DESLIGADAS, para cada empresa as rever antes de ligar.
 *  - Lista de clientes em que o agente aprova os lembretes de parcelas antes de saírem (debtor_reminder_exceptions).
 *  - Execuções: alvo PROCESS (entrada em cobrança) e estado SKIPPED_INTERVAL (intervalo mínimo entre mensagens).
 *  - Empresas sem nenhuma linha recebem linhas de exemplo desligadas.
 */
export class ReguaCobrancaV21794500009000 implements MigrationInterface {
  name = 'ReguaCobrancaV21794500009000';

  async up(q: QueryRunner): Promise<void> {
    await q.query(`
      ALTER TABLE collection_reminder_rules
        ADD COLUMN anchor     varchar(16) NOT NULL DEFAULT 'DUE_DATE',
        ADD COLUMN to_debtor  boolean NOT NULL DEFAULT false,
        ADD COLUMN to_agent   boolean NOT NULL DEFAULT false,
        ADD COLUMN to_manager boolean NOT NULL DEFAULT false;
      UPDATE collection_reminder_rules SET to_debtor = recipient IN ('DEBTOR','BOTH'), to_manager = recipient IN ('MANAGER','BOTH');

      -- parcelas: antes ficavam à espera do agente; agora saem sozinhas → as que existiam ficam desligadas até a empresa as rever
      UPDATE collection_reminder_rules SET is_active = false, updated_at = now()
       WHERE context = 'NEGOTIATION' AND to_debtor AND removed_at IS NULL AND is_active;

      ALTER TABLE collection_reminder_rules DROP CONSTRAINT ck_reminder_rule_channel;
      ALTER TABLE collection_reminder_rules DROP COLUMN recipient;
      ALTER TABLE collection_reminder_rules
        ADD CONSTRAINT ck_reminder_rule_anchor CHECK (anchor IN ('DUE_DATE','COLLECTION_START')),
        ADD CONSTRAINT ck_reminder_rule_recipients CHECK (to_debtor OR to_agent OR to_manager),
        ADD CONSTRAINT ck_reminder_rule_channel CHECK (to_debtor = (channel <> 'NONE')),
        -- entrada em cobrança: só cobrança normal, só alertas internos, só "no dia" ou "depois"
        ADD CONSTRAINT ck_reminder_rule_collection_start CHECK (anchor = 'DUE_DATE' OR (context = 'NORMAL' AND NOT to_debtor AND offset_days >= 0));

      ALTER TABLE collection_reminder_executions DROP CONSTRAINT collection_reminder_executions_target_type_check;
      ALTER TABLE collection_reminder_executions ADD CONSTRAINT collection_reminder_executions_target_type_check
        CHECK (target_type IN ('INVOICE','INSTALLMENT','PROCESS'));
      ALTER TABLE collection_reminder_executions DROP CONSTRAINT collection_reminder_executions_status_check;
      ALTER TABLE collection_reminder_executions ADD CONSTRAINT collection_reminder_executions_status_check
        CHECK (status IN ('QUEUED','SENT','AWAITING_APPROVAL','DISMISSED','INTERNAL','SUPPRESSED_OPPOSITION','NO_CONTACT','CANCELLED_SETTLED','SKIPPED_INTERVAL'));
      -- intervalo mínimo: última mensagem ao cliente
      CREATE INDEX ix_reminder_executions_debtor_sent ON collection_reminder_executions (tenant_id, debtor_id, executed_on DESC)
        WHERE status IN ('QUEUED','SENT');

      CREATE TABLE debtor_reminder_exceptions (
        tenant_id     int NOT NULL DEFAULT app_tenant_id() REFERENCES tenants(id),
        debtor_id     int NOT NULL,
        note          varchar(500),
        created_by_id int,
        created_at    timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (tenant_id, debtor_id),
        FOREIGN KEY (tenant_id, debtor_id) REFERENCES debtors(tenant_id, id) ON DELETE CASCADE,
        FOREIGN KEY (tenant_id, created_by_id) REFERENCES users(tenant_id, id) ON DELETE SET NULL (created_by_id)
      );
      ALTER TABLE debtor_reminder_exceptions ENABLE ROW LEVEL SECURITY;
      ALTER TABLE debtor_reminder_exceptions FORCE ROW LEVEL SECURITY;
      CREATE POLICY tenant_isolation ON debtor_reminder_exceptions USING (tenant_id = app_tenant_id()) WITH CHECK (tenant_id = app_tenant_id());

      -- a plataforma cria as linhas de exemplo nas empresas novas (configuração inicial, sob RLS)
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cobraqui_platform') THEN
          GRANT SELECT, INSERT ON collection_reminder_rules TO cobraqui_platform;
          GRANT USAGE, SELECT ON SEQUENCE collection_reminder_rules_id_seq TO cobraqui_platform;
        END IF;
      END $$;
    `);

    // linhas de exemplo (desligadas) para as empresas que ainda não têm nenhuma
    await q.query(`
      INSERT INTO collection_reminder_rules (tenant_id, policy_id, context, anchor, offset_days, to_debtor, to_agent, to_manager, channel, title, subject, message_template, is_active)
      SELECT cp.tenant_id, cp.id, x.context, x.anchor, x.offset_days, x.to_debtor, x.to_agent, x.to_manager, x.channel, x.title, x.subject, x.message_template, false
        FROM collection_policies cp
        CROSS JOIN (VALUES ${EXAMPLE_ROWS}) AS x(context, anchor, offset_days, to_debtor, to_agent, to_manager, channel, title, subject, message_template)
       WHERE NOT EXISTS (SELECT 1 FROM collection_reminder_rules r WHERE r.tenant_id = cp.tenant_id)
    `);
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cobraqui_platform') THEN
          REVOKE INSERT ON collection_reminder_rules FROM cobraqui_platform;
        END IF;
      END $$;
      DROP TABLE IF EXISTS debtor_reminder_exceptions;
      DROP INDEX IF EXISTS ix_reminder_executions_debtor_sent;
      UPDATE collection_reminder_executions SET status = 'DISMISSED' WHERE status = 'SKIPPED_INTERVAL';
      DELETE FROM collection_reminder_executions WHERE target_type = 'PROCESS';
      ALTER TABLE collection_reminder_executions DROP CONSTRAINT collection_reminder_executions_status_check;
      ALTER TABLE collection_reminder_executions ADD CONSTRAINT collection_reminder_executions_status_check
        CHECK (status IN ('QUEUED','SENT','AWAITING_APPROVAL','DISMISSED','INTERNAL','SUPPRESSED_OPPOSITION','NO_CONTACT','CANCELLED_SETTLED'));
      ALTER TABLE collection_reminder_executions DROP CONSTRAINT collection_reminder_executions_target_type_check;
      ALTER TABLE collection_reminder_executions ADD CONSTRAINT collection_reminder_executions_target_type_check CHECK (target_type IN ('INVOICE','INSTALLMENT'));

      DELETE FROM collection_reminder_rules WHERE anchor = 'COLLECTION_START';
      ALTER TABLE collection_reminder_rules DROP CONSTRAINT ck_reminder_rule_collection_start, DROP CONSTRAINT ck_reminder_rule_channel,
        DROP CONSTRAINT ck_reminder_rule_recipients, DROP CONSTRAINT ck_reminder_rule_anchor;
      ALTER TABLE collection_reminder_rules ADD COLUMN recipient varchar(8);
      UPDATE collection_reminder_rules SET recipient = CASE WHEN to_debtor AND (to_manager OR to_agent) THEN 'BOTH' WHEN to_debtor THEN 'DEBTOR' ELSE 'MANAGER' END;
      ALTER TABLE collection_reminder_rules ALTER COLUMN recipient SET NOT NULL,
        ADD CONSTRAINT collection_reminder_rules_recipient_check CHECK (recipient IN ('DEBTOR','MANAGER','BOTH')),
        ADD CONSTRAINT ck_reminder_rule_channel CHECK ((recipient = 'MANAGER') = (channel = 'NONE'));
      ALTER TABLE collection_reminder_rules DROP COLUMN anchor, DROP COLUMN to_debtor, DROP COLUMN to_agent, DROP COLUMN to_manager;
    `);
  }
}

/** Linhas de exemplo (também usadas nas empresas novas: tenant-defaults). Todas desligadas. */
const EXAMPLE_ROWS = `
  ('NORMAL','DUE_DATE',-5, true,false,false,'EMAIL','Factura a vencer','A sua factura vence a {{data_vencimento}}',
   'Caro(a) {{cliente_nome}}, a factura {{factura_referencia}}, no valor de {{valor}}, vence a {{data_vencimento}} (daqui a {{dias_para_vencimento}} dias).'),
  ('NORMAL','DUE_DATE',0, true,false,false,'EMAIL','Factura vence hoje','A sua factura vence hoje',
   'Caro(a) {{cliente_nome}}, a factura {{factura_referencia}}, no valor de {{valor}}, vence hoje.'),
  ('NORMAL','DUE_DATE',10, true,false,true,'EMAIL','Factura em atraso','Factura em atraso desde {{data_vencimento}}',
   'Caro(a) {{cliente_nome}}, a factura {{factura_referencia}}, no valor de {{valor}}, venceu a {{data_vencimento}} e continua por pagar ({{dias_em_atraso}} dias).'),
  ('NORMAL','COLLECTION_START',30, false,true,true,'NONE','30 dias em cobrança sem acordo',NULL,
   'O processo {{processo_referencia}} de {{cliente_nome}} está há {{dias_em_cobranca}} dias em cobrança sem acordo ({{valor}}). Dar atenção.'),
  ('NEGOTIATION','DUE_DATE',-3, true,false,false,'EMAIL','Parcela a vencer','A parcela {{parcela_numero}} vence a {{data_vencimento}}',
   'Caro(a) {{cliente_nome}}, a parcela {{parcela_numero}} do seu acordo (processo {{processo_referencia}}), no valor de {{valor}}, vence a {{data_vencimento}}.'),
  ('NEGOTIATION','DUE_DATE',0, true,false,false,'EMAIL','Parcela vence hoje','A parcela {{parcela_numero}} vence hoje',
   'Caro(a) {{cliente_nome}}, a parcela {{parcela_numero}} do seu acordo (processo {{processo_referencia}}), no valor de {{valor}}, vence hoje.'),
  ('NEGOTIATION','DUE_DATE',1, true,false,true,'EMAIL','Parcela vencida','A parcela {{parcela_numero}} venceu a {{data_vencimento}}',
   'Caro(a) {{cliente_nome}}, a parcela {{parcela_numero}} do seu acordo (processo {{processo_referencia}}), no valor de {{valor}}, venceu a {{data_vencimento}} e ainda não recebemos o pagamento.'),
  ('NEGOTIATION','DUE_DATE',5, false,true,true,'NONE','Parcela em atraso: dar atenção',NULL,
   'A parcela {{parcela_numero}} de {{cliente_nome}} (processo {{processo_referencia}}) está em atraso há {{dias_em_atraso}} dias. Dar atenção.')`;
