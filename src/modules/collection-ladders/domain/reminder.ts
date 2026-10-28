import { channelAllowed } from '@/modules/collection-policies/domain/policy';
import { VisibilityScope } from '@/shared/domain/criteria';
import { BusinessRuleError, ValidationError } from '@/shared/domain/errors';
import { Page, PageRequest } from '@/shared/domain/pagination';
import { DebtorChannel, sendsEmail, sendsSms } from './ladder';

/**
 * Régua de cobrança da empresa (docs do projecto: regua-cobranca-v2.md). Uma régua, duas partes, o mesmo motor:
 *  - NORMAL       → clientes SEM acordo em vigor: facturas por liquidar (a contar do vencimento) e processos em cobrança
 *                   (a contar da entrada em cobrança: aviso de cobrança ao cliente e/ou alertas internos);
 *  - NEGOTIATION  → clientes COM acordo em vigor: parcelas (a contar do vencimento de cada parcela). Saem sozinhas para o
 *                   cliente, salvo os clientes da lista de excepções (o agente aprova antes).
 * Cada linha escolhe os destinatários (cliente, agente, gestor). Regras puras, sem I/O.
 */
export const REMINDER_CONTEXTS = ['NORMAL', 'NEGOTIATION'] as const;
export type ReminderContext = (typeof REMINDER_CONTEXTS)[number];
/** a partir de quando se contam os dias: vencimento (factura ou parcela) ou entrada do processo em cobrança */
export const REMINDER_ANCHORS = ['DUE_DATE', 'COLLECTION_START'] as const;
export type ReminderAnchor = (typeof REMINDER_ANCHORS)[number];
export const REMINDER_STATUSES = [
  'QUEUED', 'SENT', 'AWAITING_APPROVAL', 'DISMISSED', 'INTERNAL', 'SUPPRESSED_OPPOSITION', 'NO_CONTACT', 'CANCELLED_SETTLED', 'SKIPPED_INTERVAL',
] as const;
export type ReminderStatus = (typeof REMINDER_STATUSES)[number];

export const REMINDER_VARIABLES = [
  'cliente_nome', 'processo_referencia', 'factura_referencia', 'parcela_numero', 'valor', 'data_vencimento',
  'dias_para_vencimento', 'dias_em_atraso', 'dias_em_cobranca', 'quantidade', 'lista',
] as const;
export type ReminderVariable = (typeof REMINDER_VARIABLES)[number];
export const REMINDER_LIMITS = { maxRules: 100, minOffset: -365, maxOffset: 3650 } as const;

export interface ReminderRecipients {
  toDebtor: boolean;
  toAgent: boolean;
  toManager: boolean;
}

export interface ReminderRuleInput extends ReminderRecipients {
  /** presente = alterar a regra existente (mantém o histórico e a trava contra duplicados) */
  id?: number;
  context: ReminderContext;
  anchor: ReminderAnchor;
  offsetDays: number;
  channel: DebtorChannel;
  title: string;
  subject?: string | null;
  messageTemplate: string;
  isActive: boolean;
}
export interface ReminderRule extends ReminderRuleInput {
  id: number;
  subject: string | null;
}
export interface ReminderConfig {
  normalEnabled: boolean;
  negotiationEnabled: boolean;
  rules: ReminderRule[];
}
export interface ReminderConfigInput {
  normalEnabled: boolean;
  negotiationEnabled: boolean;
  rules: ReminderRuleInput[];
}

const VAR = /\{\{\s*([a-zA-Z_]+)\s*\}\}/g;
const plural = (n: number) => `${n} dia${n === 1 ? '' : 's'}`;
export const whenLabel = (offset: number, anchor: ReminderAnchor = 'DUE_DATE'): string => {
  if (anchor === 'COLLECTION_START') return offset === 0 ? 'no dia em que entra em cobrança' : `${plural(offset)} em cobrança`;
  return offset === 0 ? 'no dia do vencimento' : `${plural(Math.abs(offset))} ${offset < 0 ? 'antes' : 'depois'} do vencimento`;
};
export const recipientsLabel = (r: ReminderRecipients): string =>
  [r.toDebtor && 'cliente', r.toAgent && 'agente', r.toManager && 'gestor'].filter(Boolean).join(', ');

