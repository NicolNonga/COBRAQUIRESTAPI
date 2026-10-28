import { ConfigService } from '@nestjs/config';
import { BusinessRuleError, ValidationError } from '@/shared/domain/errors';
import { DueReminder, groupReminders, intervalAllows, reminderVars, renderReminder, ReminderRuleInput, validateReminderConfig, whenLabel } from '../domain/reminder';
import { dispatchToDebtor, PendingRemindersUseCase, RunRemindersUseCase } from './reminder.use-cases';

const rule = (o: Partial<ReminderRuleInput> = {}): ReminderRuleInput => ({
  context: 'NORMAL', anchor: 'DUE_DATE', offsetDays: -5, toDebtor: true, toAgent: false, toManager: false, channel: 'EMAIL', title: 'Lembrete',
  messageTemplate: 'Olá {{cliente_nome}}', isActive: true, ...o,
});
const due = (o: Partial<DueReminder> = {}): DueReminder => ({
  executionId: 1, executionStatus: 'QUEUED', ruleId: 10, context: 'NORMAL', anchor: 'DUE_DATE', offsetDays: -5, toDebtor: true, toAgent: false, toManager: false,
  channel: 'EMAIL', title: 'Lembrete', subject: null,
  messageTemplate: '{{cliente_nome}}: {{quantidade}} em {{valor}}, vence {{data_vencimento}} (faltam {{dias_para_vencimento}})\n{{lista}}',
  targetLabel: 'FT 1', installmentNumber: null, invoiceReference: 'FT 1', amount: '100000.00', currency: 'AOA', dueDate: '2026-11-15', daysToDue: 5,
  debtorId: 7, debtorName: 'João Manuel', debtorEmail: 'joao@exemplo.ao', debtorPhone: '+244923000000', processId: null, agentId: null, managerId: 50, ...o,
});

