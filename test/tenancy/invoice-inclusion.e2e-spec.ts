/**
 * Factura vencida de um cliente com acordo activo, ponta a ponta (base real, papel cobraqui_app, RLS ligado):
 * fica pendente (fora do processo e do acordo) → email informativo + aviso ao agente e ao responsável → o agente regista
 * a resposta → escalada ao gestor → validação final → inclusão por renegociação → fim do acordo liberta as pendências.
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
suite('Facturas fora do acordo: pendência, aviso, decisão e inclusão (base real)', () => {
  let app: INestApplication;
  let owner: InstanceType<typeof Client>;
  let tenantId = 0;
  const U = Date.now().toString(36);
  const ids = { agent: 0, manager: 0, creator: 0, debtor: 0, blockedDebtor: 0, org: 0, process: 0, blockedProcess: 0, negotiation: 0 };
  let ref = 0;
  const phones = new Map<number, string>();
  /** o cliente confirma o acordo na página pública (2.º factor: sem NIF, os últimos 4 dígitos do telefone) */
  const clientConfirms = (cv: { code: string; pin: string }, debtorId: number) =>
    uc.public.decide(cv.code, { factor: (phones.get(debtorId) as string).slice(-4), pin: cv.pin, decision: 'CONFIRM' }, { ip: '198.51.100.7', userAgent: 'teste' });
  let uc: Record<string, any> = {};
  let runAs: <T>(userId: number | null, fn: () => Promise<T>) => Promise<T>;

  const ownerClient = () =>
    new Client({
      host: env('DB_HOST', 'localhost'), port: Number(env('DB_PORT', '5432')), database: TEST_DB,
      user: env('DB_MIGRATION_USER', env('DB_USER')), password: env('DB_MIGRATION_PASSWORD', env('DB_PASSWORD')),
    });

  /** dono das tabelas (sem RLS) com a empresa no contexto: os defaults tenant_id usam-na; as leituras filtram por ela */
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

  async function overdueInvoice(debtorId: number, amount: string, daysOverdue = 20): Promise<number> {
    ref++;
    return (await one(
      `INSERT INTO invoices (reference_number, amount, issue_date, time_limit_days, due_date, debtor_id, currency_id, invoice_state_id, created_by_id)
       VALUES ($1, $2, current_date - $3::int - 30, 30, current_date - $3::int, $4, 1, (SELECT id FROM invoice_states WHERE code = 'OVERDUE'), $5)
       RETURNING id`,
      [`INC-${U}-${ref}`, amount, daysOverdue, debtorId, ids.creator],
    )).id;
  }

  /** notificações pedidas (vão pela outbox: o dispatcher grava-as em `notifications` e envia-as em tempo real) */
  const notified = (type: string) =>
    sql(
      `SELECT (item->>'userId')::int AS user_id, item->>'message' AS message
         FROM outbox_messages m, jsonb_array_elements(m.payload->'items') item
        WHERE m.type = 'notification.requested' AND m.tenant_id = app_tenant_id() AND item->>'type' = $1
        ORDER BY m.created_at, 1`,
      [type],
    );
  const requestOf = (invoiceId: number) => one(`SELECT * FROM invoice_inclusion_requests WHERE invoice_id = $1 AND tenant_id = app_tenant_id() ORDER BY id DESC LIMIT 1`, [invoiceId]);
  const generate = () => runAs(null, () => uc.generate.execute());

  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    process.env.DB_DATABASE = TEST_DB;
    process.env.LOG_LEVEL ??= 'error';
    process.env.PROCESS_GENERATION_PAUSE_MS = '0';
    process.env.INCLUSION_ESCALATION_DAYS = '3';
    owner = ownerClient();
    await owner.connect();
    const { default: ds } = await import('../../src/infrastructure/database/data-source');
    await ds.initialize();
    await ds.runMigrations();
    await ds.destroy();

    tenantId = (await owner.query(`INSERT INTO tenants (name) VALUES ($1) RETURNING id`, [`Inclusão ${U}`])).rows[0].id;
    const { TENANT_DEFAULTS_SQL } = await import('../../src/modules/platform/infrastructure/tenant-defaults.sql');
    await sql(TENANT_DEFAULTS_SQL);
    const user = async (name: string, role: string) =>
      (await one(`INSERT INTO users (full_name, email, password_hash, role_id) VALUES ($1, $2, 'x', (SELECT id FROM roles WHERE slug = $3 AND tenant_id = app_tenant_id())) RETURNING id`,
        [name, `${name.toLowerCase().replace(/\W/g, '')}-${U}@teste.ao`, role])).id;
    ids.agent = await user('Agente Carla', 'agente_role');
    ids.manager = await user('Gestora Ana', 'gestor_role');
    ids.creator = await user('Responsavel Rui', 'gestor_role');
    await sql(`INSERT INTO wallet_agents (agent_id, manager_id) VALUES ($1, $2)`, [ids.agent, ids.manager]);
    ids.org = (await one(`INSERT INTO organizations (name, email, phone_number, address) VALUES ('Credor', $1, $2, 'Luanda') RETURNING id`, [`credor-${U}@teste.ao`, `91${String(Date.now() % 10_000_000).padStart(7, '0')}`])).id;
    let phone = Date.now() % 10_000_000;
    const debtor = async (name: string, email: string | null) => {
      const tel = `92${String(phone++).padStart(7, '0')}`;
      const id = (await one(`INSERT INTO debtors (name, email, phone_number, address, organization_id, debtor_type_id)
                  VALUES ($1, $2, $4, 'Luanda', $3, (SELECT min(id) FROM debtor_types WHERE tenant_id = app_tenant_id())) RETURNING id`,
        [name, email, ids.org, tel])).id;
      phones.set(id, tel);
      return id;
    };
    ids.debtor = await debtor('Empresa X', `empresa-x-${U}@teste.ao`);
    ids.blockedDebtor = await debtor('Empresa Y', `empresa-y-${U}@teste.ao`);
    await sql(`INSERT INTO debtor_contact_restrictions (debtor_id, channel, source, reason) VALUES ($1, 'EMAIL', 'DEBTOR_REQUEST', 'Pediu para não receber emails')`, [ids.blockedDebtor]);

    const { AppModule } = await import('../../src/app.module');
    const { RequestContext } = await import('../../src/shared/application/request-context');
    const P = await import('../../src/modules/processes/application/generate-collection-processes.use-case');
    const N = await import('../../src/modules/processes/application/inclusion-notices.service');
    const I = await import('../../src/modules/negotiations/application/inclusion-requests.use-cases');
    const R = await import('../../src/modules/negotiations/application/renegotiate.use-case');
    const C = await import('../../src/modules/negotiations/application/create-negotiation.use-case');
    const X = await import('../../src/modules/negotiations/application/cancel-negotiation.use-case');
    const PA = await import('../../src/modules/negotiations/application/public-agreement.use-case');
    const Q = await import('../../src/modules/invoices/application/invoice-queries.use-case');
    const W = await import('../../src/shared/application/unit-of-work.port');
    const ref_ = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = ref_.createNestApplication({ logger: ['error'] });
    await app.init();
    uc = {
      generate: app.get(P.GenerateCollectionProcessesUseCase),
      escalate: app.get(N.EscalateInclusionRequestsUseCase),
      list: app.get(I.ListInclusionRequestsUseCase),
      decide: app.get(I.DecideInclusionRequestsUseCase),
      balance: app.get(R.RenegotiationBalanceUseCase),
      renegotiate: app.get(R.RenegotiateUseCase),
      create: app.get(C.CreateNegotiationUseCase),
      cancel: app.get(X.CancelNegotiationUseCase),
      public: app.get(PA.PublicAgreementUseCase),
      invoices: app.get(Q.InvoiceQueriesUseCase),
      uow: app.get(W.UnitOfWork),
    };
    runAs = (userId, fn) => RequestContext.run({ requestId: `test:inc:${U}`, tenantId, ...(userId ? { userId } : {}) } as never, fn);

    // situação de partida: processo com 2 facturas, atribuído à agente, e um acordo activo criado pelo responsável
    await overdueInvoice(ids.debtor, '100000.00', 60);
    await overdueInvoice(ids.debtor, '50000.00', 45);
    await overdueInvoice(ids.blockedDebtor, '30000.00', 45);
    await generate();
    ids.process = (await one(`SELECT id FROM processes WHERE debtor_id = $1 AND closed_at IS NULL`, [ids.debtor])).id;
    ids.blockedProcess = (await one(`SELECT id FROM processes WHERE debtor_id = $1 AND closed_at IS NULL`, [ids.blockedDebtor])).id;
    await sql(`INSERT INTO process_assignments (process_id, user_id) VALUES ($1, $3), ($2, $3)`, [ids.process, ids.blockedProcess, ids.agent]);
    const d = today();
    const neg = (amount: string, processId: number) => ({
      debtAmount: amount, discountAmount: '0.00', discountRate: '0', totalAmount: amount, finalAmount: amount,
      effectiveDate: d, startDate: d, endDate: plusDays(d, 30), isInstallment: false, isEqualInstallments: false, processIds: [processId],
    });
    const n1 = await runAs(ids.creator, () => uc.create.execute(neg('150000.00', ids.process), ids.creator));
    const n2 = await runAs(ids.creator, () => uc.create.execute(neg('30000.00', ids.blockedProcess), ids.creator));
    ids.negotiation = n1.id;
    // os acordos só entram em vigor quando o cliente confirma
    await clientConfirms(n1.clientValidation, ids.debtor);
    await clientConfirms(n2.clientValidation, ids.blockedDebtor);
  }, 180_000);

  afterAll(async () => {
    await app?.close();
    await owner?.end();
  });

  let invoiceB = 0;

  it('factura nova de cliente com acordo activo fica pendente: fora do processo e do montante do acordo', async () => {
    invoiceB = await overdueInvoice(ids.debtor, '20000.00', 10);
    const r = await generate();
    expect(r).toMatchObject({ invoicesPending: 1, invoicesLinked: 0, processesCreated: 0 });
    const inv = await one(`SELECT in_process, (SELECT count(*)::int FROM process_invoices WHERE invoice_id = $1) AS links FROM invoices WHERE id = $1`, [invoiceB]);
    expect(inv).toEqual({ in_process: false, links: 0 });
    expect(await requestOf(invoiceB)).toMatchObject({ status: 'PENDING', process_id: ids.process, negotiation_id: ids.negotiation, notice_status: 'QUEUED' });
    // o acordo não mudou
    expect((await one(`SELECT debt_amount::text FROM negotiations WHERE id = $1`, [ids.negotiation])).debt_amount).toBe('150000.00');
  });

  it('a lista de facturas diz onde cada uma está: no processo, ou fora do acordo à espera do cliente', async () => {
    const page = await runAs(ids.agent, () => uc.uow.run(() => uc.invoices.list({ debtorId: ids.debtor, scope: { kind: 'ALL' }, page: 1, perPage: 50 })));
    const b = page.data.find((i: any) => i.id === invoiceB);
    expect(b).toMatchObject({ processId: null, outsideAgreement: { negotiationId: ids.negotiation, status: 'PENDING' } });
    const old = page.data.find((i: any) => i.id !== invoiceB);
    expect(old).toMatchObject({ processId: ids.process, outsideAgreement: null });
  });

  it('o cliente recebe um email só informativo; o agente e o responsável são avisados (uma vez cada)', async () => {
    const req = await requestOf(invoiceB);
    const mail = await one(`SELECT type, payload FROM outbox_messages WHERE dedup_key = $1 AND tenant_id = app_tenant_id()`, [`inclusion-notice:${req.id}`]);
    expect(mail.type).toBe('debtor.email.send');
    expect(mail.payload.to).toBe(`empresa-x-${U}@teste.ao`);
    expect(mail.payload.text).toContain(`INC-${U}-4`);
    expect(mail.payload.text).toContain('apenas informativa e não requer qualquer resposta ou aceitação');
    const notes = await notified('negotiation.inclusion_pending');
    expect(notes.map((n) => n.user_id).sort()).toEqual([ids.agent, ids.creator].sort());
    expect(notes[0].message).toContain('O cliente recebeu um email informativo');
  });

  it('cliente que se opôs a emails: não recebe email, e o aviso interno diz isso', async () => {
    const inv = await overdueInvoice(ids.blockedDebtor, '5000.00', 10);
    await generate();
    expect(await requestOf(inv)).toMatchObject({ status: 'PENDING', notice_status: 'BLOCKED' });
    const n = (await notified('negotiation.inclusion_pending')).filter((x) => x.message.includes('Empresa Y'));
    expect(n).toHaveLength(2); // agente e responsável
    expect(n[0].message).toContain('opôs-se a contacto por email');
    expect(await one(`SELECT count(*)::int AS n FROM outbox_messages WHERE dedup_key = $1`, [`inclusion-notice:${(await requestOf(inv)).id}`])).toEqual({ n: 0 });
  });

  it('repetir o job não cria outra pendência nem outro email', async () => {
    const r = await generate();
    expect(r).toMatchObject({ invoicesPending: 0, invoicesLinked: 0 });
    expect(Number((await one(`SELECT count(*) AS n FROM invoice_inclusion_requests WHERE invoice_id = $1`, [invoiceB])).n)).toBe(1);
  });

  it('guarda na base: ligar a factura ao processo com acordo activo é recusado (fora da inclusão)', async () => {
    const appUser = new Client({ host: env('DB_HOST', 'localhost'), port: Number(env('DB_PORT', '5432')), database: TEST_DB, user: env('DB_USER'), password: env('DB_PASSWORD') });
    await appUser.connect();
    try {
      await appUser.query('BEGIN');
      await appUser.query(`SELECT set_config('app.tenant_id', $1, true)`, [String(tenantId)]);
      await expect(appUser.query(`INSERT INTO process_invoices (process_id, invoice_id) VALUES ($1, $2)`, [ids.process, invoiceB])).rejects.toMatchObject({ code: '40001' });
    } finally {
      await appUser.query('ROLLBACK').catch(() => undefined);
      await appUser.end();
    }
  });

  it('o agente regista "sem resposta" com nota; pode reabrir e depois registar "aceita" (o responsável é avisado)', async () => {
    const req = await requestOf(invoiceB);
    await expect(runAs(ids.agent, () => uc.decide.execute(ids.negotiation, { requestIds: [req.id], decision: 'NO_RESPONSE', notes: 'sem canal' }, ids.agent))).rejects.toThrow(/Indique como falou/);
    await runAs(ids.agent, () => uc.decide.execute(ids.negotiation, { requestIds: [req.id], decision: 'NO_RESPONSE', channel: 'PHONE', notes: '3 chamadas sem atender (2, 4 e 6/12)' }, ids.agent));
    expect(await requestOf(invoiceB)).toMatchObject({ status: 'NO_RESPONSE', decided_by_id: ids.agent, decision_channel: 'PHONE' });
    // o job continua a deixá-la de fora
    expect(await generate()).toMatchObject({ invoicesLinked: 0, invoicesPending: 0 });
    // reabrir: volta a PENDING, sem decisão, e o prazo da escalada recomeça
    await runAs(ids.agent, () => uc.decide.execute(ids.negotiation, { requestIds: [req.id], decision: 'PENDING', notes: 'Cliente pediu para ligar amanhã' }, ids.agent));
    expect(await requestOf(invoiceB)).toMatchObject({ status: 'PENDING', decided_at: null, decided_by_id: null, escalated_at: null });

    await runAs(ids.agent, () => uc.decide.execute(ids.negotiation, { requestIds: [req.id], decision: 'ACCEPTED', channel: 'PHONE', notes: 'Cliente ligou e aceita incluir' }, ids.agent));
    expect(await requestOf(invoiceB)).toMatchObject({ status: 'ACCEPTED', decision_notes: 'Cliente ligou e aceita incluir' });
    expect((await notified('negotiation.inclusion_accepted')).map((n) => n.user_id)).toEqual([ids.creator]);
    const list = await runAs(ids.agent, () => uc.list.execute(ids.negotiation));
    expect(list.summary).toMatchObject({ ACCEPTED: 1 });
    expect(list.items[0]).toMatchObject({ invoiceReference: `INC-${U}-4`, decidedByName: 'Agente Carla' });
  });

  it('pendência sem decisão há 3 dias: a gestora do agente é avisada uma só vez', async () => {
    const invC = await overdueInvoice(ids.debtor, '7000.00', 5);
    await generate();
    await sql(`UPDATE invoice_inclusion_requests SET pending_since = now() - interval '4 days' WHERE invoice_id = $1`, [invC]);
    const first = await runAs(null, () => uc.escalate.execute());
    expect(first).toEqual({ escalated: 1, notified: 1 });
    const [n, ...others] = await notified('negotiation.inclusion_escalated');
    expect(others).toHaveLength(0);
    expect(n.user_id).toBe(ids.manager);
    expect(n.message).toContain('agente: Agente Carla');
    expect(await runAs(null, () => uc.escalate.execute())).toEqual({ escalated: 0, notified: 0 });
  });

  it('validação final: recusa incluir uma factura que o cliente não aceitou ou que entretanto foi paga', async () => {
    const pending = await one(`SELECT id, invoice_id FROM invoice_inclusion_requests WHERE status = 'PENDING' AND process_id = $1 AND tenant_id = app_tenant_id()`, [ids.process]);
    await expect(runAs(ids.creator, () => uc.balance.execute(ids.negotiation, [pending.id]))).rejects.toThrow(/ainda não aceitou/);
    await runAs(ids.agent, () => uc.decide.execute(ids.negotiation, { requestIds: [pending.id], decision: 'ACCEPTED', channel: 'IN_PERSON', notes: 'Aceitou na reunião' }, ids.agent));
    await sql(`UPDATE invoices SET invoice_state_id = (SELECT id FROM invoice_states WHERE code = 'PAID') WHERE id = $1`, [pending.invoice_id]);
    await expect(runAs(ids.creator, () => uc.balance.execute(ids.negotiation, [pending.id]))).rejects.toThrow(/já não está vencida por pagar \(estado PAID\)/);
    // paga: o job fecha a pendência (não fica a ocupar a lista)
    expect(await generate()).toMatchObject({ pendingReleased: 1 });
  });

  it('inclusão: renegociação com a factura aceite; o novo acordo soma-a, a factura entra no processo', async () => {
    const req = await requestOf(invoiceB);
    const bal = await runAs(ids.creator, () => uc.balance.execute(ids.negotiation, [req.id]));
    expect(bal).toMatchObject({ total: '150000.00', includedTotal: '20000.00', totalWithIncluded: '170000.00' });
    const d = today();
    const r = await runAs(ids.creator, () =>
      uc.renegotiate.execute(ids.negotiation, {
        discountAmount: '0.00', discountRate: '0', totalAmount: '170000.00', finalAmount: '170000.00', effectiveDate: d, startDate: d,
        endDate: plusDays(d, 60), isInstallment: false, isEqualInstallments: false, includeRequestIds: [req.id],
      }, ids.creator),
    );
    // proposta: o acordo actual mantém-se e a factura fica só reservada até o cliente confirmar
    expect(r).toMatchObject({ status: 'PENDING_CLIENT', debtAmount: '170000.00' });
    expect(await one(`SELECT status FROM negotiations WHERE id = $1`, [ids.negotiation])).toEqual({ status: 'ACTIVE' });
    expect(await requestOf(invoiceB)).toMatchObject({ status: 'ACCEPTED', included_in_negotiation_id: r.id });
    expect(await one(`SELECT in_process FROM invoices WHERE id = $1`, [invoiceB])).toEqual({ in_process: false });

    await clientConfirms(r.clientValidation, ids.debtor);
    expect(await one(`SELECT status FROM negotiations WHERE id = $1`, [r.id])).toEqual({ status: 'ACTIVE' });
    expect(await one(`SELECT status FROM negotiations WHERE id = $1`, [ids.negotiation])).toEqual({ status: 'RENEGOTIATED' });
    expect(await one(`SELECT debt_amount::text FROM negotiations WHERE id = $1`, [r.id])).toEqual({ debt_amount: '170000.00' });
    expect(await requestOf(invoiceB)).toMatchObject({ status: 'INCLUDED', included_in_negotiation_id: r.id });
    expect(await one(`SELECT in_process, (SELECT process_id FROM process_invoices WHERE invoice_id = $1) AS process FROM invoices WHERE id = $1`, [invoiceB])).toEqual({ in_process: true, process: ids.process });
    const listed = (await runAs(ids.agent, () => uc.uow.run(() => uc.invoices.list({ debtorId: ids.debtor, scope: { kind: 'ALL' }, page: 1, perPage: 50 })))).data.find((i: any) => i.id === invoiceB);
    expect(listed).toMatchObject({ processId: ids.process, outsideAgreement: null });
    ids.negotiation = r.id;
  });

  it('a mesma pendência não se inclui duas vezes', async () => {
    const req = await requestOf(invoiceB);
    await expect(runAs(ids.creator, () => uc.balance.execute(ids.negotiation, [req.id]))).rejects.toThrow(/ainda não aceitou \(estado INCLUDED\)|já foi associada/);
  });

  it('o acordo termina: as pendências abertas fecham e as facturas entram no processo pelo fluxo normal', async () => {
    const invD = await overdueInvoice(ids.debtor, '9000.00', 3);
    await generate();
    expect(await requestOf(invD)).toMatchObject({ status: 'PENDING' });
    await runAs(ids.creator, () => uc.cancel.execute(ids.negotiation, 'Cliente pediu para cancelar'));
    const r = await generate();
    expect(r.pendingReleased).toBeGreaterThanOrEqual(1);
    expect(await requestOf(invD)).toMatchObject({ status: 'RELEASED' });
    expect(await one(`SELECT in_process FROM invoices WHERE id = $1`, [invD])).toEqual({ in_process: true });
  });
});