/** Valida e normaliza a configuração; os canais para o cliente têm de ser os que as regras gerais autorizam. */
export const validateReminderConfig = (input: ReminderConfigInput, allowedChannels: readonly string[]): ReminderConfigInput => {
  if (input.rules.length > REMINDER_LIMITS.maxRules) throw new BusinessRuleError(`No máximo ${REMINDER_LIMITS.maxRules} lembretes`);
  const rules = input.rules.map((r) => {
    const anchor: ReminderAnchor = r.anchor ?? 'DUE_DATE';
    const where = `Lembrete "${r.title?.trim() || whenLabel(r.offsetDays, anchor)}"`;
    if (!(REMINDER_CONTEXTS as readonly string[]).includes(r.context)) throw new ValidationError(`${where}: parte da régua inválida`);
    if (!(REMINDER_ANCHORS as readonly string[]).includes(anchor)) throw new ValidationError(`${where}: "contar a partir de" inválido`);
    if (!Number.isInteger(r.offsetDays) || r.offsetDays < REMINDER_LIMITS.minOffset || r.offsetDays > REMINDER_LIMITS.maxOffset) {
      throw new ValidationError(`${where}: dias entre ${-REMINDER_LIMITS.minOffset} antes e ${REMINDER_LIMITS.maxOffset} depois`);
    }
    const toDebtor = !!r.toDebtor;
    const toAgent = !!r.toAgent;
    const toManager = !!r.toManager;
    if (!toDebtor && !toAgent && !toManager) throw new BusinessRuleError(`${where}: escolha pelo menos um destinatário (cliente, agente ou gestor)`);
    if (anchor === 'COLLECTION_START') {
      if (r.context !== 'NORMAL') throw new BusinessRuleError(`${where}: "entrada em cobrança" só existe na cobrança normal; nos acordos conta-se a partir do vencimento das parcelas`);
      if (r.offsetDays < 0) throw new BusinessRuleError(`${where}: não há dias "antes" de entrar em cobrança`);
    }
    if (!r.title?.trim()) throw new ValidationError(`${whenLabel(r.offsetDays, anchor)}: dê um nome ao lembrete`);
    if (!r.messageTemplate?.trim()) throw new ValidationError(`${where}: escreva a mensagem`);
    const channel: DebtorChannel = toDebtor ? r.channel : 'NONE';
    if (toDebtor) {
      if (channel === 'NONE') throw new BusinessRuleError(`${where}: escolha o canal para o cliente`);
      if (!channelAllowed(allowedChannels, channel)) throw new BusinessRuleError(`${where}: o canal ${channel} não é permitido nas regras gerais`);
    }
    const unknown = [...`${r.messageTemplate} ${r.subject ?? ''}`.matchAll(VAR)].map((m) => m[1]).filter((v) => !(REMINDER_VARIABLES as readonly string[]).includes(v));
    if (unknown.length) throw new ValidationError(`${where}: variáveis desconhecidas (${[...new Set(unknown)].join(', ')}). Disponíveis: ${REMINDER_VARIABLES.join(', ')}`);
    return {
      ...r, anchor, toDebtor, toAgent, toManager, channel, title: r.title.trim(),
      subject: sendsEmail(channel) ? r.subject?.trim() || null : null, messageTemplate: r.messageTemplate.trim(),
    };
  });
  return { normalEnabled: !!input.normalEnabled, negotiationEnabled: !!input.negotiationEnabled, rules };
};

/**
 * Intervalo mínimo entre mensagens ao mesmo cliente (regras gerais): pode enviar hoje?
 * `lastSent` = data (YYYY-MM-DD) da última mensagem já enviada/enfileirada; 0 dias = sem limite.
 */
