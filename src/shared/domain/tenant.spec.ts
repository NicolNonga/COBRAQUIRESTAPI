import { effectiveStatus, tenantBlockMessage, TenantState } from './tenant';

const t = (o: Partial<TenantState> = {}): TenantState => ({ id: 1, name: 'Empresa A', status: 'ACTIVE', statusReason: null, trialEndAt: null, ...o });
const now = new Date('2026-11-12T10:00:00Z');

describe('Acesso pelo estado da empresa', () => {
  it('activa ou em teste: pode trabalhar', () => {
    expect(tenantBlockMessage(t(), now)).toBeNull();
    expect(tenantBlockMessage(t({ status: 'TRIAL', trialEndAt: new Date('2026-11-20T00:00:00Z') }), now)).toBeNull();
  });
  it('expirada: bloqueio total com a razão', () => {
    expect(tenantBlockMessage(t({ status: 'EXPIRED' }), now)).toMatch(/período de utilização da empresa Empresa A terminou/);
  });
  it('teste já terminado conta como expirado, mesmo antes do job', () => {
    expect(tenantBlockMessage(t({ status: 'TRIAL', trialEndAt: new Date('2026-11-12T09:59:00Z') }), now)).toMatch(/fim do período de teste/);
  });
  it('assinatura paga até uma data: depois dessa data fica bloqueada, mesmo antes do job', () => {
    expect(tenantBlockMessage(t({ paidUntil: new Date('2026-12-01T00:00:00Z') }), now)).toBeNull();
    expect(tenantBlockMessage(t({ paidUntil: new Date('2026-11-12T09:00:00Z') }), now)).toMatch(/fim da assinatura/);
    expect(effectiveStatus(t({ paidUntil: new Date('2026-11-12T09:00:00Z') }), now)).toBe('EXPIRED');
    expect(effectiveStatus(t({ paidUntil: null }), now)).toBe('ACTIVE');
  });
  it('suspensa e desactivada mostram o motivo', () => {
    expect(tenantBlockMessage(t({ status: 'SUSPENDED', statusReason: 'Falta de pagamento.' }), now)).toBe('O acesso da empresa Empresa A está suspenso: Falta de pagamento. Contacte a equipa Cobraqui.');
    expect(tenantBlockMessage(t({ status: 'DEACTIVATED' }), now)).toMatch(/foi desactivada\. Contacte/);
  });
  it('pendente, em eliminação ou eliminada: sem acesso', () => {
    for (const status of ['PENDING', 'DELETION_PENDING', 'DELETED'] as const) expect(tenantBlockMessage(t({ status }), now)).not.toBeNull();
  });
});