describe('Lembretes da régua master — regras', () => {
  it('descreve o momento', () => {
    expect(whenLabel(-5)).toBe('5 dias antes do vencimento');
    expect(whenLabel(0)).toBe('no dia do vencimento');
    expect(whenLabel(1)).toBe('1 dia depois do vencimento');
    expect(whenLabel(30, 'COLLECTION_START')).toBe('30 dias em cobrança');
  });
  it('destinatários: pelo menos um; "entrada em cobrança" só na cobrança normal, nunca "antes"; pode ir ao cliente (aviso de cobrança)', () => {
    const cfg = (r: ReminderRuleInput) => validateReminderConfig({ normalEnabled: true, negotiationEnabled: true, rules: [r] }, ['EMAIL']);
    expect(() => cfg(rule({ toDebtor: false }))).toThrow(/pelo menos um destinatário/);
    const internal = { anchor: 'COLLECTION_START' as const, toDebtor: false, toManager: true, offsetDays: 30 };
    expect(cfg(rule(internal)).rules[0]).toMatchObject({ anchor: 'COLLECTION_START', channel: 'NONE', toManager: true });
    expect(() => cfg(rule({ ...internal, context: 'NEGOTIATION' }))).toThrow(/só existe na cobrança normal/);
    expect(cfg(rule({ ...internal, offsetDays: 0, toDebtor: true, channel: 'EMAIL' })).rules[0]).toMatchObject({ anchor: 'COLLECTION_START', toDebtor: true, channel: 'EMAIL' });
    expect(() => cfg(rule({ ...internal, toDebtor: true, channel: 'NONE' }))).toThrow(/escolha o canal/);
    expect(() => cfg(rule({ ...internal, offsetDays: -1 }))).toThrow(/antes/);
  });
  it('intervalo mínimo entre mensagens ao mesmo cliente', () => {
    expect(intervalAllows(0, '2026-11-09', '2026-11-10')).toBe(true);
    expect(intervalAllows(5, null, '2026-11-10')).toBe(true);
    expect(intervalAllows(5, '2026-11-06', '2026-11-10')).toBe(false);
    expect(intervalAllows(5, '2026-11-05', '2026-11-10')).toBe(true);
  });
  it('lembrete ao cliente exige canal permitido pela master', () => {
    expect(() => validateReminderConfig({ normalEnabled: true, negotiationEnabled: false, rules: [rule({ channel: 'NONE' })] }, ['EMAIL'])).toThrow(BusinessRuleError);
    expect(() => validateReminderConfig({ normalEnabled: true, negotiationEnabled: false, rules: [rule({ channel: 'SMS' })] }, ['EMAIL'])).toThrow(BusinessRuleError);
  });
  it('lembrete só para o gestor fica sem canal; variáveis desconhecidas são recusadas', () => {
    const r = validateReminderConfig({ normalEnabled: true, negotiationEnabled: true, rules: [rule({ toDebtor: false, toManager: true, channel: 'EMAIL' })] }, ['EMAIL']);
    expect(r.rules[0].channel).toBe('NONE');
    expect(() => validateReminderConfig({ normalEnabled: true, negotiationEnabled: true, rules: [rule({ messageTemplate: '{{saldo}}' })] }, ['EMAIL'])).toThrow(ValidationError);
  });
  it('agrupa por devedor e regra, com lista e total', () => {
    const groups = groupReminders([due(), due({ executionId: 2, targetLabel: 'FT 2', invoiceReference: 'FT 2', amount: '50000.00', dueDate: '2026-11-16', daysToDue: 6 }), due({ executionId: 3, debtorId: 8, debtorName: 'Ana' })]);
    expect(groups).toHaveLength(2);
    const text = renderReminder(groups[0].rule.messageTemplate, reminderVars(groups[0]));
    expect(text).toContain('João Manuel: 2 em 150');
    expect(text).toContain('vence 15/11/2026 (faltam 5)');
    expect(text.split('\n')).toHaveLength(3);
  });
  it('acordo de pagamento único: a "parcela" é a data limite e o texto diz "parcela única"', () => {
    const tpl = 'A parcela {{parcela_numero}} do seu acordo, de {{valor}}, vence a {{data_vencimento}}.\n{{lista}}';
    const [g] = groupReminders([due({ context: 'NEGOTIATION', messageTemplate: tpl, targetLabel: 'Pagamento único', invoiceReference: null, installmentNumber: null, singlePayment: true, amount: '2370006.17', dueDate: '2026-11-27' })]);
    const text = renderReminder(g.rule.messageTemplate, reminderVars(g));
    expect(text).toMatch(/A parcela única do seu acordo, de 2\s370\s006,17 Kz, vence a 27\/11\/2026\./);
    expect(text).toMatch(/• Pagamento único — 2\s370\s006,17 Kz — vencimento 27\/11\/2026/);
    // parcelas normais continuam com o número
    const [p] = groupReminders([due({ context: 'NEGOTIATION', messageTemplate: tpl, targetLabel: 'Parcela 2', invoiceReference: null, installmentNumber: 2 })]);
    expect(renderReminder(p.rule.messageTemplate, reminderVars(p))).toContain('A parcela 2 do seu acordo');
  });

  it('aviso de cobrança ("entrada em cobrança" ao cliente): conta e lista as facturas por pagar, não o processo', () => {
    const tpl = 'Caro(a) {{cliente_nome}}, {{quantidade}} factura(s) no total de {{valor}} ({{factura_referencia}}):\n{{lista}}';
    const [g] = groupReminders([due({
      anchor: 'COLLECTION_START', offsetDays: 0, messageTemplate: tpl, targetLabel: 'PRC-00003', processId: 3, invoiceReference: 'FT 1, FT 2', amount: '150000.00',
      invoices: [{ reference: 'FT 1', amount: '100000.00', currency: 'AOA', dueDate: '2026-10-01' }, { reference: 'FT 2', amount: '50000.00', currency: 'AOA', dueDate: '2026-10-15' }],
    })]);
    const text = renderReminder(g.rule.messageTemplate, reminderVars(g));
    expect(text.split('\n')[0]).toMatch(/^Caro\(a\) João Manuel, 2 factura\(s\) no total de 150\s000,00 Kz \(FT 1, FT 2\):$/);
    expect(text).toMatch(/• FT 1 — 100\s000,00 Kz — vencimento 01\/10\/2026\n• FT 2 — 50\s000,00 Kz — vencimento 15\/10\/2026/);
    expect(text).not.toContain('PRC-');
  });

  it('oposição e falta de contacto não geram mensagem', () => {
    const [g] = groupReminders([due()]);
    expect(dispatchToDebtor(g, undefined).outbox).toHaveLength(1);
    expect(dispatchToDebtor(g, new Set(['EMAIL'])).suppressed).toEqual([1]);
    const [g2] = groupReminders([due({ debtorEmail: null })]);
    expect(dispatchToDebtor(g2, undefined).noContact).toEqual([1]);
  });
});

