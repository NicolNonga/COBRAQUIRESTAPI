import { inclusionEscalationNotices, inclusionInternalNotices, inclusionNoticeEmail } from './inclusion-notice';
import { assertInclusionDecision, InclusionEscalationRow, InclusionNoticeRow } from './inclusion-request';

const row = (o: Partial<InclusionNoticeRow> = {}): InclusionNoticeRow => ({
  requestId: 1, invoiceReference: 'FT-200', amount: '20000.00', currency: 'AOA', dueDate: '01/12/2026', processId: 7, negotiationId: 3,
  debtorId: 9, debtorName: 'Empresa X', debtorEmail: 'x@teste.ao', agentId: 11, negotiationOwnerId: 12, tenantName: 'Cobradora Lda', ...o,
});

describe('email informativo', () => {
  it('uma factura: referência, valor em Kz, vencimento; não pede resposta nem aceitação', () => {
    const { subject, text } = inclusionNoticeEmail([row()]);
    expect(subject).toBe('Informação: factura vencida fora do acordo de pagamento');
    expect(text).toContain('a factura FT-200, no valor de 20\u00a0000,00 Kz, vencida em 01/12/2026, não está incluída no acordo');
    expect(text).toContain('apenas informativa e não requer qualquer resposta ou aceitação');
    expect(text.trim().endsWith('Cobradora Lda')).toBe(true);
  });

  it('várias facturas: lista uma por linha', () => {
    const { subject, text } = inclusionNoticeEmail([row(), row({ requestId: 2, invoiceReference: 'FT-201', amount: '5000.5', currency: 'USD' })]);
    expect(subject).toContain('facturas vencidas');
    expect(text).toContain('  - FT-200: 20\u00a0000,00 Kz, vencida em 01/12/2026\n  - FT-201: 5000,50 USD');
    expect(text).toContain('incluir estas facturas');
  });
});

describe('avisos internos', () => {
  it('agente e responsável, um aviso por pessoa e por processo', () => {
    const n = inclusionInternalNotices([row(), row({ requestId: 2, invoiceReference: 'FT-201' })], new Map([[1, 'QUEUED'], [2, 'QUEUED']]));
    expect(n.map((x) => x.userId)).toEqual([11, 12]);
    expect(n[0]).toMatchObject({ negotiationId: 3, processId: 7, requestIds: [1, 2] });
    expect(n[0].message).toContain('2 facturas de Empresa X venceu');
  });

  it('agente que também é o responsável recebe um só aviso; sem agente vai só ao responsável', () => {
    expect(inclusionInternalNotices([row({ agentId: 12 })], new Map([[1, 'NO_EMAIL']])).map((x) => x.userId)).toEqual([12]);
    expect(inclusionInternalNotices([row({ agentId: null })], new Map([[1, 'NO_EMAIL']])).map((x) => x.userId)).toEqual([12]);
  });

  it('diz se o email foi enviado, bloqueado ou se não há email', () => {
    expect(inclusionInternalNotices([row()], new Map([[1, 'BLOCKED']]))[0].message).toContain('opôs-se a contacto por email');
    expect(inclusionInternalNotices([row()], new Map([[1, 'NO_EMAIL']]))[0].message).toContain('não tem email');
  });
});

describe('escalada', () => {
  const esc = (o: Partial<InclusionEscalationRow> = {}): InclusionEscalationRow => ({
    requestId: 1, invoiceReference: 'FT-200', debtorName: 'Empresa X', processId: 7, negotiationId: 3, agentId: 11, agentName: 'Carla',
    managerId: 20, negotiationOwnerId: 12, pendingSince: new Date(), ...o,
  });

  it('vai ao gestor do agente; agrupa por gestor', () => {
    const n = inclusionEscalationNotices([esc(), esc({ requestId: 2, invoiceReference: 'FT-201' })], 3);
    expect(n).toHaveLength(1);
    expect(n[0]).toMatchObject({ userId: 20, requestIds: [1, 2] });
    expect(n[0].message).toContain('2 facturas fora de acordos estão há 3 ou mais dias');
  });

  it('sem gestor vai ao responsável do acordo; se o responsável for o próprio agente, ninguém', () => {
    expect(inclusionEscalationNotices([esc({ managerId: null })], 3)[0].userId).toBe(12);
    expect(inclusionEscalationNotices([esc({ managerId: null, negotiationOwnerId: 11 })], 3)).toEqual([]);
  });
});

describe('decisões do agente', () => {
  it('pode mudar de ideias enquanto a pendência está aberta; não mexe em incluídas nem libertadas', () => {
    expect(() => assertInclusionDecision('NO_RESPONSE', 'ACCEPTED')).not.toThrow();
    expect(() => assertInclusionDecision('DECLINED', 'PENDING')).not.toThrow();
    expect(() => assertInclusionDecision('PENDING', 'PENDING')).toThrow(/já está nesse estado/);
    expect(() => assertInclusionDecision('INCLUDED', 'DECLINED')).toThrow(/já foi incluída/);
    expect(() => assertInclusionDecision('RELEASED', 'ACCEPTED')).toThrow(/acordo terminou/);
  });
});
