import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Régua de cobrança: as linhas "dias em cobrança" (a contar da entrada do processo em cobrança) passam a poder
 * enviar ao cliente — o "aviso de cobrança". Cobre as facturas registadas já vencidas, a que nenhuma linha
 * "a contar do vencimento" chega. Cada empresa recebe uma linha de exemplo DESLIGADA ("Aviso de cobrança", no dia
 * em que entra em cobrança, cliente + agente), salvo se já tiver uma linha destas para o cliente.
 */
const NOTICE_TEXT =
  "E'Caro(a) {{cliente_nome}}, até à data não recebemos o pagamento de {{quantidade}} factura(s), no total de {{valor}}:\\n{{lista}}\\n" +
  "Para regularizar ou combinar um plano de pagamento, contacte-nos. Se já pagou, ignore esta mensagem.'";

export class CollectionNoticeToDebtor1794500011000 implements MigrationInterface {
  name = 'CollectionNoticeToDebtor1794500011000';

  async up(q: QueryRunner): Promise<void> {
    await q.query(`
      ALTER TABLE collection_reminder_rules DROP CONSTRAINT ck_reminder_rule_collection_start;
      -- entrada em cobrança: só cobrança normal, só "no dia" ou "depois" (o cliente pode receber)
      ALTER TABLE collection_reminder_rules
        ADD CONSTRAINT ck_reminder_rule_collection_start CHECK (anchor = 'DUE_DATE' OR (context = 'NORMAL' AND offset_days >= 0));
    `);
    await q.query(`
      INSERT INTO collection_reminder_rules (tenant_id, policy_id, context, anchor, offset_days, to_debtor, to_agent, to_manager, channel, title, subject, message_template, is_active)
      SELECT cp.tenant_id, cp.id, 'NORMAL', 'COLLECTION_START', 0, true, true, false, 'EMAIL', 'Aviso de cobrança', 'Aviso de cobrança: facturas em atraso',
             ${NOTICE_TEXT}, false
        FROM collection_policies cp
       WHERE NOT EXISTS (SELECT 1 FROM collection_reminder_rules r
                          WHERE r.tenant_id = cp.tenant_id AND r.anchor = 'COLLECTION_START' AND r.to_debtor AND r.removed_at IS NULL)
    `);
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(`
      DELETE FROM collection_reminder_executions e USING collection_reminder_rules r
       WHERE r.id = e.rule_id AND r.anchor = 'COLLECTION_START' AND r.to_debtor;
      DELETE FROM collection_reminder_rules WHERE anchor = 'COLLECTION_START' AND to_debtor;
      ALTER TABLE collection_reminder_rules DROP CONSTRAINT ck_reminder_rule_collection_start;
      ALTER TABLE collection_reminder_rules
        ADD CONSTRAINT ck_reminder_rule_collection_start CHECK (anchor = 'DUE_DATE' OR (context = 'NORMAL' AND NOT to_debtor AND offset_days >= 0));
    `);
  }
}
