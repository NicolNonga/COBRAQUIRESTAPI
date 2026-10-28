import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { processVisibleSql, scopeValue, userInScopeSql } from '@/infrastructure/database/visibility.sql';
import { VisibilityScope } from '@/shared/domain/criteria';
import { tenantQuery } from '@/infrastructure/database/transaction-context';
import { DUE_LABEL, NEGOTIATION_DUES } from '@/infrastructure/database/negotiation-dues.sql';

export const WORKLIST_NO_CONTACT_DAYS = 7;
export const WORKLIST_DUE_SOON_DAYS = 7;

export interface WorklistCounts {
  /** clientes com tarefas da régua por cumprir (pendentes ou em atraso) */
  clientsToContact: number;
  tasksOverdue: number;
  tasksPending: number;
  /** lembretes de parcelas à espera de decisão do agente */
  remindersAwaiting: number;
  installmentsOverdue: number;
  installmentsOverdueAmount: string;
  installmentsDueSoon: number;
  /** facturas vencidas por liquidar, de devedores da carteira e ainda fora de processo */
  invoicesOverdue: number;
  invoicesOverdueAmount: string;
  invoicesDueSoon: number;
  invoicesDueSoonAmount: string;
  /** processos abertos, fora de negociação, sem contacto há WORKLIST_NO_CONTACT_DAYS dias */
  processesWithoutContact: number;
  /** processos abertos sem responsável (só para quem os distribui) */
  processesUnassigned: number;
}

export type WorklistKind = 'TASK_OVERDUE' | 'INSTALLMENT_OVERDUE' | 'REMINDER_AWAITING' | 'TASK_PENDING' | 'INVOICE_OVERDUE' | 'INSTALLMENT_DUE_SOON' | 'INVOICE_DUE_SOON' | 'NO_CONTACT';
export interface WorklistItem {
  kind: WorklistKind;
  debtorId: number;
  debtorName: string;
  /** null = o devedor ainda não tem processo (facturas por vencer) */
  processId: number | null;
  /** data de referência (prazo, vencimento ou último contacto), YYYY-MM-DD; null = nunca contactado */
  date: string | null;
  /** dias em relação a hoje: positivo = faltam, negativo = em atraso */
  days: number | null;
  label: string | null;
  amount: string | null;
}

export interface AgentWorklist {
  agentId: number;
  agentName: string | null;
  managerId: number | null;
  openProcesses: number;
  tasksOverdue: number;
  tasksPending: number;
  remindersAwaiting: number;
  installmentsOverdue: number;
  invoicesOverdue: number;
  processesWithoutContact: number;
}

/**
 * Facturas a acompanhar pelo utilizador: por liquidar, de um devedor da SUA carteira (o gestor: a dele e as dos seus agentes)
 * e ainda FORA de processo — as que já estão em processo são tratadas no processo (contactos, régua, parcelas).
 * Alias: i = invoices.
 */
const openInvoices = (scope: VisibilityScope, ph: string): string => `
  FROM invoices i
  JOIN invoice_states ist ON ist.id = i.invoice_state_id AND ist.code NOT IN ('PAID','CANCELLED','IN_DISPUTE')
 WHERE NOT EXISTS (SELECT 1 FROM process_invoices ipi WHERE ipi.invoice_id = i.id)
   AND ${scope.kind === 'ALL' ? 'TRUE' : `EXISTS (SELECT 1 FROM user_wallets iw WHERE iw.debtor_id = i.debtor_id AND ${userInScopeSql('iw.user_id', scope, ph)})`}`;

/** A lista "A precisar de si": o que o utilizador tem para fazer hoje, dentro do que pode ver. Só leitura. */
@Injectable()
export class SqlWorklistQueries {
  constructor(@InjectDataSource() private readonly ds: DataSource) {}

