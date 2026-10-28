import { BusinessRuleError, ValidationError } from '@/shared/domain/errors';
import { effectiveStatus, TenantStatus } from '@/shared/domain/tenant';

/**
 * Ciclo de vida de uma empresa (docs/MULTI-TENANT.md §6). Regras puras, sem I/O.
 *
 *   PENDING ──teste──► TRIAL ──fim──► EXPIRED ──pagamento──► ACTIVE ──fim──► EXPIRED
 *      │                 └──pagamento──────────────────────────┘
 *      └─ suspender (TRIAL, ACTIVE, EXPIRED, PENDING) ──► SUSPENDED ──reactivar──► estado anterior (recalculado)
 *      └─ desactivar (qualquer, menos eliminação) ─────► DEACTIVATED ──reactivar──► estado anterior (recalculado)
 *
 * Suspender é temporário (falta de pagamento, abuso); desactivar é o fim da relação com o cliente. Nenhum dos dois apaga
 * dados. O fim do teste ou da assinatura é automático (EXPIRED) e nunca se confunde com uma suspensão manual.
 * A eliminação definitiva fica para depois (decisão 5): DELETION_PENDING e DELETED não têm acções.
 */
export interface LifecycleTenant {
  status: TenantStatus;
  trialStartAt: Date | null;
  trialEndAt: Date | null;
  paidUntil: Date | null;
}

export type LifecycleAction = 'TRIAL' | 'SUBSCRIPTION' | 'SUSPEND' | 'REACTIVATE' | 'DEACTIVATE';

const ALLOWED_FROM: Record<LifecycleAction, readonly TenantStatus[]> = {
  TRIAL: ['PENDING', 'TRIAL', 'EXPIRED'],
  SUBSCRIPTION: ['PENDING', 'TRIAL', 'ACTIVE', 'EXPIRED'],
  SUSPEND: ['PENDING', 'TRIAL', 'ACTIVE', 'EXPIRED'],
  REACTIVATE: ['SUSPENDED', 'DEACTIVATED'],
  DEACTIVATE: ['PENDING', 'TRIAL', 'ACTIVE', 'EXPIRED', 'SUSPENDED'],
};

const STATUS_LABEL: Record<TenantStatus, string> = {
  PENDING: 'por activar',
  TRIAL: 'em teste',
  ACTIVE: 'activa',
  SUSPENDED: 'suspensa',
  EXPIRED: 'expirada',
  DEACTIVATED: 'desactivada',
  DELETION_PENDING: 'em eliminação',
  DELETED: 'eliminada',
};
export const statusLabel = (s: TenantStatus) => STATUS_LABEL[s];

const DAY = 86_400_000;
const time = (d: Date | string | null | undefined) => (d ? new Date(d).getTime() : null);

/** Acções possíveis agora (o estado conta já com o teste ou a assinatura que terminou). */
export const availableActions = (t: LifecycleTenant, now = new Date()): LifecycleAction[] => {
  const s = effectiveStatus(t, now);
  return (Object.keys(ALLOWED_FROM) as LifecycleAction[]).filter((a) => ALLOWED_FROM[a].includes(s));
};

export const assertAllowed = (action: LifecycleAction, t: LifecycleTenant, now = new Date()): TenantStatus => {
  const s = effectiveStatus(t, now);
  if (!ALLOWED_FROM[action].includes(s)) {
    const what = { TRIAL: 'dar período de teste', SUBSCRIPTION: 'registar a assinatura', SUSPEND: 'suspender', REACTIVATE: 'reactivar', DEACTIVATE: 'desactivar' }[action];
    throw new BusinessRuleError(`Não é possível ${what} uma empresa ${statusLabel(s)}.`, { status: s, action });
  }
  return s;
};

export const requireReason = (reason: string | null | undefined, what: string): string => {
  const r = (reason ?? '').trim();
  if (r.length < 5) throw new ValidationError(`Indique o motivo para ${what} (pelo menos 5 caracteres).`);
  return r;
};

