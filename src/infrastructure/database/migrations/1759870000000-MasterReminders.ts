import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Lembretes da régua master: regras por contexto (cobrança normal / negociações), antes e depois do vencimento.
 * As execuções são a trava contra duplicados (1 por regra e por factura/parcela) e o histórico.
 */
export class MasterReminders1759870000000 implements MigrationInterface {
  name = 'MasterReminders1759870000000';

  async up(q: QueryRunner): Promise<void> {
    await q.query(`
      ALTER TABLE collection_policies
        ADD COLUMN IF NOT EXISTS normal_reminders_enabled      boolean NOT NULL DEFAULT false,
        ADD COLUMN IF NOT EXISTS negotiation_reminders_enabled boolean NOT NULL DEFAULT false;

      CREATE TABLE IF NOT EXISTS collection_reminder_rules (
        id                serial PRIMARY KEY,
        policy_id         smallint NOT NULL DEFAULT 1 REFERENCES collection_policies(id) ON DELETE CASCADE,
        context           varchar(12) NOT NULL CHECK (context IN ('NORMAL','NEGOTIATION')),
        -- negativo = dias antes do vencimento; 0 = no dia; positivo = dias depois
        offset_days       int NOT NULL CHECK (offset_days BETWEEN -365 AND 3650),
        recipient         varchar(8) NOT NULL CHECK (recipient IN ('DEBTOR','MANAGER','BOTH')),
        channel           varchar(10) NOT NULL DEFAULT 'NONE' CHECK (channel IN ('NONE','EMAIL','SMS','EMAIL_SMS')),
        title             varchar(150) NOT NULL,
        subject           varchar(200),
        message_template  text NOT NULL,
        is_active         boolean NOT NULL DEFAULT true,
        removed_at        timestamptz,
        created_at        timestamptz NOT NULL DEFAULT now(),
        updated_at        timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT ck_reminder_rule_channel CHECK ((recipient = 'MANAGER') = (channel = 'NONE'))
      );
      CREATE INDEX IF NOT EXISTS ix_reminder_rules_live ON collection_reminder_rules (context, offset_days) WHERE removed_at IS NULL AND is_active;

      CREATE TABLE IF NOT EXISTS collection_reminder_executions (
        id             bigserial PRIMARY KEY,
        rule_id        int NOT NULL REFERENCES collection_reminder_rules(id) ON DELETE CASCADE,
        target_type    varchar(12) NOT NULL CHECK (target_type IN ('INVOICE','INSTALLMENT')),
        target_id      int NOT NULL,
        debtor_id      int NOT NULL REFERENCES debtors(id) ON DELETE CASCADE,
        process_id     int REFERENCES processes(id) ON DELETE SET NULL,
        agent_id       int REFERENCES users(id) ON DELETE SET NULL,
        executed_on    date NOT NULL,
        status         varchar(22) NOT NULL CHECK (status IN
                         ('QUEUED','SENT','AWAITING_APPROVAL','DISMISSED','INTERNAL','SUPPRESSED_OPPOSITION','NO_CONTACT','CANCELLED_SETTLED')),
        decided_by_id  int REFERENCES users(id) ON DELETE SET NULL,
        decided_at     timestamptz,
        note           text,
        created_at     timestamptz NOT NULL DEFAULT now(),
        updated_at     timestamptz NOT NULL DEFAULT now()
      );
      CREATE UNIQUE INDEX IF NOT EXISTS ux_reminder_executions ON collection_reminder_executions (rule_id, target_type, target_id);
      CREATE INDEX IF NOT EXISTS ix_reminder_executions_pending ON collection_reminder_executions (agent_id, created_at DESC) WHERE status = 'AWAITING_APPROVAL';
      CREATE INDEX IF NOT EXISTS ix_reminder_executions_history ON collection_reminder_executions (created_at DESC);
      CREATE INDEX IF NOT EXISTS ix_reminder_executions_debtor ON collection_reminder_executions (debtor_id);
    `);
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(`
      DROP TABLE IF EXISTS collection_reminder_executions, collection_reminder_rules;
      ALTER TABLE collection_policies DROP COLUMN IF EXISTS normal_reminders_enabled, DROP COLUMN IF EXISTS negotiation_reminders_enabled;
    `);
  }
}