  async counts(scope: VisibilityScope, today: string): Promise<WorklistCounts> {
    const agent = (col: string) => userInScopeSql(col, scope, '$1');
    const proc = (col: string) => processVisibleSql(col, scope, '$1');
    const [r] = await tenantQuery(this.ds, 
      `WITH tasks AS (
         SELECT e.status, p.debtor_id
           FROM collection_ladder_executions e JOIN processes p ON p.id = e.process_id AND p.closed_at IS NULL
          WHERE e.status IN ('PENDING','OVERDUE') AND ${agent('e.agent_id')}
       ), inst AS (
         -- parcelas e pagamentos únicos (data limite) dos acordos em vigor
         SELECT nd.amount, nd.due_date
           FROM ${NEGOTIATION_DUES} nd JOIN negotiations n ON n.id = nd.negotiation_id AND n.status = 'ACTIVE'
          WHERE nd.is_open AND nd.due_date <= CAST($2 AS date) + ${WORKLIST_DUE_SOON_DAYS}
            AND EXISTS (SELECT 1 FROM negotiation_processes np WHERE np.negotiation_id = n.id AND np.is_active AND ${proc('np.process_id')})
       ), inv AS (
         SELECT i.amount, i.due_date ${openInvoices(scope, '$1')} AND i.due_date <= CAST($2 AS date) + ${WORKLIST_DUE_SOON_DAYS}
       )
       SELECT (SELECT count(DISTINCT debtor_id)::int FROM tasks) AS "clientsToContact",
              (SELECT count(*)::int FROM inv WHERE due_date < CAST($2 AS date)) AS "invoicesOverdue",
              (SELECT COALESCE(sum(amount), 0)::numeric(18,2)::text FROM inv WHERE due_date < CAST($2 AS date)) AS "invoicesOverdueAmount",
              (SELECT count(*)::int FROM inv WHERE due_date >= CAST($2 AS date)) AS "invoicesDueSoon",
              (SELECT COALESCE(sum(amount), 0)::numeric(18,2)::text FROM inv WHERE due_date >= CAST($2 AS date)) AS "invoicesDueSoonAmount",
              (SELECT count(*)::int FROM tasks WHERE status = 'OVERDUE') AS "tasksOverdue",
              (SELECT count(*)::int FROM tasks WHERE status = 'PENDING') AS "tasksPending",
              (SELECT count(*)::int FROM collection_reminder_executions x WHERE x.status = 'AWAITING_APPROVAL' AND ${agent('x.agent_id')}) AS "remindersAwaiting",
              (SELECT count(*)::int FROM inst WHERE due_date < CAST($2 AS date)) AS "installmentsOverdue",
              (SELECT COALESCE(sum(amount), 0)::numeric(18,2)::text FROM inst WHERE due_date < CAST($2 AS date)) AS "installmentsOverdueAmount",
              (SELECT count(*)::int FROM inst WHERE due_date >= CAST($2 AS date)) AS "installmentsDueSoon",
              (SELECT count(*)::int FROM processes p
                WHERE p.closed_at IS NULL AND p.start_date IS NOT NULL
                  AND (p.last_contact_at IS NULL OR p.last_contact_at < now() - interval '${WORKLIST_NO_CONTACT_DAYS} days')
                  AND EXISTS (SELECT 1 FROM process_assignments a WHERE a.process_id = p.id AND ${agent('a.user_id')})
                  AND NOT EXISTS (SELECT 1 FROM negotiation_processes np WHERE np.process_id = p.id AND np.is_active)) AS "processesWithoutContact",
              (SELECT count(*)::int FROM processes p
                WHERE p.closed_at IS NULL AND NOT EXISTS (SELECT 1 FROM process_assignments a WHERE a.process_id = p.id)) AS "processesUnassigned"
        WHERE ($1::int IS NULL OR true)`,
      [scopeValue(scope), today],
    );
    return scope.kind === 'SELF' ? { ...r, processesUnassigned: 0 } : r;
  }