/** Fim de um período de teste a partir de hoje (ou de outra data) com N dias. */
export const trialEndFrom = (days: number, from = new Date()): Date => {
  if (!Number.isInteger(days) || days < 1 || days > 365) throw new ValidationError('A duração do teste deve ser entre 1 e 365 dias.');
  return new Date(from.getTime() + days * DAY);
};

/** Iniciar ou prolongar o teste: novo fim no futuro; mantém o início original quando já havia teste. */
export const planTrial = (t: LifecycleTenant, trialEndAt: Date, now = new Date()) => {
  assertAllowed('TRIAL', t, now);
  if (trialEndAt.getTime() <= now.getTime()) throw new ValidationError('O fim do período de teste tem de ser uma data futura.');
  return { status: 'TRIAL' as const, trialStartAt: t.trialStartAt ?? now, trialEndAt, extended: t.status === 'TRIAL' || t.trialEndAt !== null };
};

/**
 * Registar pagamento (activar ou renovar). Uma renovação de uma assinatura ainda em curso começa no fim da actual,
 * para o cliente não perder dias; caso contrário começa agora. A nova data tem de ir além da actual.
 */
export const planSubscription = (t: LifecycleTenant, paidUntil: Date, now = new Date()) => {
  const s = assertAllowed('SUBSCRIPTION', t, now);
  const current = time(t.paidUntil);
  const running = s === 'ACTIVE' && current !== null && current > now.getTime();
  if (paidUntil.getTime() <= now.getTime()) throw new ValidationError('A data "pago até" tem de ser futura.');
  if (running && paidUntil.getTime() <= current!) throw new ValidationError('A renovação tem de terminar depois da assinatura actual.');
  return { status: 'ACTIVE' as const, startsAt: running ? new Date(current!) : now, paidUntil, renewal: running };
};

/**
 * Reactivar devolve o estado anterior à suspensão/desactivação, recalculado pelas datas: um teste ou assinatura que
 * terminou entretanto fica EXPIRED (a empresa vê a razão e a plataforma regista o pagamento ou um novo teste).
 */
export const resolveReactivation = (previous: TenantStatus | null, t: LifecycleTenant, now = new Date()): TenantStatus => {
  assertAllowed('REACTIVATE', t, now);
  const base: TenantStatus = previous && ['PENDING', 'TRIAL', 'ACTIVE', 'EXPIRED'].includes(previous) ? previous : t.paidUntil ? 'ACTIVE' : t.trialEndAt ? 'TRIAL' : 'PENDING';
  return effectiveStatus({ ...t, status: base }, now);
};

export interface NoticeDue {
  kind: 'TRIAL' | 'SUBSCRIPTION';
  periodEnd: Date;
  /** aviso a enviar (7, 3 ou 1 dias antes, por omissão) */
  daysBefore: number;
  /** dias que faltam, arredondados para cima */
  daysLeft: number;
}

/**
 * Aviso de fim que cabe agora. Só o limiar mais próximo: se uma empresa nasce com 2 dias de teste recebe o aviso dos
 * 3 dias e não os dos 7. A unicidade (empresa, tipo, fim, limiar) garante que nunca se repete.
 */
export const noticeDue = (t: LifecycleTenant, thresholds: number[], now = new Date()): NoticeDue | null => {
  const kind = t.status === 'TRIAL' ? 'TRIAL' : t.status === 'ACTIVE' ? 'SUBSCRIPTION' : null;
  const end = kind === 'TRIAL' ? time(t.trialEndAt) : kind === 'SUBSCRIPTION' ? time(t.paidUntil) : null;
  if (!kind || end === null || end <= now.getTime()) return null;
  const daysLeft = Math.ceil((end - now.getTime()) / DAY);
  const daysBefore = [...thresholds].filter((d) => d > 0).sort((a, b) => a - b).find((d) => daysLeft <= d);
  return daysBefore === undefined ? null : { kind, periodEnd: new Date(end), daysBefore, daysLeft };
};

export const parseNoticeDays = (raw: string | undefined): number[] =>
  [...new Set(String(raw ?? '7,3,1').split(',').map((d) => Number(d.trim())).filter((d) => Number.isInteger(d) && d > 0 && d <= 90))];
