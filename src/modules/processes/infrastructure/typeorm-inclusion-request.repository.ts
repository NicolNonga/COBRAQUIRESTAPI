import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { BaseTypeOrmRepository } from '@/infrastructure/database/base.repository';
import {
  InclusionChannel,
  InclusionDecision,
  InclusionEscalationRow,
  InclusionInvoiceCheck,
  InclusionNoticeRow,
  InclusionNoticeStatus,
  InclusionRequestRepository,
  InclusionRequestView,
  LockedInclusionRequest,
} from '../domain/inclusion-request';

const OPEN = `('PENDING','ACCEPTED','DECLINED','NO_RESPONSE')`;

@Injectable()
export class TypeOrmInclusionRequestRepository extends BaseTypeOrmRepository implements InclusionRequestRepository {
  constructor(@InjectDataSource() ds: DataSource) {
    super(ds);
  }

  listForNegotiation(negotiationId: number): Promise<InclusionRequestView[]> {
    return this.manager.query(
      `SELECT r.id, r.invoice_id AS "invoiceId", i.reference_number AS "invoiceReference", i.amount::text AS amount,
              c.code AS currency, to_char(i.due_date, 'YYYY-MM-DD') AS "dueDate", r.process_id AS "processId",
              r.negotiation_id AS "negotiationId", r.status, r.notice_status AS "noticeStatus", r.pending_since AS "pendingSince",
              r.escalated_at AS "escalatedAt", r.decided_at AS "decidedAt", r.decided_by_id AS "decidedById",
              u.full_name AS "decidedByName", r.decision_channel AS "decisionChannel", r.decision_notes AS "decisionNotes",
              r.included_in_negotiation_id AS "includedInNegotiationId", r.created_at AS "createdAt"
         FROM invoice_inclusion_requests r
         JOIN invoices i ON i.id = r.invoice_id
         JOIN currencies c ON c.id = i.currency_id
         LEFT JOIN users u ON u.id = r.decided_by_id
        WHERE r.process_id IN (SELECT process_id FROM negotiation_processes WHERE negotiation_id = $1)
           OR r.included_in_negotiation_id = $1
        ORDER BY (r.status IN ${OPEN}) DESC, i.due_date, r.id`,
      [negotiationId],
    );
  }

  lockForNegotiation(negotiationId: number, ids: number[]): Promise<LockedInclusionRequest[]> {
    return this.manager.query(
      `SELECT r.id, r.invoice_id AS "invoiceId", r.process_id AS "processId", r.debtor_id AS "debtorId", r.status
         FROM invoice_inclusion_requests r
        WHERE r.id = ANY($2)
          AND r.process_id IN (SELECT process_id FROM negotiation_processes WHERE negotiation_id = $1 AND is_active)
        ORDER BY r.id
        FOR UPDATE OF r`,
      [negotiationId, ids],
    );
  }

  async decide(ids: number[], decision: InclusionDecision, by: { userId: number; channel: InclusionChannel; notes: string }): Promise<void> {
    // reabrir (PENDING) limpa a decisão e volta a contar o tempo para a escalada
    await this.manager.query(
      decision === 'PENDING'
        ? `UPDATE invoice_inclusion_requests
              SET status = 'PENDING', decided_at = NULL, decided_by_id = NULL, decision_channel = NULL,
                  decision_notes = $2, pending_since = now(), escalated_at = NULL, updated_at = now()
            WHERE id = ANY($1)`
        : `UPDATE invoice_inclusion_requests
              SET status = $3, decided_at = now(), decided_by_id = $4, decision_channel = $5, decision_notes = $2, updated_at = now()
            WHERE id = ANY($1)`,
      decision === 'PENDING' ? [ids, by.notes] : [ids, by.notes, decision, by.userId, by.channel],
    );
  }

  lockInvoices(invoiceIds: number[]): Promise<InclusionInvoiceCheck[]> {
    return this.manager.query(
      `SELECT i.id AS "invoiceId", i.reference_number AS reference, i.debtor_id AS "debtorId", i.amount::text AS amount,
              s.code AS "stateCode", i.in_process AS "inProcess",
              (SELECT pi.process_id FROM process_invoices pi WHERE pi.invoice_id = i.id) AS "linkedProcessId",
              EXISTS (SELECT 1 FROM invoice_disputes d WHERE d.invoice_id = i.id AND d.status = 'OPEN') AS "inDispute"
         FROM invoices i
         JOIN invoice_states s ON s.id = i.invoice_state_id
        WHERE i.id = ANY($1)
        ORDER BY i.id
        FOR UPDATE OF i`,
      [invoiceIds],
    );
  }