function setup(normal: DueReminder[], negotiation: DueReminder[], locked: Array<DueReminder & { open: boolean }> = [], o: { minDays?: number; last?: Map<number, string>; start?: DueReminder[] } = {}) {
  const statuses: Array<[number[], string]> = [];
  const store = {
    claimNormal: async () => normal, claimNegotiation: async () => negotiation, claimCollectionStart: async () => o.start ?? [], policyManagers: async () => [99],
    minDaysBetweenMessages: async () => o.minDays ?? 0, lastDebtorMessages: async () => o.last ?? new Map(),
    setStatus: async (ids: number[], s: string) => void (ids.length && statuses.push([ids, s])), lockPending: async () => locked,
  };
  const outbox: any[] = [];
  const alerts: any[] = [];
  const deps = [
    store, { blocked: async () => new Map() }, { publish: async (x: any[]) => void alerts.push(...x) }, { enqueueMany: async (x: any[]) => void outbox.push(...x) },
    { now: () => new Date('2026-11-10T08:00:00Z') }, { run: (w: () => Promise<unknown>) => w() }, { record: async () => undefined },
  ] as any[];
  const run = new RunRemindersUseCase(deps[0], deps[1], deps[2], deps[3], deps[4], deps[5], deps[6], { get: (_k: string, d: unknown) => d } as unknown as ConfigService);
  const pending = new PendingRemindersUseCase(deps[0], deps[1], deps[3], deps[4], deps[5], deps[6]);
  return { run, pending, outbox, alerts, statuses };
}
const me = { id: 5, email: 'a@x.ao', tenantId: 1, roleId: 1, organizationId: 1, isManager: false, permissions: [] };

