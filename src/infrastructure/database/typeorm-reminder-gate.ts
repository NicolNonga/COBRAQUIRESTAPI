import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { ReminderGate } from '@/shared/application/reminder-gate.port';
import { inTenantTx, tenantQuery } from './transaction-context';

/** Condição "ainda se deve cobrar" por tipo de alvo — usada pelo envio e pela libertação manual. */
export const INVOICE_OPEN_SQL = (invoiceId: string) => `EXISTS (
  SELECT 1 FROM invoices gi JOIN invoice_states gs ON gs.id = gi.invoice_state_id
   WHERE gi.id = ${invoiceId} AND gs.code NOT IN ('PAID','CANCELLED','IN_DISPUTE')
     AND NOT EXISTS (SELECT 1 FROM process_invoices gpi JOIN negotiation_processes gnp ON gnp.process_id = gpi.process_id AND gnp.is_active WHERE gpi.invoice_id = gi.id))`;
export const INSTALLMENT_OPEN_SQL = (installmentId: string) => `EXISTS (
  SELECT 1 FROM negotiation_installments gni JOIN negotiations gn ON gn.id = gni.negotiation_id
   WHERE gni.id = ${installmentId} AND gni.status IN ('PENDING','OVERDUE') AND gn.status = 'ACTIVE')`;

/** o processo ainda tem facturas por pagar (pagas, anuladas e em disputa não contam) */
export const PROCESS_HAS_OPEN_INVOICES = (processId: string) => `EXISTS (
  SELECT 1 FROM process_invoices hpi JOIN invoices hi ON hi.id = hpi.invoice_id JOIN invoice_states hs ON hs.id = hi.invoice_state_id
   WHERE hpi.process_id = ${processId} AND hs.code NOT IN ('PAID','CANCELLED','IN_DISPUTE'))`;
/** aviso de cobrança ("entrada em cobrança"): processo aberto, sem acordo em vigor e com facturas por pagar */
export const PROCESS_OPEN_SQL = (processId: string) => `EXISTS (
  SELECT 1 FROM processes gp
   WHERE gp.id = ${processId} AND gp.closed_at IS NULL
     AND NOT EXISTS (SELECT 1 FROM negotiation_processes gnp WHERE gnp.process_id = gp.id AND gnp.is_active)
     AND ${PROCESS_HAS_OPEN_INVOICES('gp.id')})`;
/** pagamento único: o acordo continua em vigor e ainda falta pagar */
export const NEGOTIATION_OPEN_SQL = (negotiationId: string) => `EXISTS (
  SELECT 1 FROM negotiations gn
   WHERE gn.id = ${negotiationId} AND gn.status = 'ACTIVE' AND NOT gn.is_installment
     AND gn.final_amount > COALESCE((SELECT sum(gpa.amount) FROM payment_allocations gpa WHERE gpa.negotiation_id = gn.id AND gpa.reversed_at IS NULL), 0))`;
/** "ainda se deve lembrar" para uma execução de acordo (parcela ou pagamento único); `e` = alias da execução */
export const DUE_OPEN_SQL = (e: string) =>
  `CASE WHEN ${e}.target_type = 'NEGOTIATION' THEN ${NEGOTIATION_OPEN_SQL(`${e}.target_id`)} ELSE ${INSTALLMENT_OPEN_SQL(`${e}.target_id`)} END`;

@Injectable()
export class TypeOrmReminderGate extends ReminderGate {
  constructor(@InjectDataSource() private readonly ds: DataSource) {
    super();
  }

  async partition(executionIds: number[]): Promise<{ open: number[]; closed: number[] }> {
    if (!executionIds.length) return { open: [], closed: [] };
    const rows: Array<{ id: string; open: boolean }> = await tenantQuery(this.ds, 
      `SELECT e.id, CASE e.target_type WHEN 'INVOICE' THEN ${INVOICE_OPEN_SQL('e.target_id')} WHEN 'PROCESS' THEN ${PROCESS_OPEN_SQL('e.target_id')}
                         ELSE ${DUE_OPEN_SQL('e')} END AS open
         FROM collection_reminder_executions e WHERE e.id = ANY($1::bigint[])`,
      [executionIds],
    );
    const found = new Map(rows.map((r) => [Number(r.id), r.open]));
    // execução que já não existe (regra apagada, devedor removido) conta como fechada
    return { open: executionIds.filter((id) => found.get(id) === true), closed: executionIds.filter((id) => found.get(id) !== true) };
  }

  async markSent(executionIds: number[]): Promise<void> {
    if (!executionIds.length) return;
    await tenantQuery(this.ds, `UPDATE collection_reminder_executions SET status = 'SENT', updated_at = now() WHERE id = ANY($1::bigint[]) AND status = 'QUEUED'`, [executionIds]);
  }

  async cancelMessage(open: number[], closed: number[]): Promise<void> {
    await inTenantTx(this.ds, async (m) => {
      if (closed.length) await m.query(`UPDATE collection_reminder_executions SET status = 'CANCELLED_SETTLED', updated_at = now() WHERE id = ANY($1::bigint[])`, [closed]);
      if (!open.length) return;
      // parcelas e pagamentos únicos: voltam a aguardar o agente; facturas e avisos de cobrança: apaga-se a execução para o motor voltar a agrupá-las (texto certo)
      await m.query(`UPDATE collection_reminder_executions SET status = 'AWAITING_APPROVAL', decided_by_id = NULL, decided_at = NULL, updated_at = now() WHERE id = ANY($1::bigint[]) AND target_type IN ('INSTALLMENT','NEGOTIATION')`, [open]);
      await m.query(`DELETE FROM collection_reminder_executions WHERE id = ANY($1::bigint[]) AND target_type IN ('INVOICE','PROCESS')`, [open]);
    });
  }
}
