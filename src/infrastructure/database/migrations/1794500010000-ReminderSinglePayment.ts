import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Régua de cobrança: lembretes também para acordos de pagamento único.
 * Um pagamento único não grava parcelas; a régua passa a tratar a data limite do acordo como uma parcela
 * "virtual" e regista a execução com o alvo NEGOTIATION (id do acordo).
 */
export class ReminderSinglePayment1794500010000 implements MigrationInterface {
  name = 'ReminderSinglePayment1794500010000';

  async up(q: QueryRunner): Promise<void> {
    await q.query(`
      ALTER TABLE collection_reminder_executions DROP CONSTRAINT collection_reminder_executions_target_type_check;
      ALTER TABLE collection_reminder_executions ADD CONSTRAINT collection_reminder_executions_target_type_check
        CHECK (target_type IN ('INVOICE','INSTALLMENT','PROCESS','NEGOTIATION'));
    `);
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(`
      DELETE FROM collection_reminder_executions WHERE target_type = 'NEGOTIATION';
      ALTER TABLE collection_reminder_executions DROP CONSTRAINT collection_reminder_executions_target_type_check;
      ALTER TABLE collection_reminder_executions ADD CONSTRAINT collection_reminder_executions_target_type_check
        CHECK (target_type IN ('INVOICE','INSTALLMENT','PROCESS'));
    `);
  }
}
