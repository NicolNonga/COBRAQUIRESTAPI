import { BusinessRuleError, ValidationError } from '@/shared/domain/errors';
import { availableActions, LifecycleTenant, noticeDue, parseNoticeDays, planSubscription, planTrial, requireReason, resolveReactivation, trialEndFrom } from './tenant-lifecycle';

const now = new Date('2026-11-12T10:00:00Z');
const days = (n: number) => new Date(now.getTime() + n * 86_400_000);
const t = (o: Partial<LifecycleTenant> = {}): LifecycleTenant => ({ status: 'ACTIVE', trialStartAt: null, trialEndAt: null, paidUntil: null, ...o });

describe('Ciclo de vida da empresa', () => {
  it('acções por estado (o fim do teste conta como expirada)', () => {
    expect(availableActions(t({ status: 'PENDING' }), now)).toEqual(['TRIAL', 'SUBSCRIPTION', 'SUSPEND', 'DEACTIVATE']);
    expect(availableActions(t({ status: 'TRIAL', trialEndAt: days(3) }), now)).toEqual(['TRIAL', 'SUBSCRIPTION', 'SUSPEND', 'DEACTIVATE']);
    expect(availableActions(t({ status: 'ACTIVE', paidUntil: days(30) }), now)).toEqual(['SUBSCRIPTION', 'SUSPEND', 'DEACTIVATE']);
    expect(availableActions(t({ status: 'SUSPENDED' }), now)).toEqual(['REACTIVATE', 'DEACTIVATE']);
    expect(availableActions(t({ status: 'DEACTIVATED' }), now)).toEqual(['REACTIVATE']);
    expect(availableActions(t({ status: 'DELETION_PENDING' }), now)).toEqual([]);
    // assinatura terminada: pode dar teste outra vez ou registar pagamento
    expect(availableActions(t({ status: 'ACTIVE', paidUntil: days(-1) }), now)).toContain('TRIAL');
  });

  it('período de teste configurável, nunca fixo', () => {
    expect(trialEndFrom(30, now)).toEqual(days(30));
    expect(trialEndFrom(14, now)).toEqual(days(14));
    expect(() => trialEndFrom(0, now)).toThrow(ValidationError);
  });

  it('prolongar o teste mantém o início e exige data futura', () => {
    const start = days(-20);
    const r = planTrial(t({ status: 'TRIAL', trialStartAt: start, trialEndAt: days(2) }), days(12), now);
    expect(r).toEqual({ status: 'TRIAL', trialStartAt: start, trialEndAt: days(12), extended: true });
    expect(() => planTrial(t({ status: 'PENDING' }), days(-1), now)).toThrow(ValidationError);
    expect(() => planTrial(t({ status: 'ACTIVE', paidUntil: days(10) }), days(10), now)).toThrow(BusinessRuleError);
  });

  it('renovar uma assinatura em curso começa no fim da actual', () => {
    const r = planSubscription(t({ status: 'ACTIVE', paidUntil: days(5) }), days(35), now);
    expect(r).toEqual({ status: 'ACTIVE', startsAt: days(5), paidUntil: days(35), renewal: true });
    expect(() => planSubscription(t({ status: 'ACTIVE', paidUntil: days(5) }), days(4), now)).toThrow(/depois da assinatura actual/);
  });

  it('converter um teste em assinatura começa agora', () => {
    const r = planSubscription(t({ status: 'TRIAL', trialEndAt: days(3) }), days(365), now);
    expect(r).toEqual({ status: 'ACTIVE', startsAt: now, paidUntil: days(365), renewal: false });
    expect(() => planSubscription(t({ status: 'SUSPENDED' }), days(30), now)).toThrow(BusinessRuleError);
  });

  it('reactivar devolve o estado anterior, recalculado pelas datas', () => {
    expect(resolveReactivation('ACTIVE', t({ status: 'SUSPENDED', paidUntil: days(10) }), now)).toBe('ACTIVE');
    expect(resolveReactivation('TRIAL', t({ status: 'SUSPENDED', trialEndAt: days(-1) }), now)).toBe('EXPIRED');
    expect(resolveReactivation('ACTIVE', t({ status: 'DEACTIVATED', paidUntil: days(-3) }), now)).toBe('EXPIRED');
    expect(resolveReactivation(null, t({ status: 'SUSPENDED' }), now)).toBe('PENDING');
    expect(() => resolveReactivation('ACTIVE', t({ status: 'ACTIVE' }), now)).toThrow(BusinessRuleError);
  });

  it('suspender e desactivar exigem motivo', () => {
    expect(() => requireReason('  ', 'suspender')).toThrow(ValidationError);
    expect(requireReason(' Falta de pagamento ', 'suspender')).toBe('Falta de pagamento');
  });

  it('avisos de fim: só o limiar mais próximo, nunca depois do fim', () => {
    const th = parseNoticeDays('7,3,1');
    expect(noticeDue(t({ status: 'TRIAL', trialEndAt: days(10) }), th, now)).toBeNull();
    expect(noticeDue(t({ status: 'TRIAL', trialEndAt: days(6.5) }), th, now)).toMatchObject({ kind: 'TRIAL', daysBefore: 7, daysLeft: 7 });
    expect(noticeDue(t({ status: 'TRIAL', trialEndAt: days(2) }), th, now)).toMatchObject({ daysBefore: 3, daysLeft: 2 });
    expect(noticeDue(t({ status: 'ACTIVE', paidUntil: days(0.3) }), th, now)).toMatchObject({ kind: 'SUBSCRIPTION', daysBefore: 1, daysLeft: 1 });
    expect(noticeDue(t({ status: 'ACTIVE', paidUntil: days(-1) }), th, now)).toBeNull();
    expect(noticeDue(t({ status: 'ACTIVE', paidUntil: null }), th, now)).toBeNull();
    expect(noticeDue(t({ status: 'SUSPENDED', trialEndAt: days(2) }), th, now)).toBeNull();
  });

  it('dias de aviso configuráveis', () => {
    expect(parseNoticeDays('15, 7,7,x,0')).toEqual([15, 7]);
  });
});
