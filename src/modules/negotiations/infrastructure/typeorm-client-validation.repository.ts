import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { BaseTypeOrmRepository } from '@/infrastructure/database/base.repository';
import { ClientTerms, SecondFactorKind } from '../domain/client-validation';
import { ClientDecision, ClientDelivery, ClientLink, ClientLinkView, ClientValidationRepository } from '../domain/client-validation.repository';

const LINK_COLS = `l.id, l.negotiation_id AS "negotiationId", l.negotiation_version AS "negotiationVersion", l.terms_hash AS "termsHash",
  l.status, l.failed_attempts AS "failedAttempts", l.expires_at AS "expiresAt", l.sent_to AS "sentTo", l.delivery, l.pin_hash AS "pinHash"`;

@Injectable()
export class TypeOrmClientValidationRepository extends BaseTypeOrmRepository implements ClientValidationRepository {
  constructor(@InjectDataSource() ds: DataSource) {
    super(ds);
  }

  async termsOf(negotiationId: number): Promise<ClientTerms | null> {
    const [h] = await this.manager.query(
      `SELECT n.id, n.previous_negotiation_id AS "previousNegotiationId", n.debt_amount::text AS "debtAmount",
              n.discount_amount::text AS "discountAmount", n.final_amount::text AS "finalAmount", n.is_installment AS "isInstallment",
              to_char(n.start_date, 'YYYY-MM-DD') AS "startDate", to_char(n.end_date, 'YYYY-MM-DD') AS "endDate",
              d.id AS "debtorId", d.name AS "debtorName", NULLIF(trim(d.email), '') AS "debtorEmail", d.nif AS "debtorNif", d.phone_number AS "debtorPhone",
              u.full_name AS "agentName", (SELECT t.name FROM tenants t WHERE t.id = app_tenant_id()) AS "tenantName",
              COALESCE((SELECT c.code FROM process_invoices pi JOIN invoices i ON i.id = pi.invoice_id JOIN currencies c ON c.id = i.currency_id
                         WHERE pi.process_id = np.process_id LIMIT 1), 'AOA') AS currency
         FROM negotiations n
         JOIN LATERAL (SELECT process_id FROM negotiation_processes WHERE negotiation_id = n.id ORDER BY id LIMIT 1) np ON true
         JOIN processes p ON p.id = np.process_id
         JOIN debtors d ON d.id = p.debtor_id
         LEFT JOIN users u ON u.id = n.created_by_id
        WHERE n.id = $1`,
      [negotiationId],
    );
    if (!h) return null;
    const installments: ClientTerms['installments'] = await this.manager.query(
      `SELECT installment_number AS number, to_char(due_date, 'YYYY-MM-DD') AS "dueDate", amount::text AS amount
         FROM negotiation_installments WHERE negotiation_id = $1 AND status <> 'CANCELLED' ORDER BY installment_number`,
      [negotiationId],
    );
    // facturas que o acordo abrange: as dos seus processos e as pendências de inclusão reservadas para esta proposta
    const invoices: ClientTerms['invoices'] = await this.manager.query(
      `SELECT i.reference_number AS reference, i.amount::text AS amount, to_char(i.due_date, 'YYYY-MM-DD') AS "dueDate", false AS included
         FROM negotiation_processes np JOIN process_invoices pi ON pi.process_id = np.process_id JOIN invoices i ON i.id = pi.invoice_id
        WHERE np.negotiation_id = $1
       UNION ALL
       SELECT i.reference_number, i.amount::text, to_char(i.due_date, 'YYYY-MM-DD'), true
         FROM invoice_inclusion_requests r JOIN invoices i ON i.id = r.invoice_id
        WHERE r.included_in_negotiation_id = $1 AND r.status IN ('ACCEPTED','INCLUDED')
        ORDER BY 3, 1`,
      [negotiationId],
    );
    return { ...h, negotiationId: h.id, installments, invoices };
  }

  async setExpiry(negotiationId: number, expiresAt: Date): Promise<void> {
    // sem mexer na versão: o link fica preso à versão das condições, não ao prazo
    await this.manager.query(`UPDATE negotiations SET client_validation_expires_at = $2, updated_at = now() WHERE id = $1`, [negotiationId, expiresAt]);
  }

  async supersedeActive(negotiationId: number, status: 'SUPERSEDED' | 'EXPIRED' = 'SUPERSEDED'): Promise<void> {
    await this.manager.query(`UPDATE negotiation_client_links SET status = $2 WHERE negotiation_id = $1 AND status = 'ACTIVE'`, [negotiationId, status]);
  }

