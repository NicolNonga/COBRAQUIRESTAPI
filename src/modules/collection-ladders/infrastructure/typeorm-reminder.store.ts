import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { BaseTypeOrmRepository } from '@/infrastructure/database/base.repository';
import { DUE_OPEN_SQL, PROCESS_HAS_OPEN_INVOICES } from '@/infrastructure/database/typeorm-reminder-gate';
import { DUE_LABEL, NEGOTIATION_DUES } from '@/infrastructure/database/negotiation-dues.sql';
import { scopeValue, userInScopeSql } from '@/infrastructure/database/visibility.sql';
import { VisibilityScope } from '@/shared/domain/criteria';
import { ValidationError } from '@/shared/domain/errors';
import { buildPage, offsetOf, Page, PageRequest } from '@/shared/domain/pagination';
import {
  DueReminder, PendingReminder, ReminderConfig, ReminderConfigInput, ReminderException, ReminderHistoryFilter, ReminderHistoryRow, ReminderStatus, ReminderStore,
} from '../domain/reminder';

const RECIPIENT_COLS = `r.anchor, r.to_debtor AS "toDebtor", r.to_agent AS "toAgent", r.to_manager AS "toManager"`;
const RULE_COLS = `r.id AS "ruleId", r.context, r.offset_days AS "offsetDays", ${RECIPIENT_COLS}, r.channel, r.title, r.subject, r.message_template AS "messageTemplate"`;
/** gestor do cliente: o da carteira do devedor (ou o próprio dono da carteira, se for gestor); senão o do agente do processo */
const MANAGER_OF = (agent: string) =>
  `COALESCE(wa.manager_id, CASE WHEN wr.is_manager THEN uw.user_id END, (SELECT w2.manager_id FROM wallet_agents w2 WHERE w2.agent_id = ${agent} LIMIT 1))`;
const WALLET_JOINS = (debtor: string) => `
         LEFT JOIN user_wallets uw ON uw.debtor_id = ${debtor}
         LEFT JOIN users wu ON wu.id = uw.user_id
         LEFT JOIN roles wr ON wr.id = wu.role_id
         LEFT JOIN wallet_agents wa ON wa.agent_id = uw.user_id`;
const DEBTOR_COLS = `deb.id AS "debtorId", deb.name AS "debtorName", deb.email AS "debtorEmail", deb.phone_number AS "debtorPhone"`;
/** moeda da negociação = a das facturas do processo (as parcelas não a guardam) */
const PROCESS_CURRENCY = (processId: string) =>
  `COALESCE((SELECT c.code FROM process_invoices cpi JOIN invoices ci ON ci.id = cpi.invoice_id JOIN currencies c ON c.id = ci.currency_id WHERE cpi.process_id = ${processId} ORDER BY ci.id LIMIT 1), 'AOA')`;
/** janela do dia da regra: [hoje - recuperação, hoje]; lembretes "antes"/"no dia" nunca saem depois do vencimento */
/** dias em cobrança (dia de Luanda), como no plano de tarefas dos agentes */
const COLLECTION_DAY = `(CAST($1 AS date) - (p.start_date AT TIME ZONE 'Africa/Luanda')::date)`;
const WINDOW = (due: string) => `${due} + r.offset_days BETWEEN CAST($1 AS date) - $2::int AND CAST($1 AS date) AND (r.offset_days > 0 OR ${due} >= CAST($1 AS date))`;

@Injectable()
export class TypeOrmReminderStore extends BaseTypeOrmRepository implements ReminderStore {
  constructor(@InjectDataSource() ds: DataSource) {
    super(ds);
  }

  async config(): Promise<ReminderConfig> {
    const [p]: Array<{ n: boolean; g: boolean }> = await this.manager.query(
      'SELECT normal_reminders_enabled AS n, negotiation_reminders_enabled AS g FROM collection_policies WHERE id = app_tenant_id()',
    );
    const rules = await this.manager.query(
      `SELECT r.id, r.context, r.offset_days AS "offsetDays", ${RECIPIENT_COLS}, r.channel, r.title, r.subject, r.message_template AS "messageTemplate", r.is_active AS "isActive"
         FROM collection_reminder_rules r WHERE r.removed_at IS NULL ORDER BY r.context, r.anchor DESC, r.offset_days, r.id`,
    );
    return { normalEnabled: !!p?.n, negotiationEnabled: !!p?.g, rules };
  }