  /** As próximas acções, da mais urgente para a menos: contacto em atraso → parcela vencida → lembrete por decidir → … */
  next(scope: VisibilityScope, today: string, limit: number): Promise<WorklistItem[]> {
    const agent = (col: string) => userInScopeSql(col, scope, '$1');
    const proc = (col: string) => processVisibleSql(col, scope, '$1');
    const installments = (kind: string, prio: number, cond: string) => `
      SELECT '${kind}' AS kind, ${prio} AS prio, d.name AS debtor_name, pr.process_id, ni.due_date AS ref_date,
             ${DUE_LABEL('ni')} AS label, ni.amount::text AS amount, d.id AS debtor_id
        FROM ${NEGOTIATION_DUES} ni
        JOIN negotiations n ON n.id = ni.negotiation_id AND n.status = 'ACTIVE'
        JOIN LATERAL (SELECT np.process_id, p.debtor_id FROM negotiation_processes np JOIN processes p ON p.id = np.process_id
                       WHERE np.negotiation_id = n.id AND np.is_active AND ${proc('np.process_id')} ORDER BY np.process_id LIMIT 1) pr ON true
        JOIN debtors d ON d.id = pr.debtor_id
       WHERE ni.is_open AND ${cond}`;
    const tasks = (kind: string, prio: number, status: string) => `
      SELECT '${kind}' AS kind, ${prio} AS prio, d.name AS debtor_name, e.process_id, e.due_on AS ref_date, s.title AS label, NULL::text AS amount, d.id AS debtor_id
        FROM collection_ladder_executions e
        JOIN processes p ON p.id = e.process_id AND p.closed_at IS NULL
        JOIN debtors d ON d.id = p.debtor_id
        JOIN collection_ladder_steps s ON s.id = e.step_id
       WHERE e.status = '${status}' AND ${agent('e.agent_id')}`;
    // facturas: uma linha por devedor (nº de facturas, total e a data mais antiga)
    const invoices = (kind: string, prio: number, cond: string) => `
      SELECT '${kind}' AS kind, ${prio} AS prio, d.name AS debtor_name, NULL::int AS process_id, min(i.due_date) AS ref_date,
             count(*) || CASE WHEN count(*) = 1 THEN ' factura' ELSE ' facturas' END AS label, sum(i.amount)::text AS amount, d.id AS debtor_id
        ${openInvoices(scope, '$1').replace('WHERE', 'JOIN debtors d ON d.id = i.debtor_id WHERE')} AND ${cond}
       GROUP BY d.id, d.name`;
    return tenantQuery(this.ds, 
      `SELECT kind, debtor_id AS "debtorId", debtor_name AS "debtorName", process_id AS "processId", to_char(ref_date, 'YYYY-MM-DD') AS date,
              (ref_date - CAST($2 AS date))::int AS days, label, amount
         FROM (
           ${tasks('TASK_OVERDUE', 1, 'OVERDUE')}
           UNION ALL ${installments('INSTALLMENT_OVERDUE', 2, 'ni.due_date < CAST($2 AS date)')}
           UNION ALL
           SELECT 'REMINDER_AWAITING', 3, d.name, x.process_id, ni.due_date, ${DUE_LABEL('ni')}, ni.amount::text, d.id
             FROM collection_reminder_executions x
             JOIN ${NEGOTIATION_DUES} ni ON ni.target_type = x.target_type AND ni.target_id = x.target_id
             JOIN debtors d ON d.id = x.debtor_id
            WHERE x.status = 'AWAITING_APPROVAL' AND x.target_type IN ('INSTALLMENT','NEGOTIATION') AND x.process_id IS NOT NULL AND ${agent('x.agent_id')}
           UNION ALL ${tasks('TASK_PENDING', 4, 'PENDING')}
           UNION ALL ${invoices('INVOICE_OVERDUE', 5, 'i.due_date < CAST($2 AS date)')}
           UNION ALL ${installments('INSTALLMENT_DUE_SOON', 6, `ni.due_date BETWEEN CAST($2 AS date) AND CAST($2 AS date) + ${WORKLIST_DUE_SOON_DAYS}`)}
           UNION ALL ${invoices('INVOICE_DUE_SOON', 7, `i.due_date BETWEEN CAST($2 AS date) AND CAST($2 AS date) + ${WORKLIST_DUE_SOON_DAYS}`)}
           UNION ALL
           SELECT 'NO_CONTACT', 8, d.name, p.id, (p.last_contact_at AT TIME ZONE 'Africa/Luanda')::date, NULL, NULL, d.id
             FROM processes p JOIN debtors d ON d.id = p.debtor_id
            WHERE p.closed_at IS NULL AND p.start_date IS NOT NULL
              AND (p.last_contact_at IS NULL OR p.last_contact_at < now() - interval '${WORKLIST_NO_CONTACT_DAYS} days')
              AND EXISTS (SELECT 1 FROM process_assignments a WHERE a.process_id = p.id AND ${agent('a.user_id')})
              AND NOT EXISTS (SELECT 1 FROM negotiation_processes np WHERE np.process_id = p.id AND np.is_active)
         ) w
        WHERE ($1::int IS NULL OR true)
        ORDER BY prio, ref_date NULLS FIRST, debtor_id
        LIMIT $3`,
      [scopeValue(scope), today, limit],
    );
  }

