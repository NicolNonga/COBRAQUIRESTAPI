/** Empresa (tenant) e o que o seu estado permite. Regras puras, sem I/O. */
export const TENANT_STATUSES = ['PENDING', 'TRIAL', 'ACTIVE', 'SUSPENDED', 'EXPIRED', 'DEACTIVATED', 'DELETION_PENDING', 'DELETED'] as const;
export type TenantStatus = (typeof TENANT_STATUSES)[number];

export interface TenantState {
  id: number;
  name: string;
  status: TenantStatus;
  statusReason: string | null;
  trialEndAt: Date | null;
  /** assinatura paga até (null = sem data de fim) */
  paidUntil?: Date | null;
}

/** Estados em que a empresa trabalha normalmente (acesso, jobs e mensagens). */
export const OPERATIONAL_STATUSES: readonly TenantStatus[] = ['TRIAL', 'ACTIVE'];

const reason = (r: string | null) => (r?.trim() ? `: ${r.trim().replace(/\.$/, '')}` : '');
const ms = (d: Date | string | null | undefined) => (d ? new Date(d).getTime() : null);

/** O teste ou a assinatura já passou do fim, mesmo que o job ainda não tenha mudado o estado para EXPIRED. */
export const periodOver = (t: Pick<TenantState, 'status' | 'trialEndAt' | 'paidUntil'>, now: Date = new Date()): 'TRIAL' | 'SUBSCRIPTION' | null => {
  const trialEnd = ms(t.trialEndAt);
  const paidEnd = ms(t.paidUntil);
  if (t.status === 'TRIAL' && trialEnd !== null && trialEnd <= now.getTime()) return 'TRIAL';
  if (t.status === 'ACTIVE' && paidEnd !== null && paidEnd <= now.getTime()) return 'SUBSCRIPTION';
  return null;
};

/** Estado efectivo: um teste ou uma assinatura que terminou conta como EXPIRED. */
export const effectiveStatus = (t: Pick<TenantState, 'status' | 'trialEndAt' | 'paidUntil'>, now: Date = new Date()): TenantStatus =>
  periodOver(t, now) ? 'EXPIRED' : t.status;

/**
 * null = pode trabalhar; texto = acesso bloqueado, com a razão para mostrar ao utilizador (decisão 3: bloqueio total,
 * com mensagem a explicar porquê). Um teste ou assinatura que já passou do fim conta como expirado mesmo antes do job.
 */
export const tenantBlockMessage = (t: TenantState, now: Date = new Date()): string | null => {
  const over = periodOver(t, now);
  if (OPERATIONAL_STATUSES.includes(t.status) && !over) return null;
  if (t.status === 'EXPIRED' || over) {
    const why =
      over === 'TRIAL' ? ' (fim do período de teste)' : over === 'SUBSCRIPTION' ? ' (fim da assinatura)' : t.statusReason?.trim() ? ` (${t.statusReason.trim().replace(/\.$/, '')})` : '';
    return `O período de utilização da empresa ${t.name} terminou${why}. Para continuar a usar o Cobraqui, contacte a equipa Cobraqui para renovar a assinatura.`;
  }
  if (t.status === 'SUSPENDED') return `O acesso da empresa ${t.name} está suspenso${reason(t.statusReason)}. Contacte a equipa Cobraqui.`;
  if (t.status === 'DEACTIVATED') return `A empresa ${t.name} foi desactivada${reason(t.statusReason)}. Contacte a equipa Cobraqui.`;
  if (t.status === 'PENDING') return `A conta da empresa ${t.name} ainda não foi activada. Contacte a equipa Cobraqui.`;
  return `A empresa ${t.name} está a ser encerrada e já não tem acesso. Contacte a equipa Cobraqui.`;
};