  async saveConfig(input: ReminderConfigInput): Promise<{ created: number; updated: number; removed: number }> {
    await this.manager.query('UPDATE collection_policies SET normal_reminders_enabled = $1, negotiation_reminders_enabled = $2, updated_at = now() WHERE id = app_tenant_id()', [
      input.normalEnabled, input.negotiationEnabled,
    ]);
    const live: Array<{ id: number }> = await this.manager.query('SELECT id FROM collection_reminder_rules WHERE removed_at IS NULL FOR UPDATE');
    const liveIds = new Set(live.map((r) => r.id));
    const keep = new Set<number>();
    let created = 0;
    let updated = 0;
    for (const r of input.rules) {
      const values = [r.context, r.anchor, r.offsetDays, r.toDebtor, r.toAgent, r.toManager, r.channel, r.title, r.subject ?? null, r.messageTemplate, r.isActive];
      if (r.id != null) {
        if (!liveIds.has(r.id)) throw new ValidationError(`O lembrete "${r.title}" já não existe. Recarregue a página.`);
        keep.add(r.id);
        await this.manager.query(
          `UPDATE collection_reminder_rules SET context = $2, anchor = $3, offset_days = $4, to_debtor = $5, to_agent = $6, to_manager = $7, channel = $8,
                  title = $9, subject = $10, message_template = $11, is_active = $12, updated_at = now() WHERE id = $1`,
          [r.id, ...values],
        );
        updated++;
      } else {
        await this.manager.query(
          `INSERT INTO collection_reminder_rules (policy_id, context, anchor, offset_days, to_debtor, to_agent, to_manager, channel, title, subject, message_template, is_active)
           VALUES (app_tenant_id(), $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
          values,
        );
        created++;
      }
    }
    const gone = [...liveIds].filter((id) => !keep.has(id));
    if (gone.length) await this.manager.query('UPDATE collection_reminder_rules SET removed_at = now(), is_active = false WHERE id = ANY($1::int[])', [gone]);
    return { created, updated, removed: gone.length };
  }

  claimNormal(today: string, catchUpDays: number): Promise<DueReminder[]> {
    return this.manager.query(
      `WITH due AS (
         SELECT r.id AS rule_id, i.id AS target_id, i.debtor_id, pi.process_id, pa.user_id AS agent_id, r.to_debtor
           FROM collection_reminder_rules r
           JOIN collection_policies cp ON cp.id = r.policy_id AND cp.normal_reminders_enabled
           JOIN invoices i ON ${WINDOW('i.due_date')}
           JOIN invoice_states st ON st.id = i.invoice_state_id AND st.code NOT IN ('PAID','CANCELLED','IN_DISPUTE')
           JOIN debtors d0 ON d0.id = i.debtor_id AND d0.is_active
           LEFT JOIN process_invoices pi ON pi.invoice_id = i.id
           LEFT JOIN process_assignments pa ON pa.process_id = pi.process_id
          WHERE r.context = 'NORMAL' AND r.anchor = 'DUE_DATE' AND r.is_active AND r.removed_at IS NULL
            -- factura abrangida por negociação activa não recebe a cobrança normal
            AND NOT EXISTS (SELECT 1 FROM negotiation_processes np WHERE np.process_id = pi.process_id AND np.is_active)
       ), ins AS (
         INSERT INTO collection_reminder_executions (rule_id, target_type, target_id, debtor_id, process_id, agent_id, executed_on, status)
         SELECT rule_id, 'INVOICE', target_id, debtor_id, process_id, agent_id, CAST($1 AS date), CASE WHEN to_debtor THEN 'QUEUED' ELSE 'INTERNAL' END
           FROM due
         ON CONFLICT (tenant_id, rule_id, target_type, target_id) DO NOTHING
         RETURNING id, rule_id, target_id, process_id, agent_id, status
       )
       SELECT ins.id::int AS "executionId", ins.status AS "executionStatus", ${RULE_COLS}, i.reference_number AS "targetLabel", NULL::int AS "installmentNumber",
              i.reference_number AS "invoiceReference", i.amount::text AS amount, c.code AS currency,
              to_char(i.due_date, 'YYYY-MM-DD') AS "dueDate", (i.due_date - CAST($1 AS date))::int AS "daysToDue", ${DEBTOR_COLS},
              ins.process_id AS "processId", ins.agent_id AS "agentId",
              COALESCE(wa.manager_id, CASE WHEN wr.is_manager THEN uw.user_id END, wa2.manager_id) AS "managerId"
         FROM ins
         JOIN collection_reminder_rules r ON r.id = ins.rule_id
         JOIN invoices i ON i.id = ins.target_id
         JOIN currencies c ON c.id = i.currency_id
         JOIN debtors deb ON deb.id = i.debtor_id
         LEFT JOIN user_wallets uw ON uw.debtor_id = i.debtor_id
         LEFT JOIN users wu ON wu.id = uw.user_id
         LEFT JOIN roles wr ON wr.id = wu.role_id
         LEFT JOIN wallet_agents wa ON wa.agent_id = uw.user_id
         LEFT JOIN wallet_agents wa2 ON wa2.agent_id = ins.agent_id
        ORDER BY r.id, deb.id, i.due_date, i.id`,
      [today, catchUpDays],
    );
  }

  claimNegotiation(today: string, catchUpDays: number): Promise<DueReminder[]> {
    return this.manager.query(
      `WITH due AS (
         SELECT r.id AS rule_id, nd.target_type, nd.target_id, pr.debtor_id, pr.process_id, pr.agent_id, r.to_debtor,
                EXISTS (SELECT 1 FROM debtor_reminder_exceptions x WHERE x.debtor_id = pr.debtor_id) AS needs_approval
           FROM collection_reminder_rules r
           JOIN collection_policies cp ON cp.id = r.policy_id AND cp.negotiation_reminders_enabled
           -- parcelas e, nos acordos de pagamento único, a data limite (parcela "virtual", alvo NEGOTIATION)
           JOIN ${NEGOTIATION_DUES} nd ON nd.is_open AND ${WINDOW('nd.due_date')}
           JOIN negotiations n ON n.id = nd.negotiation_id AND n.status = 'ACTIVE'
           JOIN LATERAL (
             SELECT p.id AS process_id, p.debtor_id, pa.user_id AS agent_id
               FROM negotiation_processes np
               JOIN processes p ON p.id = np.process_id
               LEFT JOIN process_assignments pa ON pa.process_id = p.id
              WHERE np.negotiation_id = n.id AND np.is_active
              ORDER BY p.id LIMIT 1
           ) pr ON true
          WHERE r.context = 'NEGOTIATION' AND r.anchor = 'DUE_DATE' AND r.is_active AND r.removed_at IS NULL
            -- pagamento registado à espera de confirmação que cobre a parcela: não se lembra o cliente (se for recusado,
            -- o lembrete ainda sai dentro da janela de recuperação)
            AND NOT EXISTS (SELECT 1 FROM payments pp WHERE pp.negotiation_id = n.id AND pp.status = 'PENDING'
                              AND (nd.target_type = 'NEGOTIATION' OR pp.installment_id IS NULL OR pp.installment_id = nd.target_id))
       ), ins AS (
         INSERT INTO collection_reminder_executions (rule_id, target_type, target_id, debtor_id, process_id, agent_id, executed_on, status)
         -- parcelas: saem sozinhas para o cliente, salvo os clientes da lista de excepções (o agente aprova antes)
         SELECT rule_id, target_type, target_id, debtor_id, process_id, agent_id, CAST($1 AS date),
                CASE WHEN NOT to_debtor THEN 'INTERNAL' WHEN needs_approval THEN 'AWAITING_APPROVAL' ELSE 'QUEUED' END
           FROM due
         ON CONFLICT (tenant_id, rule_id, target_type, target_id) DO NOTHING
         RETURNING id, rule_id, target_type, target_id, debtor_id, process_id, agent_id, status
       )
       ${installmentSelect('ins')}
        ORDER BY r.id, deb.id, nd.due_date, nd.target_id`,
      [today, catchUpDays],
    );
  }

  /**
   * Processos em cobrança SEM acordo em vigor, a contar da entrada em cobrança (dia de Luanda), com pelo menos uma
   * factura por pagar: aviso de cobrança ao cliente (QUEUED, cobre facturas registadas já vencidas) e/ou alerta interno.
   */
  claimCollectionStart(today: string, catchUpDays: number): Promise<DueReminder[]> {
    return this.manager.query(
      `WITH due AS (
         SELECT r.id AS rule_id, p.id AS target_id, p.debtor_id, pa.user_id AS agent_id, r.to_debtor
           FROM collection_reminder_rules r
           JOIN collection_policies cp ON cp.id = r.policy_id AND cp.normal_reminders_enabled
           JOIN processes p ON p.closed_at IS NULL AND p.start_date IS NOT NULL
                           AND ${COLLECTION_DAY} BETWEEN r.offset_days AND r.offset_days + $2::int
           JOIN debtors d0 ON d0.id = p.debtor_id AND d0.is_active
           LEFT JOIN process_assignments pa ON pa.process_id = p.id
          WHERE r.context = 'NORMAL' AND r.anchor = 'COLLECTION_START' AND r.is_active AND r.removed_at IS NULL
            AND NOT EXISTS (SELECT 1 FROM negotiation_processes np WHERE np.process_id = p.id AND np.is_active)
            AND ${PROCESS_HAS_OPEN_INVOICES('p.id')}
       ), ins AS (
         INSERT INTO collection_reminder_executions (rule_id, target_type, target_id, debtor_id, process_id, agent_id, executed_on, status)
         SELECT rule_id, 'PROCESS', target_id, debtor_id, target_id, agent_id, CAST($1 AS date), CASE WHEN to_debtor THEN 'QUEUED' ELSE 'INTERNAL' END FROM due
         ON CONFLICT (tenant_id, rule_id, target_type, target_id) DO NOTHING
         RETURNING id, rule_id, target_id, agent_id, status
       )
       SELECT ins.id::int AS "executionId", ins.status AS "executionStatus", ${RULE_COLS}, 'PRC-' || lpad(p.id::text, 5, '0') AS "targetLabel",
              NULL::int AS "installmentNumber", agg.refs AS "invoiceReference", agg.total AS amount, agg.currency,
              COALESCE(to_char(agg.first_due, 'YYYY-MM-DD'), CAST($1 AS text)) AS "dueDate", COALESCE(agg.first_due - CAST($1 AS date), 0)::int AS "daysToDue",
              ${COLLECTION_DAY}::int AS "daysInCollection", agg.invoices, ${DEBTOR_COLS},
              p.id AS "processId", ins.agent_id AS "agentId", ${MANAGER_OF('ins.agent_id')} AS "managerId"
         FROM ins
         JOIN collection_reminder_rules r ON r.id = ins.rule_id
         JOIN processes p ON p.id = ins.target_id
         JOIN debtors deb ON deb.id = p.debtor_id
         ${WALLET_JOINS('p.debtor_id')}
         CROSS JOIN LATERAL (
           -- só as facturas ainda por pagar (pagas, anuladas e em disputa não se cobram)
           SELECT COALESCE(sum(i.amount), 0)::numeric(18,2)::text AS total, min(i.due_date) AS first_due,
                  string_agg(i.reference_number, ', ' ORDER BY i.due_date) AS refs, COALESCE(min(c.code), 'AOA') AS currency,
                  json_agg(json_build_object('reference', i.reference_number, 'amount', i.amount::numeric(18,2)::text, 'currency', c.code,
                                             'dueDate', to_char(i.due_date, 'YYYY-MM-DD')) ORDER BY i.due_date, i.id) AS invoices
             FROM process_invoices pi JOIN invoices i ON i.id = pi.invoice_id JOIN currencies c ON c.id = i.currency_id
             JOIN invoice_states st ON st.id = i.invoice_state_id AND st.code NOT IN ('PAID','CANCELLED','IN_DISPUTE')
            WHERE pi.process_id = p.id
         ) agg
        ORDER BY r.id, deb.id, p.id`,
      [today, catchUpDays],
    );
  }

  async lastDebtorMessages(debtorIds: number[], excludeExecutionIds: number[]): Promise<Map<number, string>> {
    if (!debtorIds.length) return new Map();
    const rows: Array<{ debtorId: number; last: string }> = await this.manager.query(
      `SELECT debtor_id AS "debtorId", to_char(max(executed_on), 'YYYY-MM-DD') AS last
         FROM collection_reminder_executions
        WHERE debtor_id = ANY($1::int[]) AND status IN ('QUEUED','SENT') AND NOT (id = ANY($2::bigint[]))
        GROUP BY debtor_id`,
      [debtorIds, excludeExecutionIds],
    );
    return new Map(rows.map((r) => [r.debtorId, r.last]));
  }

  async minDaysBetweenMessages(): Promise<number> {
    const [p]: Array<{ n: number }> = await this.manager.query('SELECT min_days_between_debtor_messages AS n FROM collection_policies WHERE id = app_tenant_id()');
    return Number(p?.n ?? 0);
  }

  async exceptions(req: PageRequest & { search?: string }): Promise<Page<ReminderException>> {
    const where = `($1::text IS NULL OR d.name ILIKE '%' || $1 || '%' OR d.nif ILIKE '%' || $1 || '%')`;
    const search = req.search?.trim() || null;
    const [{ n }]: Array<{ n: number }> = await this.manager.query(
      `SELECT count(*)::int AS n FROM debtor_reminder_exceptions e JOIN debtors d ON d.id = e.debtor_id WHERE ${where}`, [search],
    );
    const rows: ReminderException[] = await this.manager.query(
      `SELECT e.debtor_id AS "debtorId", d.name AS "debtorName", d.nif AS "debtorNif", e.note, e.created_at AS "createdAt", u.full_name AS "createdByName"
         FROM debtor_reminder_exceptions e
         JOIN debtors d ON d.id = e.debtor_id
         LEFT JOIN users u ON u.id = e.created_by_id
        WHERE ${where}
        ORDER BY d.name, e.debtor_id
        LIMIT $2 OFFSET $3`,
      [search, req.perPage, offsetOf(req)],
    );
    return buildPage(rows, n, req);
  }

  async addException(debtorId: number, userId: number, note: string | null): Promise<boolean> {
    const rows = await this.manager.query(
      `INSERT INTO debtor_reminder_exceptions (debtor_id, created_by_id, note) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING debtor_id`,
      [debtorId, userId, note],
    );
    return rows.length > 0;
  }

  async removeException(debtorId: number): Promise<boolean> {
    const [rows] = await this.manager.query(`DELETE FROM debtor_reminder_exceptions WHERE debtor_id = $1 RETURNING debtor_id`, [debtorId]);
    return Array.isArray(rows) ? rows.length > 0 : !!rows;
  }

  async isException(debtorId: number): Promise<ReminderException | null> {
    const [r] = await this.manager.query(
      `SELECT e.debtor_id AS "debtorId", d.name AS "debtorName", d.nif AS "debtorNif", e.note, e.created_at AS "createdAt", u.full_name AS "createdByName"
         FROM debtor_reminder_exceptions e JOIN debtors d ON d.id = e.debtor_id LEFT JOIN users u ON u.id = e.created_by_id
        WHERE e.debtor_id = $1`,
      [debtorId],
    );
    return r ?? null;
  }

  async setStatus(executionIds: number[], status: ReminderStatus, by?: { userId: number; note?: string | null }): Promise<void> {
    if (!executionIds.length) return;
    await this.manager.query(
      `UPDATE collection_reminder_executions
          SET status = $2, decided_by_id = COALESCE($3, decided_by_id), decided_at = CASE WHEN $3::int IS NULL THEN decided_at ELSE now() END,
              note = COALESCE($4, note), updated_at = now()
        WHERE id = ANY($1::bigint[])`,
      [executionIds, status, by?.userId ?? null, by?.note ?? null],
    );
  }

  async policyManagers(permission: string): Promise<number[]> {
    const rows: Array<{ id: number }> = await this.manager.query(
      `SELECT DISTINCT u.id FROM users u JOIN roles ro ON ro.id = u.role_id AND ro.is_active
        WHERE u.is_active AND (ro.slug = 'super-admin'
           OR EXISTS (SELECT 1 FROM role_permissions rp JOIN permissions p ON p.id = rp.permission_id AND p.is_active AND p.slug = $1 WHERE rp.role_id = u.role_id)
           OR EXISTS (SELECT 1 FROM user_permissions up JOIN permissions p ON p.id = up.permission_id AND p.is_active AND p.slug = $1 WHERE up.user_id = u.id))`,
      [permission],
    );
    return rows.map((r) => r.id);
  }

  async pending(scope: VisibilityScope, req: PageRequest): Promise<Page<PendingReminder>> {
    const where = `e.status = 'AWAITING_APPROVAL' AND ${userInScopeSql('e.agent_id', scope, '$1')}`;
    const [{ n }]: Array<{ n: number }> = await this.manager.query(`SELECT count(*)::int AS n FROM collection_reminder_executions e WHERE ${where} AND ($1::int IS NULL OR true)`, [scopeValue(scope)]);
    const rows: PendingReminder[] = await this.manager.query(
      `SELECT e.id::int AS "executionId", r.id AS "ruleId", r.title AS "ruleTitle", r.offset_days AS "offsetDays", r.channel,
              deb.id AS "debtorId", deb.name AS "debtorName", e.process_id AS "processId", e.agent_id AS "agentId", ag.full_name AS "agentName",
              ${DUE_LABEL('nd')} AS "targetLabel", nd.amount::text AS amount, ${PROCESS_CURRENCY('e.process_id')} AS currency,
              to_char(nd.due_date, 'YYYY-MM-DD') AS "dueDate", (nd.due_date - (now() AT TIME ZONE 'Africa/Luanda')::date)::int AS "daysToDue", e.created_at AS "createdAt"
         FROM collection_reminder_executions e
         JOIN collection_reminder_rules r ON r.id = e.rule_id
         JOIN ${NEGOTIATION_DUES} nd ON nd.target_type = e.target_type AND nd.target_id = e.target_id
         JOIN debtors deb ON deb.id = e.debtor_id
         LEFT JOIN users ag ON ag.id = e.agent_id
        WHERE ${where} AND ($1::int IS NULL OR true)
        ORDER BY nd.due_date, deb.name, e.id
        LIMIT $2 OFFSET $3`,
      [scopeValue(scope), req.perPage, offsetOf(req)],
    );
    return buildPage(rows, n, req);
  }

  lockPending(executionIds: number[], scope: VisibilityScope, today: string): Promise<Array<DueReminder & { open: boolean }>> {
    return this.manager.query(
      `${installmentSelect('collection_reminder_executions').replace('SELECT e.id::int', `SELECT ${DUE_OPEN_SQL('e')} AS open, e.id::int`)}
        WHERE e.id = ANY($3::bigint[]) AND e.status = 'AWAITING_APPROVAL' AND e.target_type IN ('INSTALLMENT','NEGOTIATION')
          AND ${userInScopeSql('e.agent_id', scope, '$2')} AND ($2::int IS NULL OR true)
        ORDER BY r.id, deb.id, nd.due_date, nd.target_id
          FOR UPDATE OF e`,
      [today, scopeValue(scope), executionIds],
    );
  }

  async history(scope: VisibilityScope, f: ReminderHistoryFilter): Promise<Page<ReminderHistoryRow>> {
    const where = `${userInScopeSql('e.agent_id', scope, '$1')} AND ($1::int IS NULL OR true)
      AND ($2::text IS NULL OR r.context = $2) AND ($3::text IS NULL OR e.status = $3) AND ($4::int IS NULL OR e.debtor_id = $4)`;
    const params = [scopeValue(scope), f.context ?? null, f.status ?? null, f.debtorId ?? null];
    const from = `FROM collection_reminder_executions e JOIN collection_reminder_rules r ON r.id = e.rule_id`;
    const [{ n }]: Array<{ n: number }> = await this.manager.query(`SELECT count(*)::int AS n ${from} WHERE ${where}`, params);
    const rows: ReminderHistoryRow[] = await this.manager.query(
      `SELECT e.id::int AS "executionId", r.id AS "ruleId", r.title AS "ruleTitle", r.context, r.anchor, r.offset_days AS "offsetDays", r.channel, e.status,
              deb.id AS "debtorId", deb.name AS "debtorName", e.process_id AS "processId", e.agent_id AS "agentId", ag.full_name AS "agentName",
              CASE e.target_type WHEN 'INVOICE' THEN i.reference_number WHEN 'PROCESS' THEN 'PRC-' || lpad(e.target_id::text, 5, '0')
                                 ELSE ${DUE_LABEL('nd')} END AS "targetLabel",
              COALESCE(i.amount, nd.amount, 0)::text AS amount,
              CASE WHEN e.target_type = 'INVOICE' THEN c.code ELSE ${PROCESS_CURRENCY('e.process_id')} END AS currency,
              to_char(COALESCE(i.due_date, nd.due_date, e.executed_on), 'YYYY-MM-DD') AS "dueDate", to_char(e.executed_on, 'YYYY-MM-DD') AS "executedOn",
              db.full_name AS "decidedByName", e.decided_at AS "decidedAt", e.note, e.created_at AS "createdAt"
         ${from}
         JOIN debtors deb ON deb.id = e.debtor_id
         LEFT JOIN invoices i ON e.target_type = 'INVOICE' AND i.id = e.target_id
         LEFT JOIN currencies c ON c.id = i.currency_id
         LEFT JOIN ${NEGOTIATION_DUES} nd ON e.target_type IN ('INSTALLMENT','NEGOTIATION') AND nd.target_type = e.target_type AND nd.target_id = e.target_id
         LEFT JOIN users ag ON ag.id = e.agent_id
         LEFT JOIN users db ON db.id = e.decided_by_id
        WHERE ${where}
        ORDER BY e.created_at DESC, e.id DESC
        LIMIT $5 OFFSET $6`,
      [...params, f.perPage, offsetOf(f)],
    );
    return buildPage(rows, n, f);
  }
}

/**
 * Linha de parcela (ou de pagamento único) com tudo o que a mensagem precisa ($1 = hoje). Termina sem WHERE.
 * `source` = tabela das execuções, ou o CTE do INSERT (as linhas acabadas de inserir não são visíveis na tabela dentro do mesmo comando).
 */
const installmentSelect = (source: string) => `
  SELECT e.id::int AS "executionId", e.status AS "executionStatus", ${RULE_COLS}, ${DUE_LABEL('nd')} AS "targetLabel", nd.installment_number AS "installmentNumber",
         (e.target_type = 'NEGOTIATION') AS "singlePayment",
         NULL::text AS "invoiceReference", nd.amount::text AS amount, ${PROCESS_CURRENCY('e.process_id')} AS currency,
         to_char(nd.due_date, 'YYYY-MM-DD') AS "dueDate", (nd.due_date - CAST($1 AS date))::int AS "daysToDue", ${DEBTOR_COLS},
         e.process_id AS "processId", e.agent_id AS "agentId", wa.manager_id AS "managerId"
    FROM ${source} e
    JOIN collection_reminder_rules r ON r.id = e.rule_id
    JOIN ${NEGOTIATION_DUES} nd ON nd.target_type = e.target_type AND nd.target_id = e.target_id
    JOIN debtors deb ON deb.id = e.debtor_id
    LEFT JOIN wallet_agents wa ON wa.agent_id = e.agent_id`;