describe('Motor dos lembretes', () => {
  it('cobrança normal: 1 email por devedor com as 2 facturas', async () => {
    const s = setup([due(), due({ executionId: 2, targetLabel: 'FT 2' })], []);
    const r = await s.run.execute();
    expect(s.outbox).toHaveLength(1);
    expect(s.outbox[0].payload.reminderExecutionIds).toEqual([1, 2]);
    expect(r).toMatchObject({ reminders: 2, groups: 1, debtorMessages: 1 });
  });
  const parcela = (o: Partial<DueReminder> = {}) => due({ context: 'NEGOTIATION', targetLabel: 'Parcela 1', installmentNumber: 1, agentId: 5, managerId: 50, processId: 3, ...o });
  it('parcelas: saem sozinhas para o cliente; o gestor marcado recebe "enviado"', async () => {
    const s = setup([], [parcela({ toManager: true })]);
    const r = await s.run.execute();
    expect(s.outbox).toHaveLength(1);
    expect(s.alerts).toEqual([expect.objectContaining({ userId: 50, message: expect.stringContaining('Lembrete enviado ao cliente') })]);
    expect(r).toMatchObject({ debtorMessages: 1, awaitingApproval: 0 });
  });
  it('cliente na lista de excepções: nada sai; agente e gestor recebem alerta urgente', async () => {
    const s = setup([], [parcela({ executionStatus: 'AWAITING_APPROVAL' })]);
    const r = await s.run.execute();
    expect(s.outbox).toHaveLength(0);
    expect(s.alerts.map((a) => a.userId).sort()).toEqual([5, 50]);
    expect(s.alerts[0]).toMatchObject({ title: 'A precisar de ti — urgente', priority: 'high' });
    expect(r).toMatchObject({ awaitingApproval: 1 });
  });
  it('intervalo mínimo: mensagem recente bloqueia; no mesmo dia só sai a mais atrasada', async () => {
    const a = due({ executionId: 1, ruleId: 10, offsetDays: 10 });
    const b = due({ executionId: 2, ruleId: 11, offsetDays: -5 });
    const s = setup([b, a], [], [], { minDays: 3 });
    const r = await s.run.execute();
    expect(s.outbox).toHaveLength(1);
    expect(s.outbox[0].payload.reminderExecutionIds).toEqual([1]);
    expect(s.statuses).toContainEqual([[2], 'SKIPPED_INTERVAL']);
    expect(r).toMatchObject({ skippedByInterval: 1 });
    const s2 = setup([due()], [], [], { minDays: 3, last: new Map([[7, '2026-11-09']]) });
    await s2.run.execute();
    expect(s2.outbox).toHaveLength(0);
  });
  it('entrada em cobrança: só alerta interno ao agente e ao gestor, com os dias em cobrança', async () => {
    const start = due({ anchor: 'COLLECTION_START', offsetDays: 30, toDebtor: false, toAgent: true, toManager: true, channel: 'NONE', executionStatus: 'INTERNAL',
      targetLabel: 'PRC-00003', processId: 3, agentId: 5, daysInCollection: 30, messageTemplate: '{{processo_referencia}} há {{dias_em_cobranca}} dias' });
    const s = setup([], [], [], { start: [start] });
    await s.run.execute();
    expect(s.outbox).toHaveLength(0);
    expect(s.alerts.map((x) => x.userId).sort()).toEqual([5, 50]);
    expect(s.alerts[0].message).toBe('PRC-00003 há 30 dias');
  });
  it('aviso de cobrança: sai para o cliente e o agente fica a saber que foi enviado', async () => {
    const start = due({ anchor: 'COLLECTION_START', offsetDays: 0, toDebtor: true, toAgent: true, channel: 'EMAIL', executionStatus: 'QUEUED',
      targetLabel: 'PRC-00003', processId: 3, agentId: 5, daysInCollection: 0, title: 'Aviso de cobrança', messageTemplate: '{{cliente_nome}}: {{lista}}',
      invoices: [{ reference: 'FT 9', amount: '100000.00', currency: 'AOA', dueDate: '2026-10-01' }] });
    const s = setup([], [], [], { start: [start] });
    const r = await s.run.execute();
    expect(s.outbox).toHaveLength(1);
    expect(s.outbox[0].payload).toMatchObject({ processId: 3, reminderExecutionIds: [1] });
    expect(s.outbox[0].payload.text).toMatch(/^João Manuel: • FT 9 — 100\s000,00 Kz — vencimento 01\/10\/2026$/);
    expect(s.alerts.map((x) => x.userId)).toEqual([5]);
    expect(s.alerts[0].message).toContain('Lembrete enviado ao cliente (no dia em que entra em cobrança)');
    expect(r).toMatchObject({ debtorMessages: 1 });
  });
  it('alerta ao gestor sem gestor de carteira → avisa quem gere a régua', async () => {
    const s = setup([due({ toDebtor: false, toManager: true, channel: 'NONE', managerId: null })], []);
    await s.run.execute();
    expect(s.alerts).toHaveLength(1);
    expect(s.alerts[0]).toMatchObject({ userId: 99, type: 'reminder.no_manager' });
  });
  it('envio pelo agente: parcela já liquidada é cancelada, as outras seguem numa só mensagem', async () => {
    const inst = (id: number, open: boolean) => ({ ...due({ executionId: id, context: 'NEGOTIATION', targetLabel: `Parcela ${id}`, installmentNumber: id }), open });
    const s = setup([], [], [inst(1, true), inst(2, false), inst(3, true)]);
    const r = await s.pending.send(me, [1, 2, 3, 4]);
    expect(s.outbox).toHaveLength(1);
    expect(s.outbox[0].payload.reminderExecutionIds).toEqual([1, 3]);
    expect(r).toMatchObject({ sent: 2, alreadySettled: 1, notFound: 1 });
    expect(s.statuses).toContainEqual([[2], 'CANCELLED_SETTLED']);
  });
});