export const intervalAllows = (minDays: number, lastSent: string | null | undefined, today: string): boolean => {
  if (!minDays || !lastSent) return true;
  const gap = Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${lastSent}T00:00:00Z`)) / 86_400_000);
  return gap >= minDays;
};

/** Uma factura ou parcela que chegou ao dia de uma regra (já registada como execução). */
export interface DueReminder extends ReminderRecipients {
  executionId: number;
  /** estado com que a execução foi registada (QUEUED, AWAITING_APPROVAL ou INTERNAL) */
  executionStatus?: ReminderStatus;
  ruleId: number;
  context: ReminderContext;
  anchor: ReminderAnchor;
  offsetDays: number;
  channel: DebtorChannel;
  title: string;
  subject: string | null;
  messageTemplate: string;
  targetLabel: string; // "FT 2026/12", "Parcela 2", "Pagamento único" ou "PRC-00012"
  installmentNumber: number | null;
  /** acordo de pagamento único: a "parcela" é a data limite do acordo (não há linha de parcela) */
  singlePayment?: boolean;
  invoiceReference: string | null;
  amount: string;
  currency: string;
  dueDate: string; // YYYY-MM-DD
  daysToDue: number; // negativo = em atraso
  /** dias desde a entrada em cobrança (linhas "entrada em cobrança"); null nas outras */
  daysInCollection?: number | null;
  /** linhas "entrada em cobrança": as facturas ainda por pagar do processo (a mensagem ao cliente lista-as) */
  invoices?: Array<{ reference: string; amount: string; currency: string; dueDate: string }> | null;
  debtorId: number;
  debtorName: string;
  debtorEmail: string | null;
  debtorPhone: string | null;
  processId: number | null;
  agentId: number | null;
  managerId: number | null;
}

export interface ReminderGroup {
  rule: Pick<DueReminder, 'ruleId' | 'context' | 'anchor' | 'offsetDays' | 'toDebtor' | 'toAgent' | 'toManager' | 'channel' | 'title' | 'subject' | 'messageTemplate'>;
  debtor: Pick<DueReminder, 'debtorId' | 'debtorName' | 'debtorEmail' | 'debtorPhone'>;
  items: DueReminder[];
  agentIds: number[];
  managerIds: number[];
}

/** Uma mensagem por devedor e por regra, com a lista das facturas/parcelas (evita 30 emails para 30 facturas). */
export const groupReminders = (rows: DueReminder[]): ReminderGroup[] => {
  const map = new Map<string, ReminderGroup>();
  for (const r of rows) {
    const key = `${r.ruleId}:${r.debtorId}`;
    const g = map.get(key) ?? { rule: r, debtor: r, items: [], agentIds: [], managerIds: [] };
    g.items.push(r);
    if (r.agentId && !g.agentIds.includes(r.agentId)) g.agentIds.push(r.agentId);
    if (r.managerId && !g.managerIds.includes(r.managerId)) g.managerIds.push(r.managerId);
    map.set(key, g);
  }
  return [...map.values()];
};

const MONEY = new Intl.NumberFormat('pt-PT', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const money = (v: number, currency: string) => `${MONEY.format(v)} ${currency === 'AOA' ? 'Kz' : currency}`;
export const ptDate = (iso: string) => iso.slice(0, 10).split('-').reverse().join('/');
const uniq = <T>(xs: T[]) => [...new Set(xs)];

export const reminderVars = (g: ReminderGroup): Record<ReminderVariable, string> => {
  const totals = new Map<string, number>();
  for (const i of g.items) totals.set(i.currency, (totals.get(i.currency) ?? 0) + Number(i.amount));
  const first = [...g.items].sort((a, b) => a.dueDate.localeCompare(b.dueDate))[0];
  const lines = g.items.flatMap((i) =>
    i.invoices?.length
      ? i.invoices.map((f) => ({ label: f.reference, amount: f.amount, currency: f.currency, dueDate: f.dueDate }))
      : [{ label: i.targetLabel, amount: i.amount, currency: i.currency, dueDate: i.dueDate }],
  );
  return {
    cliente_nome: g.debtor.debtorName,
    processo_referencia: uniq(g.items.map((i) => i.processId).filter((x): x is number => !!x)).map((id) => `PRC-${String(id).padStart(5, '0')}`).join(', '),
    factura_referencia: uniq(g.items.flatMap((i) => (i.invoices?.length ? i.invoices.map((f) => f.reference) : [i.invoiceReference])).filter((x): x is string => !!x)).join(', '),
    // "a parcela {{parcela_numero}} do seu acordo" → "a parcela única do seu acordo" no pagamento único
    parcela_numero: uniq(g.items.map((i) => (i.singlePayment ? 'única' : String(i.installmentNumber ?? ''))).filter((x) => x !== '')).join(', '),
    valor: [...totals].map(([c, v]) => money(v, c)).join(' + '),
    data_vencimento: ptDate(first.dueDate),
    dias_para_vencimento: String(Math.max(0, first.daysToDue)),
    dias_em_atraso: String(Math.max(0, -first.daysToDue)),
    dias_em_cobranca: first.daysInCollection == null ? '' : String(first.daysInCollection),
    // "entrada em cobrança": conta e lista as facturas do processo (o cliente não conhece o número do processo)
    quantidade: String(lines.length),
    lista: lines.map((l) => `• ${l.label} — ${money(Number(l.amount), l.currency)} — vencimento ${ptDate(l.dueDate)}`).join('\n'),
  };
};

export const renderReminder = (template: string, vars: Record<ReminderVariable, string>): string =>
  template.replace(VAR, (_m, name: string) => vars[name as ReminderVariable] ?? '');

export const channelsOf = (c: DebtorChannel): Array<'EMAIL' | 'SMS'> => [...(sendsEmail(c) ? (['EMAIL'] as const) : []), ...(sendsSms(c) ? (['SMS'] as const) : [])];

export interface PendingReminder {
  executionId: number;
  ruleId: number;
  ruleTitle: string;
  offsetDays: number;
  channel: DebtorChannel;
  debtorId: number;
  debtorName: string;
  processId: number | null;
  agentId: number | null;
  agentName: string | null;
  targetLabel: string;
  amount: string;
  currency: string;
  dueDate: string;
  daysToDue: number;
  createdAt: Date;
}
export interface ReminderHistoryRow extends Omit<PendingReminder, 'daysToDue'> {
  context: ReminderContext;
  anchor: ReminderAnchor;
  status: ReminderStatus;
  executedOn: string;
  decidedByName: string | null;
  decidedAt: Date | null;
  note: string | null;
}
export interface ReminderHistoryFilter extends PageRequest {
  context?: ReminderContext;
  status?: ReminderStatus;
  debtorId?: number;
}

export interface ReminderException {
  debtorId: number;
  debtorName: string;
  debtorNif: string | null;
  note: string | null;
  createdAt: Date;
  createdByName: string | null;
}

export abstract class ReminderStore {
  abstract config(): Promise<ReminderConfig>;
  abstract saveConfig(input: ReminderConfigInput): Promise<{ created: number; updated: number; removed: number }>;
  /** regista (sem duplicar) e devolve o que chegou hoje ao dia de uma regra */
  abstract claimNormal(today: string, catchUpDays: number): Promise<DueReminder[]>;
  abstract claimNegotiation(today: string, catchUpDays: number): Promise<DueReminder[]>;
  /** processos em cobrança sem acordo que chegaram hoje ao dia de uma linha "entrada em cobrança" */
  abstract claimCollectionStart(today: string, catchUpDays: number): Promise<DueReminder[]>;
  /** data da última mensagem já enviada/enfileirada a cada cliente (sem contar as execuções indicadas) */
  abstract lastDebtorMessages(debtorIds: number[], excludeExecutionIds: number[]): Promise<Map<number, string>>;
  /** intervalo mínimo entre mensagens ao mesmo cliente (regras gerais) */
  abstract minDaysBetweenMessages(): Promise<number>;
  /** clientes em que o agente aprova os lembretes de parcelas antes de saírem */
  abstract exceptions(req: PageRequest & { search?: string }): Promise<Page<ReminderException>>;
  abstract addException(debtorId: number, userId: number, note: string | null): Promise<boolean>;
  abstract removeException(debtorId: number): Promise<boolean>;
  abstract isException(debtorId: number): Promise<ReminderException | null>;
  abstract setStatus(executionIds: number[], status: ReminderStatus, by?: { userId: number; note?: string | null }): Promise<void>;
  /** utilizadores que gerem a régua master (recebem o alerta quando não há gestor de carteira) */
  abstract policyManagers(permission: string): Promise<number[]>;
  abstract pending(scope: VisibilityScope, req: PageRequest): Promise<Page<PendingReminder>>;
  /** bloqueia e devolve as pendentes pedidas que o utilizador pode ver; `open=false` = parcela já liquidada/negociação terminada */
  abstract lockPending(executionIds: number[], scope: VisibilityScope, today: string): Promise<Array<DueReminder & { open: boolean }>>;
  abstract history(scope: VisibilityScope, f: ReminderHistoryFilter): Promise<Page<ReminderHistoryRow>>;
}
