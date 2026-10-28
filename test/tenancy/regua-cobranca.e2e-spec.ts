/**
 * Régua de cobrança v2 (base real, papel cobraqui_app, RLS ligado):
 * linhas de exemplo desligadas nas empresas novas; parcelas automáticas ao cliente; pagamento pendente não gera lembrete;
 * cliente na lista de excepções fica à espera do agente; "entrada em cobrança" só alerta interno; intervalo mínimo entre mensagens;
 * acordos de pagamento único: a data limite conta como parcela (alvo NEGOTIATION), também no painel;
 * aviso de cobrança ao cliente pela entrada em cobrança (facturas registadas já vencidas).
 *
 * Mesma base de teste do isolamento:  TENANCY_TEST_DB=cobra_aqui_test npm run test:tenancy
 */
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { config } from 'dotenv';
import { Client } from 'pg';

config();
const TEST_DB = process.env.TENANCY_TEST_DB ?? '';
const suite = TEST_DB.endsWith('_test') ? describe : describe.skip;
const env = (k: string, d = '') => process.env[k] ?? d;
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Luanda' }).format(new Date());
const plusDays = (iso: string, n: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/* eslint-disable @typescript-eslint/no-explicit-any */
suite('Régua de cobrança v2 (base real)', () => {
  let app: INestApplication;
  let owner: InstanceType<typeof Client>;
  let tenantId = 0;
  const U = Date.now().toString(36);
  const ids = { agent: 0, manager: 0, org: 0, method: 0, currency: 0 };
  let uc: Record<string, any> = {};
  let runAs: <T>(userId: number | null, fn: () => Promise<T>) => Promise<T>;
  let seq = 0;
  let phone = Date.now() % 10_000_000;

  async function sql(text: string, params: unknown[] = []): Promise<any[]> {
    await owner.query('BEGIN');
    try {
      await owner.query(`SELECT set_config('app.tenant_id', $1, true)`, [String(tenantId)]);
      const r = await owner.query(text, params);
      await owner.query('COMMIT');
      return r.rows;
    } catch (e) {
      await owner.query('ROLLBACK');
      throw e;
    }
  }
  const one = async (text: string, params: unknown[] = []) => (await sql(text, params))[0];
  const who = (id: number, isManager = false): any => ({ id, email: `u${id}@teste.ao`, tenantId, roleId: null, organizationId: null, isManager, permissions: [] });
  const notified = (type: string) =>
    sql(`SELECT (item->>'userId')::int AS user_id, item->>'message' AS message, item->'data'->>'debtorId' AS debtor
           FROM outbox_messages m, jsonb_array_elements(m.payload->'items') item
          WHERE m.type = 'notification.requested' AND m.tenant_id = app_tenant_id() AND item->>'type' = $1`, [type]);
  const executions = (debtorId: number) =>
    sql(`SELECT e.target_type, e.status, r.context, r.anchor FROM collection_reminder_executions e JOIN collection_reminder_rules r ON r.id = e.rule_id
          WHERE e.debtor_id = $1 ORDER BY e.id`, [debtorId]);
  const emailsTo = async (debtorId: number) =>
    (await one(`SELECT count(*)::int AS n FROM outbox_messages WHERE type = 'debtor.email.send' AND dedup_key LIKE 'reminder:%' AND (payload->>'debtorId')::int = $1`, [debtorId])).n;
  const runReminders = () => runAs(null, () => uc.run.execute());

  /** devedor com factura vencida → processo atribuído ao agente */
  async function newCase(amount: string) {
    seq++;
    const debtorId = (await one(
      `INSERT INTO debtors (name, email, phone_number, address, organization_id, debtor_type_id)
       VALUES ($1, $2, $3, 'Luanda', $4, (SELECT min(id) FROM debtor_types WHERE tenant_id = app_tenant_id())) RETURNING id`,
      [`Cliente ${seq}`, `cliente-${seq}-${U}@teste.ao`, `93${String(phone++).padStart(7, '0')}`, ids.org],
    )).id;
    await sql(
      `INSERT INTO invoices (reference_number, amount, issue_date, time_limit_days, due_date, debtor_id, currency_id, invoice_state_id, created_by_id)
       VALUES ($1, $2, current_date - 70, 30, current_date - 40, $3, $4, (SELECT id FROM invoice_states WHERE code = 'OVERDUE'), $5)`,
      [`RG-${U}-${seq}`, amount, debtorId, ids.currency, ids.agent],
    );
    await runAs(null, () => uc.generate.execute());
    const processId = (await one(`SELECT id FROM processes WHERE debtor_id = $1 AND closed_at IS NULL`, [debtorId])).id;
    await sql(`INSERT INTO process_assignments (process_id, user_id) VALUES ($1, $2)`, [processId, ids.agent]);
    return { debtorId, processId };
  }

  /** acordo em 2 prestações, a 1.ª a vencer daqui a 3 dias; entra em vigor (pagamento conta como aceitação) */
  async function activeAgreement(amount: string, processId: number) {
    const d = today();
    const half = (Number(amount) / 2).toFixed(2);
    const neg = await runAs(ids.agent, () => uc.create.execute({
      debtAmount: amount, discountAmount: '0.00', discountRate: '0', totalAmount: amount, finalAmount: amount, effectiveDate: d, startDate: d,
      endDate: plusDays(d, 40), isInstallment: true, isEqualInstallments: true, totalInstallments: 2, processIds: [processId],
      installments: [
        { installmentNumber: 1, amount: half, percentage: '50', dueDate: plusDays(d, 3), penaltyPercentage: '0' },
        { installmentNumber: 2, amount: half, percentage: '50', dueDate: plusDays(d, 33), penaltyPercentage: '0' },
      ],
    }, ids.agent));
    await runAs(ids.manager, () => uc.uow.run(() => uc.acceptance.acceptByPayment(neg.id, ids.manager)));
    expect((await one(`SELECT status FROM negotiations WHERE id = $1`, [neg.id])).status).toBe('ACTIVE');
    const inst = await sql(`SELECT id FROM negotiation_installments WHERE negotiation_id = $1 ORDER BY installment_number`, [neg.id]);
    return { negotiationId: neg.id, installmentIds: inst.map((i) => i.id) };
  }

  /** acordo de pagamento único (sem parcelas gravadas), data limite daqui a `days` dias; entra em vigor */
  async function singlePaymentAgreement(amount: string, processId: number, days = 3) {
    const d = today();
    const neg = await runAs(ids.agent, () => uc.create.execute({
      debtAmount: amount, discountAmount: '0.00', discountRate: '0', totalAmount: amount, finalAmount: amount, effectiveDate: d, startDate: d,
      endDate: plusDays(d, days), isInstallment: false, processIds: [processId],
    }, ids.agent));
    await runAs(ids.manager, () => uc.uow.run(() => uc.acceptance.acceptByPayment(neg.id, ids.manager)));
    expect(await one(`SELECT status, is_installment, (SELECT count(*)::int FROM negotiation_installments WHERE negotiation_id = $1) AS n FROM negotiations WHERE id = $1`, [neg.id]))
      .toEqual({ status: 'ACTIVE', is_installment: false, n: 0 });
    return neg.id as number;
  }

  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    process.env.DB_DATABASE = TEST_DB;
    process.env.LOG_LEVEL ??= 'error';
    process.env.PROCESS_GENERATION_PAUSE_MS = '0';
    process.env.LADDER_CATCHUP_DAYS = '0';
    owner = new Client({
      host: env('DB_HOST', 'localhost'), port: Number(env('DB_PORT', '5432')), database: TEST_DB,
      user: env('DB_MIGRATION_USER', env('DB_USER')), password: env('DB_MIGRATION_PASSWORD', env('DB_PASSWORD')),
    });
    await owner.connect();
    const { default: ds } = await import('../../src/infrastructure/database/data-source');
    await ds.initialize();
    await ds.runMigrations();
    await ds.destroy();

    tenantId = (await owner.query(`INSERT INTO tenants (name) VALUES ($1) RETURNING id`, [`Régua ${U}`])).rows[0].id;
    const { TENANT_DEFAULTS_SQL } = await import('../../src/modules/platform/infrastructure/tenant-defaults.sql');
    await sql(TENANT_DEFAULTS_SQL);
    const user = async (name: string, role: string) =>
      (await one(`INSERT INTO users (full_name, email, password_hash, role_id) VALUES ($1, $2, 'x', (SELECT id FROM roles WHERE slug = $3 AND tenant_id = app_tenant_id())) RETURNING id`,
        [name, `${name.toLowerCase().replace(/\W/g, '')}-${U}@teste.ao`, role])).id;
    ids.agent = await user('Agente Rita', 'agente_role');
    ids.manager = await user('Gestor Paulo', 'gestor_role');
    await sql(`INSERT INTO wallet_agents (agent_id, manager_id) VALUES ($1, $2)`, [ids.agent, ids.manager]);
    ids.org = (await one(`INSERT INTO organizations (name, email, phone_number, address) VALUES ('Credor', $1, $2, 'Luanda') RETURNING id`,
      [`credor-${U}@teste.ao`, `91${String(Date.now() % 10_000_000).padStart(7, '0')}`])).id;
    ids.method = (await one(`SELECT min(id) AS id FROM payment_methods WHERE tenant_id = app_tenant_id()`)).id;
    ids.currency = (await one(`SELECT id FROM currencies WHERE code = 'AOA'`)).id;

    const { AppModule } = await import('../../src/app.module');
    const { RequestContext } = await import('../../src/shared/application/request-context');
    const imp = (p: string) => import(`../../src/modules/${p}`);
    const ref = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = ref.createNestApplication({ logger: ['error'] });
    await app.init();
    const reminders = await imp('collection-ladders/application/reminder.use-cases');
    uc = {
      generate: app.get((await imp('processes/application/generate-collection-processes.use-case')).GenerateCollectionProcessesUseCase),
      create: app.get((await imp('negotiations/application/create-negotiation.use-case')).CreateNegotiationUseCase),
      register: app.get((await imp('payments/application/register-payment.use-case')).RegisterPaymentUseCase),
      acceptance: app.get((await import('../../src/shared/application/client-acceptance.port')).ClientAcceptance),
      uow: app.get((await import('../../src/shared/application/unit-of-work.port')).UnitOfWork),
      config: app.get(reminders.ReminderConfigUseCase),
      exceptions: app.get(reminders.ReminderExceptionsUseCase),
      run: app.get(reminders.RunRemindersUseCase),
      pending: app.get(reminders.PendingRemindersUseCase),
      worklist: app.get((await imp('dashboard/infrastructure/sql-worklist.queries')).SqlWorklistQueries),
      gate: app.get((await import('../../src/shared/application/reminder-gate.port')).ReminderGate),
    };
    runAs = (userId, fn) => RequestContext.run({ requestId: `test:regua:${U}`, tenantId, ...(userId ? { userId } : {}) } as never, fn);
  }, 180_000);

  afterAll(async () => {
    await app?.close();
    await owner?.end();
  });

  it('empresa nova: linhas de exemplo nas duas partes, todas desligadas (nada sai sem a empresa ligar)', async () => {
    const cfg = await runAs(ids.manager, () => uc.uow.run(() => uc.config.get()));
    expect(cfg.rules).toHaveLength(9);
    expect(cfg.rules.every((r: any) => !r.isActive)).toBe(true);
    expect(cfg.rules.filter((r: any) => r.context === 'NEGOTIATION')).toHaveLength(4);
    expect(cfg.rules.filter((r: any) => r.anchor === 'COLLECTION_START').map((r: any) => [r.offsetDays, r.toDebtor, r.channel, r.title]))
      .toEqual([[0, true, 'EMAIL', 'Aviso de cobrança'], [30, false, 'NONE', '30 dias em cobrança sem acordo']]);
    expect(cfg.anchors).toEqual(['DUE_DATE', 'COLLECTION_START']);
  });

  it('a empresa configura as suas linhas (parcela 3 dias antes ao cliente + gestor; 30 dias em cobrança ao agente e gestor)', async () => {
    const tpl = 'Olá {{cliente_nome}}, a parcela {{parcela_numero}} ({{processo_referencia}}) de {{valor}} vence a {{data_vencimento}}.';
    await runAs(ids.manager, () => uc.config.save({
      normalEnabled: true, negotiationEnabled: true,
      rules: [
        { context: 'NEGOTIATION', anchor: 'DUE_DATE', offsetDays: -3, toDebtor: true, toAgent: false, toManager: true, channel: 'EMAIL', title: 'Parcela a vencer', messageTemplate: tpl, isActive: true },
        { context: 'NORMAL', anchor: 'COLLECTION_START', offsetDays: 30, toDebtor: false, toAgent: true, toManager: true, channel: 'NONE', title: '30 dias em cobrança',
          messageTemplate: '{{processo_referencia}} de {{cliente_nome}} há {{dias_em_cobranca}} dias em cobrança', isActive: true },
      ],
    }));
    const cfg = await runAs(ids.manager, () => uc.uow.run(() => uc.config.get()));
    expect(cfg.rules.map((r: any) => [r.context, r.anchor, r.offsetDays])).toEqual([['NEGOTIATION', 'DUE_DATE', -3], ['NORMAL', 'COLLECTION_START', 30]]);
    await expect(runAs(ids.manager, () => uc.config.save({ normalEnabled: true, negotiationEnabled: true, rules: [
      { context: 'NORMAL', anchor: 'COLLECTION_START', offsetDays: -1, toDebtor: false, toAgent: true, toManager: false, channel: 'NONE', title: 'x', messageTemplate: 'x', isActive: true },
    ] }))).rejects.toThrow(/antes/);
  });

  it('parcela: sai sozinha para o cliente e o gestor fica a saber', async () => {
    const c = await newCase('80000.00');
    await activeAgreement('80000.00', c.processId);
    await runReminders();
    expect(await executions(c.debtorId)).toEqual([{ target_type: 'INSTALLMENT', status: 'QUEUED', context: 'NEGOTIATION', anchor: 'DUE_DATE' }]);
    expect(await emailsTo(c.debtorId)).toBe(1);
    const alerts = (await notified('reminder.manager_alert')).filter((a) => Number(a.debtor) === c.debtorId);
    expect(alerts).toEqual([expect.objectContaining({ user_id: ids.manager, message: expect.stringContaining('Lembrete enviado ao cliente (3 dias antes do vencimento)') })]);
    // idempotente: correr outra vez não repete
    await runReminders();
    expect(await emailsTo(c.debtorId)).toBe(1);
  });

  it('pagamento registado à espera de confirmação: não se lembra o cliente', async () => {
    const c = await newCase('60000.00');
    const a = await activeAgreement('60000.00', c.processId);
    await runAs(ids.agent, () => uc.uow.run(() => uc.register.execute({
      negotiationId: a.negotiationId, installmentId: a.installmentIds[0], receiver: 'AGENCY', amount: '30000.00', currencyId: ids.currency,
      paymentMethodId: ids.method, paidOn: today(), reference: `RG-PAG-${U}`,
      proof: { originalName: 'c.pdf', mimeType: 'application/pdf', size: 8, buffer: Buffer.from('%PDF-1.4') },
    }, ids.agent)));
    await runReminders();
    expect(await executions(c.debtorId)).toEqual([]);
    expect(await emailsTo(c.debtorId)).toBe(0);
  });

  it('cliente na lista de excepções: o lembrete fica à espera do agente (nada sai)', async () => {
    const c = await newCase('40000.00');
    await activeAgreement('40000.00', c.processId);
    expect(await runAs(ids.manager, () => uc.exceptions.add(who(ids.manager, true), c.debtorId, 'Paga no fim do mês'))).toEqual({ added: true });
    expect(await runAs(ids.manager, () => uc.exceptions.add(who(ids.manager, true), c.debtorId, null))).toEqual({ added: false });
    const list = await runAs(ids.manager, () => uc.uow.run(() => uc.exceptions.list({ page: 1, perPage: 20 })));
    expect(list.data).toEqual([expect.objectContaining({ debtorId: c.debtorId, note: 'Paga no fim do mês' })]);
    await runReminders();
    expect(await executions(c.debtorId)).toEqual([{ target_type: 'INSTALLMENT', status: 'AWAITING_APPROVAL', context: 'NEGOTIATION', anchor: 'DUE_DATE' }]);
    expect(await emailsTo(c.debtorId)).toBe(0);
    const urgent = (await notified('reminder.awaiting_approval')).filter((a) => Number(a.debtor) === c.debtorId);
    expect(urgent.map((a) => a.user_id).sort()).toEqual([ids.agent, ids.manager].sort());
    expect(await one(`SELECT count(*)::int AS n FROM audit_logs WHERE action = 'REMINDER_EXCEPTION_ADDED' AND entity_id = $1`, [String(c.debtorId)])).toEqual({ n: 1 });
    expect(await runAs(ids.manager, () => uc.exceptions.remove(c.debtorId))).toEqual({ removed: true });
  });

  it('pagamento único: a data limite conta como parcela e sai para o cliente 3 dias antes (uma só vez)', async () => {
    const c = await newCase('70000.00');
    const negotiationId = await singlePaymentAgreement('70000.00', c.processId);
    await runReminders();
    expect(await executions(c.debtorId)).toEqual([{ target_type: 'NEGOTIATION', status: 'QUEUED', context: 'NEGOTIATION', anchor: 'DUE_DATE' }]);
    expect(await one(`SELECT target_id FROM collection_reminder_executions WHERE debtor_id = $1`, [c.debtorId])).toEqual({ target_id: negotiationId });
    expect(await emailsTo(c.debtorId)).toBe(1);
    await runReminders();
    expect(await emailsTo(c.debtorId)).toBe(1);
    // histórico: "Pagamento único", com o valor e a data limite
    const hist = await runAs(ids.manager, () => uc.uow.run(() => uc.pending.history(who(ids.manager, true), { page: 1, perPage: 50, debtorId: c.debtorId })));
    expect(hist.data).toEqual([expect.objectContaining({ targetLabel: 'Pagamento único', amount: '70000.00', dueDate: plusDays(today(), 3), status: 'QUEUED' })]);
    // painel: aparece como pagamento a vencer
    const next = await runAs(ids.manager, () => uc.uow.run(() => uc.worklist.next({ kind: 'ALL' }, today(), 500)));
    expect(next.filter((i: any) => i.debtorId === c.debtorId && i.kind === 'INSTALLMENT_DUE_SOON')).toEqual([expect.objectContaining({ label: 'Pagamento único', amount: '70000.00' })]);
  });

  it('pagamento único com pagamento por confirmar: não se lembra o cliente', async () => {
    const c = await newCase('45000.00');
    const negotiationId = await singlePaymentAgreement('45000.00', c.processId);
    await runAs(ids.agent, () => uc.uow.run(() => uc.register.execute({
      negotiationId, receiver: 'AGENCY', amount: '45000.00', currencyId: ids.currency,
      paymentMethodId: ids.method, paidOn: today(), reference: `RG-PU-${U}`,
      proof: { originalName: 'c.pdf', mimeType: 'application/pdf', size: 8, buffer: Buffer.from('%PDF-1.4') },
    }, ids.agent)));
    await runReminders();
    expect(await executions(c.debtorId)).toEqual([]);
    expect(await emailsTo(c.debtorId)).toBe(0);
  });

  it('pagamento único de cliente em excepção: espera o agente, aparece em "Lembretes a aprovar" e o agente envia', async () => {
    const c = await newCase('35000.00');
    await singlePaymentAgreement('35000.00', c.processId);
    await runAs(ids.manager, () => uc.exceptions.add(who(ids.manager, true), c.debtorId, null));
    await runReminders();
    expect(await executions(c.debtorId)).toEqual([{ target_type: 'NEGOTIATION', status: 'AWAITING_APPROVAL', context: 'NEGOTIATION', anchor: 'DUE_DATE' }]);
    expect(await emailsTo(c.debtorId)).toBe(0);
    const list = await runAs(ids.manager, () => uc.uow.run(() => uc.pending.list(who(ids.manager, true), { page: 1, perPage: 100 })));
    const row = list.data.find((r: any) => r.debtorId === c.debtorId);
    expect(row).toEqual(expect.objectContaining({ targetLabel: 'Pagamento único', amount: '35000.00', dueDate: plusDays(today(), 3), daysToDue: 3 }));
    const next = await runAs(ids.manager, () => uc.uow.run(() => uc.worklist.next({ kind: 'ALL' }, today(), 500)));
    expect(next.filter((i: any) => i.debtorId === c.debtorId && i.kind === 'REMINDER_AWAITING')).toEqual([expect.objectContaining({ label: 'Pagamento único' })]);
    const sent = await runAs(ids.manager, () => uc.pending.send(who(ids.manager, true), [row.executionId]));
    expect(sent).toMatchObject({ sent: 1, alreadySettled: 0 });
    expect((await executions(c.debtorId)).map((e) => e.status)).toEqual(['QUEUED']);
    expect(await emailsTo(c.debtorId)).toBe(1);
    await runAs(ids.manager, () => uc.exceptions.remove(c.debtorId));
  });

  it('pagamento único já pago: o lembrete por aprovar é cancelado ("já liquidado")', async () => {
    const c = await newCase('15000.00');
    const negotiationId = await singlePaymentAgreement('15000.00', c.processId);
    await runAs(ids.manager, () => uc.exceptions.add(who(ids.manager, true), c.debtorId, null));
    await runReminders();
    const exec = await one(`SELECT id FROM collection_reminder_executions WHERE debtor_id = $1`, [c.debtorId]);
    await sql(`UPDATE negotiations SET status = 'COMPLETED' WHERE id = $1`, [negotiationId]);
    const r = await runAs(ids.manager, () => uc.pending.send(who(ids.manager, true), [exec.id]));
    expect(r).toMatchObject({ sent: 0, alreadySettled: 1 });
    expect((await executions(c.debtorId)).map((e) => e.status)).toEqual(['CANCELLED_SETTLED']);
    expect(await emailsTo(c.debtorId)).toBe(0);
    await runAs(ids.manager, () => uc.exceptions.remove(c.debtorId));
  });

  it('30 dias em cobrança sem acordo: só alerta interno ao agente e ao gestor', async () => {
    const c = await newCase('25000.00');
    await sql(`UPDATE processes SET start_date = start_date - interval '30 days' WHERE id = $1`, [c.processId]);
    await runReminders();
    expect(await executions(c.debtorId)).toEqual([{ target_type: 'PROCESS', status: 'INTERNAL', context: 'NORMAL', anchor: 'COLLECTION_START' }]);
    expect(await emailsTo(c.debtorId)).toBe(0);
    const alerts = (await notified('reminder.manager_alert')).filter((a) => Number(a.debtor) === c.debtorId);
    expect(alerts.map((a) => a.user_id).sort()).toEqual([ids.agent, ids.manager].sort());
    expect(alerts[0].message).toBe(`PRC-${String(c.processId).padStart(5, '0')} de Cliente ${seq} há 30 dias em cobrança`);
  });

  it('intervalo mínimo entre mensagens: o cliente que recebeu há 2 dias não recebe outra (fica registado)', async () => {
    await sql(`UPDATE collection_policies SET min_days_between_debtor_messages = 5 WHERE id = app_tenant_id()`);
    const c = await newCase('50000.00');
    await activeAgreement('50000.00', c.processId);
    const rule = await one(`SELECT id FROM collection_reminder_rules WHERE tenant_id = app_tenant_id() AND context = 'NEGOTIATION' AND removed_at IS NULL`);
    const inv = await one(`SELECT id FROM invoices WHERE debtor_id = $1`, [c.debtorId]);
    await sql(`INSERT INTO collection_reminder_executions (rule_id, target_type, target_id, debtor_id, executed_on, status) VALUES ($1, 'INVOICE', $2, $3, current_date - 2, 'SENT')`,
      [rule.id, inv.id, c.debtorId]);
    await runReminders();
    expect((await executions(c.debtorId)).map((e) => e.status)).toEqual(['SENT', 'SKIPPED_INTERVAL']);
    expect(await emailsTo(c.debtorId)).toBe(0);
    await sql(`UPDATE collection_policies SET min_days_between_debtor_messages = 0 WHERE id = app_tenant_id()`);
  });
  it('aviso de cobrança: factura registada já vencida → o cliente recebe no dia em que o processo entra em cobrança (uma só vez)', async () => {
    const { COLLECTION_NOTICE_TEXT } = await import('../../src/modules/collection-ladders/infrastructure/reminder-examples.sql');
    await sql(`INSERT INTO collection_reminder_rules (tenant_id, policy_id, context, anchor, offset_days, to_debtor, to_agent, to_manager, channel, title, subject, message_template, is_active)
               VALUES (app_tenant_id(), app_tenant_id(), 'NORMAL', 'COLLECTION_START', 0, true, true, false, 'EMAIL', 'Aviso de cobrança', 'Aviso de cobrança', $1, true)`, [COLLECTION_NOTICE_TEXT]);
    const c = await newCase('90000.00'); // factura vencida há 40 dias, processo criado hoje
    await runReminders();
    expect(await executions(c.debtorId)).toEqual([{ target_type: 'PROCESS', status: 'QUEUED', context: 'NORMAL', anchor: 'COLLECTION_START' }]);
    expect(await emailsTo(c.debtorId)).toBe(1);
    const alerts = (await notified('reminder.manager_alert')).filter((a) => Number(a.debtor) === c.debtorId);
    expect(alerts).toEqual([expect.objectContaining({ user_id: ids.agent, message: expect.stringContaining('Lembrete enviado ao cliente (no dia em que entra em cobrança)') })]);
    await runReminders();
    expect(await emailsTo(c.debtorId)).toBe(1);
    // antes de sair da fila: ainda se deve? sim; depois de paga a factura, não (o envio é cancelado)
    const exec = await one(`SELECT id::int FROM collection_reminder_executions WHERE debtor_id = $1`, [c.debtorId]);
    expect(await runAs(null, () => uc.gate.partition([exec.id]))).toEqual({ open: [exec.id], closed: [] });
    await sql(`UPDATE invoices SET invoice_state_id = (SELECT id FROM invoice_states WHERE code = 'PAID') WHERE debtor_id = $1`, [c.debtorId]);
    expect(await runAs(null, () => uc.gate.partition([exec.id]))).toEqual({ open: [], closed: [exec.id] });
  });

  it('aviso de cobrança: processo só com facturas pagas ou em disputa não gera aviso', async () => {
    const c = await newCase('20000.00');
    await sql(`UPDATE invoices SET invoice_state_id = (SELECT id FROM invoice_states WHERE code = 'IN_DISPUTE') WHERE debtor_id = $1`, [c.debtorId]);
    await runReminders();
    expect(await executions(c.debtorId)).toEqual([]);
    expect(await emailsTo(c.debtorId)).toBe(0);
    await sql(`UPDATE collection_reminder_rules SET is_active = false WHERE tenant_id = app_tenant_id() AND anchor = 'COLLECTION_START' AND to_debtor`);
  });
});
