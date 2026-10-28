import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Eliminar pagamentos: só enquanto estão PENDENTES (ainda não abateram nada).
 *
 * Quem registou pode eliminar o seu pagamento pendente se se enganou (valor, comprovativo, acordo errado).
 * Confirmado, anulado ou estornado fica para sempre: o trigger recusa o DELETE na base, seja de onde vier.
 *
 * Substitui, só em `payments`, o trg_payments_no_delete (forbid_delete: nenhum DELETE). As restantes tabelas
 * financeiras (alocações, crédito do devedor, repasses, conta-corrente) continuam com forbid_delete.
 */
export class PaymentDeleteGuard1794500007000 implements MigrationInterface {
  name = 'PaymentDeleteGuard1794500007000';

  async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE OR REPLACE FUNCTION payments_delete_guard() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF OLD.status <> 'PENDING' THEN
          RAISE EXCEPTION 'Registo financeiro: só se eliminam pagamentos pendentes (o pagamento % está %)', OLD.id, OLD.status
            USING ERRCODE = '23001', CONSTRAINT = 'trg_payments_delete_guard';
        END IF;
        RETURN OLD;
      END $$;

      DROP TRIGGER IF EXISTS trg_payments_no_delete ON payments;
      DROP TRIGGER IF EXISTS trg_payments_delete_guard ON payments;
      CREATE TRIGGER trg_payments_delete_guard BEFORE DELETE ON payments
        FOR EACH ROW EXECUTE FUNCTION payments_delete_guard();
    `);
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(`
      DROP TRIGGER IF EXISTS trg_payments_delete_guard ON payments;
      DROP FUNCTION IF EXISTS payments_delete_guard();
      CREATE TRIGGER trg_payments_no_delete BEFORE DELETE ON payments FOR EACH ROW EXECUTE FUNCTION forbid_delete();
    `);
  }
}