  /** O mesmo, agente a agente (para o gestor acompanhar a equipa e para o resumo diário). Só agentes com processos abertos. */
  byAgent(scope: VisibilityScope, today: string): Promise<AgentWorklist[]> {
    return tenantQuery(this.ds, 
      `WITH ag AS (
         SELECT u.id, u.full_name, wa.manager_id, count(*)::int AS open_processes,
                count(*) FILTER (WHERE p.start_date IS NOT NULL
                                   AND (p.last_contact_at IS NULL OR p.last_contact_at < now() - interval '${WORKLIST_NO_CONTACT_DAYS} days')
                                   AND NOT EXISTS (SELECT 1 FROM negotiation_processes np WHERE np.process_id = p.id AND np.is_active))::int AS no_contact
           FROM process_assignments a
           JOIN processes p ON p.id = a.process_id AND p.closed_at IS NULL
           JOIN users u ON u.id = a.user_id AND u.is_active
           LEFT JOIN wallet_agents wa ON wa.agent_id = u.id
          WHERE ${userInScopeSql('u.id', scope, '$1')} AND ($1::int IS NULL OR true)
          GROUP BY u.id, u.full_name, wa.manager_id
       )
       SELECT ag.id AS "agentId", ag.full_name AS "agentName", ag.manager_id AS "managerId", ag.open_processes AS "openProcesses",
              (SELECT count(*)::int FROM collection_ladder_executions e JOIN processes p ON p.id = e.process_id AND p.closed_at IS NULL
                WHERE e.agent_id = ag.id AND e.status = 'OVERDUE') AS "tasksOverdue",
              (SELECT count(*)::int FROM collection_ladder_executions e JOIN processes p ON p.id = e.process_id AND p.closed_at IS NULL
                WHERE e.agent_id = ag.id AND e.status = 'PENDING') AS "tasksPending",
              (SELECT count(*)::int FROM collection_reminder_executions x WHERE x.agent_id = ag.id AND x.status = 'AWAITING_APPROVAL') AS "remindersAwaiting",
              (SELECT count(*)::int FROM ${NEGOTIATION_DUES} ni JOIN negotiations n ON n.id = ni.negotiation_id AND n.status = 'ACTIVE'
                WHERE ni.is_open AND ni.due_date < CAST($2 AS date)
                  AND EXISTS (SELECT 1 FROM negotiation_processes np JOIN process_assignments a ON a.process_id = np.process_id
                               WHERE np.negotiation_id = n.id AND np.is_active AND a.user_id = ag.id)) AS "installmentsOverdue",
              (SELECT count(*)::int FROM invoices i
                 JOIN invoice_states ist ON ist.id = i.invoice_state_id AND ist.code NOT IN ('PAID','CANCELLED','IN_DISPUTE')
                WHERE i.due_date < CAST($2 AS date)
                  AND NOT EXISTS (SELECT 1 FROM process_invoices ipi WHERE ipi.invoice_id = i.id)
                  AND EXISTS (SELECT 1 FROM user_wallets iw WHERE iw.debtor_id = i.debtor_id AND iw.user_id = ag.id)) AS "invoicesOverdue",
              ag.no_contact AS "processesWithoutContact"
         FROM ag
        ORDER BY 5 DESC, 8 DESC, 10 DESC, 7 DESC, ag.full_name`,
      [scopeValue(scope), today],
    );
  }

  /** utilizadores que já receberam o resumo de hoje (para não repetir se o job correr outra vez) */
  async alreadyNotified(type: string, today: string): Promise<Set<number>> {
    const rows: Array<{ user_id: number }> = await tenantQuery(this.ds, 
      `SELECT DISTINCT user_id FROM notifications WHERE type = $1 AND (created_at AT TIME ZONE 'Africa/Luanda')::date = CAST($2 AS date)`,
      [type, today],
    );
    return new Set(rows.map((r) => r.user_id));
  }
}