  async createLink(l: {
    negotiationId: number; negotiationVersion: number; codeHash: string; termsHash: string; sentTo: string | null; delivery: ClientDelivery;
    expiresAt: Date; createdById: number | null; pinHash: string;
  }): Promise<number> {
    const [r] = await this.manager.query(
      `INSERT INTO negotiation_client_links (negotiation_id, negotiation_version, code_hash, terms_hash, sent_to, delivery, expires_at, created_by_id, pin_hash)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
      [l.negotiationId, l.negotiationVersion, l.codeHash, l.termsHash, l.sentTo, l.delivery, l.expiresAt, l.createdById, l.pinHash],
    );
    return r.id;
  }

  async setOutboxKey(linkId: number, key: string): Promise<void> {
    await this.manager.query(`UPDATE negotiation_client_links SET outbox_dedup_key = $2 WHERE id = $1`, [linkId, key]);
  }

  async linksCreatedSince(negotiationId: number, since: Date): Promise<number> {
    const [r] = await this.manager.query(`SELECT count(*)::int AS n FROM negotiation_client_links WHERE negotiation_id = $1 AND created_at >= $2`, [negotiationId, since]);
    return r.n;
  }

  linksOf(negotiationId: number): Promise<ClientLinkView[]> {
    return this.manager.query(
      `SELECT ${LINK_COLS}, l.created_at AS "createdAt", u.full_name AS "createdByName", l.used_at AS "usedAt", l.decision,
              o.status AS "outboxStatus", o.last_error AS "outboxError", o.attempts AS "outboxAttempts"
         FROM negotiation_client_links l
         LEFT JOIN users u ON u.id = l.created_by_id
         LEFT JOIN outbox_messages o ON o.dedup_key = l.outbox_dedup_key
        WHERE l.negotiation_id = $1
        ORDER BY l.created_at DESC, l.id DESC`,
      [negotiationId],
    );
  }

  async tenantOfCode(codeHash: string): Promise<number | null> {
    // fora de qualquer transacção de empresa: a função (SECURITY DEFINER) só devolve o id da empresa activa
    const [r] = await this.dataSource.query(`SELECT client_link_tenant($1) AS t`, [codeHash]);
    return r?.t ?? null;
  }

  async lockByCode(codeHash: string): Promise<ClientLink | null> {
    const [r] = await this.manager.query(`SELECT ${LINK_COLS} FROM negotiation_client_links l WHERE l.code_hash = $1 FOR UPDATE`, [codeHash]);
    return r ?? null;
  }

  async failAttempt(linkId: number, lockAt: number): Promise<{ attempts: number; locked: boolean }> {
    const res = await this.manager.query(
      `UPDATE negotiation_client_links SET failed_attempts = failed_attempts + 1,
              status = CASE WHEN failed_attempts + 1 >= $2 THEN 'LOCKED' ELSE status END
        WHERE id = $1 RETURNING failed_attempts AS attempts, status = 'LOCKED' AS locked`,
      [linkId, lockAt],
    );
    // UPDATE … RETURNING: o TypeORM devolve [linhas, contagem]
    const rows: Array<{ attempts: number; locked: boolean }> = Array.isArray(res[0]) ? res[0] : res;
    return rows[0];
  }

  async markUsed(linkId: number, e: { decision: ClientDecision; ip: string | null; userAgent: string | null; secondFactor: SecondFactorKind }): Promise<void> {
    await this.manager.query(
      `UPDATE negotiation_client_links SET status = 'USED', used_at = now(), decision = $2, decision_ip = $3, decision_user_agent = $4, second_factor = $5
        WHERE id = $1`,
      [linkId, e.decision, e.ip, e.userAgent?.slice(0, 500) ?? null, e.secondFactor],
    );
  }

  async markActive(negotiationId: number, via: 'LINK' | 'PAYMENT' | 'MANUAL'): Promise<void> {
    await this.manager.query(
      `UPDATE negotiations SET status = 'ACTIVE', started_at = now(), client_confirmed_at = now(), client_confirmation_via = $2,
              version = version + 1, updated_at = now()
        WHERE id = $1 AND status = 'PENDING_CLIENT'`,
      [negotiationId, via],
    );
  }

  async markRejectedByClient(negotiationId: number, reason: 'DECLINED' | 'NOT_RECOGNIZED', notes: string | null): Promise<void> {
    await this.manager.query(
      `UPDATE negotiations SET status = 'REJECTED_BY_CLIENT', client_rejected_at = now(), client_rejection_reason = $2, client_rejection_notes = $3,
              version = version + 1, updated_at = now()
        WHERE id = $1 AND status = 'PENDING_CLIENT'`,
      [negotiationId, reason, notes],
    );
  }

  async markExpired(negotiationId: number): Promise<void> {
    await this.manager.query(
      `UPDATE negotiations SET status = 'EXPIRED', expired_at = now(), version = version + 1, updated_at = now() WHERE id = $1 AND status = 'PENDING_CLIENT'`,
      [negotiationId],
    );
  }

  claimExpired(now: Date, limit: number): Promise<Array<{ id: number; createdById: number | null; previousNegotiationId: number | null }>> {
    return this.manager.query(
      `SELECT id, created_by_id AS "createdById", previous_negotiation_id AS "previousNegotiationId" FROM negotiations
        WHERE status = 'PENDING_CLIENT' AND client_validation_expires_at < $1
        ORDER BY client_validation_expires_at, id LIMIT $2 FOR UPDATE SKIP LOCKED`,
      [now, limit],
    );
  }

  async paymentsSince(negotiationId: number, since: Date): Promise<number> {
    const [r] = await this.manager.query(
      `SELECT count(*)::int AS n FROM payments WHERE negotiation_id = $1 AND created_at > $2 AND status IN ('PENDING','CONFIRMED')`,
      [negotiationId, since],
    );
    return r.n;
  }

  async reserveInclusion(requestIds: number[], negotiationId: number): Promise<void> {
    if (!requestIds.length) return;
    await this.manager.query(
      `UPDATE invoice_inclusion_requests SET included_in_negotiation_id = $2, updated_at = now() WHERE id = ANY($1) AND status = 'ACCEPTED'`,
      [requestIds, negotiationId],
    );
  }

  async reservedInclusion(negotiationId: number): Promise<number[]> {
    const rows: Array<{ id: number }> = await this.manager.query(
      `SELECT id FROM invoice_inclusion_requests WHERE included_in_negotiation_id = $1 AND status = 'ACCEPTED' ORDER BY id`,
      [negotiationId],
    );
    return rows.map((r) => r.id);
  }

  async releaseInclusion(negotiationId: number): Promise<void> {
    await this.manager.query(
      `UPDATE invoice_inclusion_requests SET included_in_negotiation_id = NULL, updated_at = now()
        WHERE included_in_negotiation_id = $1 AND status = 'ACCEPTED'`,
      [negotiationId],
    );
  }
}