  async linkToProcess(rows: Array<{ invoiceId: number; processId: number }>): Promise<void> {
    if (!rows.length) return;
    // a guarda da base (trigger) recusa ligar facturas a processos com acordo activo; a inclusão é a excepção
    await this.manager.query(`SELECT set_config('app.allow_negotiated_link', 'on', true)`);
    await this.manager.query(
      `WITH src AS (SELECT * FROM unnest($1::int[], $2::int[]) AS t(invoice_id, process_id)),
            ins AS (INSERT INTO process_invoices (process_id, invoice_id) SELECT process_id, invoice_id FROM src RETURNING invoice_id)
       UPDATE invoices SET in_process = true, updated_at = now() WHERE id IN (SELECT invoice_id FROM ins)`,
      [rows.map((r) => r.invoiceId), rows.map((r) => r.processId)],
    );
    await this.manager.query(`SELECT set_config('app.allow_negotiated_link', 'off', true)`);
  }

  async markIncluded(ids: number[], negotiationId: number): Promise<void> {
    await this.manager.query(
      `UPDATE invoice_inclusion_requests SET status = 'INCLUDED', included_in_negotiation_id = $2, updated_at = now() WHERE id = ANY($1)`,
      [ids, negotiationId],
    );
  }

  async releaseWithoutActiveNegotiation(): Promise<number> {
    // acordo terminado (concluído, cancelado, quebrado, rejeitado) ou factura já resolvida (paga/anulada):
    // a pendência fecha; se a factura ainda estiver vencida, entra no processo pelo fluxo normal
    const [, affected] = await this.manager.query(
      `UPDATE invoice_inclusion_requests r
          SET status = 'RELEASED', released_at = now(), updated_at = now()
        WHERE r.status IN ${OPEN}
          AND (NOT EXISTS (SELECT 1 FROM negotiation_processes np WHERE np.process_id = r.process_id AND np.is_active)
               OR EXISTS (SELECT 1 FROM invoices i JOIN invoice_states s ON s.id = i.invoice_state_id
                           WHERE i.id = r.invoice_id AND s.code IN ('PAID','CANCELLED')))`,
    );
    return affected ?? 0;
  }

  noticeRows(ids: number[]): Promise<InclusionNoticeRow[]> {
    if (!ids.length) return Promise.resolve([]);
    return this.manager.query(
      `SELECT r.id AS "requestId", i.reference_number AS "invoiceReference", i.amount::text AS amount, c.code AS currency,
              to_char(i.due_date, 'DD/MM/YYYY') AS "dueDate", r.process_id AS "processId", r.negotiation_id AS "negotiationId",
              r.debtor_id AS "debtorId", d.name AS "debtorName", d.email AS "debtorEmail",
              (SELECT pa.user_id FROM process_assignments pa WHERE pa.process_id = r.process_id) AS "agentId",
              n.created_by_id AS "negotiationOwnerId",
              (SELECT t.name FROM tenants t WHERE t.id = app_tenant_id()) AS "tenantName"
         FROM invoice_inclusion_requests r
         JOIN invoices i ON i.id = r.invoice_id
         JOIN currencies c ON c.id = i.currency_id
         JOIN debtors d ON d.id = r.debtor_id
         JOIN negotiations n ON n.id = r.negotiation_id
        WHERE r.id = ANY($1)
        ORDER BY r.debtor_id, i.due_date, r.id`,
      [ids],
    );
  }

  async setNoticeStatus(ids: number[], status: InclusionNoticeStatus): Promise<void> {
    if (!ids.length) return;
    await this.manager.query(`UPDATE invoice_inclusion_requests SET notice_status = $2, updated_at = now() WHERE id = ANY($1)`, [ids, status]);
  }

  claimToEscalate(before: Date, limit: number): Promise<InclusionEscalationRow[]> {
    return this.manager.query(
      `WITH due AS (
         SELECT r.id FROM invoice_inclusion_requests r
          WHERE r.status = 'PENDING' AND r.escalated_at IS NULL AND r.pending_since <= $1
          ORDER BY r.pending_since, r.id
          LIMIT $2
          FOR UPDATE SKIP LOCKED
       )
       SELECT r.id AS "requestId", i.reference_number AS "invoiceReference", d.name AS "debtorName",
              r.process_id AS "processId", r.negotiation_id AS "negotiationId",
              pa.user_id AS "agentId", ua.full_name AS "agentName",
              (SELECT wa.manager_id FROM wallet_agents wa WHERE wa.agent_id = pa.user_id) AS "managerId",
              (SELECT n.created_by_id FROM negotiation_processes np JOIN negotiations n ON n.id = np.negotiation_id
                WHERE np.process_id = r.process_id AND np.is_active) AS "negotiationOwnerId",
              r.pending_since AS "pendingSince"
         FROM due JOIN invoice_inclusion_requests r ON r.id = due.id
         JOIN invoices i ON i.id = r.invoice_id
         JOIN debtors d ON d.id = r.debtor_id
         LEFT JOIN process_assignments pa ON pa.process_id = r.process_id
         LEFT JOIN users ua ON ua.id = pa.user_id
        ORDER BY r.pending_since, r.id`,
      [before, limit],
    );
  }

  async markEscalated(ids: number[]): Promise<void> {
    if (!ids.length) return;
    await this.manager.query(`UPDATE invoice_inclusion_requests SET escalated_at = now(), updated_at = now() WHERE id = ANY($1)`, [ids]);
  }
}
