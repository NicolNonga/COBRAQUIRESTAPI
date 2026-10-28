/**
 * Validação dos acordos pelo cliente, ponta a ponta (base real, papel cobraqui_app, RLS ligado):
 * nenhum acordo entra em vigor sem o cliente. Link por email (código só em hash, 2.º factor, uso único, validade),
 * "não reconheço", reenvio, bloqueio por tentativas, expiração, renegociação (o anterior mantém-se até confirmar),
 * aceitação por pagamento e empresa suspensa.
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
suite('Validação dos acordos pelo cliente (base real)', () => {
  let app: INestApplication;
  let owner: InstanceType<typeof Client>;
  let tenantId = 0;
  const U = Date.now().toString(36);
  const ids = { agent: 0, manager: 0, org: 0 };
  let uc: Record<string, any> = {};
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
  const neg = (id: number) => one(`SELECT status, client_confirmation_via AS via, client_rejection_reason AS reason, version FROM negotiations WHERE id = $1`, [id]);
  const link = (negId: number) => one(`SELECT * FROM negotiation_client_links WHERE negotiation_id = $1 ORDER BY id DESC LIMIT 1`, [negId]);
  const notified = (type: string) =>
    sql(`SELECT (item->>'userId')::int AS user_id, item->>'message' AS message
           FROM outbox_messages m, jsonb_array_elements(m.payload->'items') item
          WHERE m.type = 'notification.requested' AND m.tenant_id = app_tenant_id() AND item->>'type' = $1 ORDER BY m.created_at`, [type]);
  let runAs: <T>(userId: number | null, fn: () => Promise<T>) => Promise<T>;
  const evidence = { ip: '198.51.100.7', userAgent: 'Mozilla/5.0 (teste)' };

  /** devedor novo com uma factura vencida → processo (sem NIF: o 2.º factor é o telefone) */
  async function newCase(amount: string, opts: { email?: string | null; nif?: string | null } = {}) {
    seq++;
    const tel = `93${String(phone++).padStart(7, '0')}`;
    const debtorId = (await one(
      `INSERT INTO debtors (name, email, phone_number, nif, address, organization_id, debtor_type_id)
       VALUES ($1, $2, $3, $4, 'Luanda', $5, (SELECT min(id) FROM debtor_types WHERE tenant_id = app_tenant_id())) RETURNING id`,
      [`Cliente ${seq}`, opts.email === undefined ? `cliente-${seq}-${U}@teste.ao` : opts.email, tel, opts.nif ?? null, ids.org],
    )).id;
    await sql(
      `INSERT INTO invoices (reference_number, amount, issue_date, time_limit_days, due_date, debtor_id, currency_id, invoice_state_id, created_by_id)
       VALUES ($1, $2, current_date - 70, 30, current_date - 40, $3, 1, (SELECT id FROM invoice_states WHERE code = 'OVERDUE'), $4)`,
      [`VAL-${U}-${seq}`, amount, debtorId, ids.agent],
    );
    await runAs(null, () => uc.generate.execute());
    const processId = (await one(`SELECT id FROM processes WHERE debtor_id = $1 AND closed_at IS NULL`, [debtorId])).id;
    await sql(`INSERT INTO process_assignments (process_id, user_id) VALUES ($1, $2)`, [processId, ids.agent]);
    return { debtorId, processId, factor: opts.nif ? opts.nif.replace(/\D/g, '').slice(0, 4) : tel.slice(-4) };
  }

  const proposal = (amount: string, processId: number, extra: Record<string, unknown> = {}) => {
    const d = today();
    return {
      debtAmount: amount, discountAmount: '0.00', discountRate: '0', totalAmount: amount, finalAmount: amount, effectiveDate: d, startDate: d,
      endDate: plusDays(d, 30), isInstallment: false, isEqualInstallments: false, processIds: [processId], ...extra,
    };
  };
  /** código de 6 dígitos de cada link (fora de produção vem na resposta; ao cliente vai no email) */
  const pins = new Map<string, string>();
  const remember = <T extends { clientValidation?: { code?: string; pin?: string } | null }>(x: T): T => {
    if (x?.clientValidation?.code) pins.set(x.clientValidation.code, x.clientValidation.pin as string);
    return x;
  };
  const create = (amount: string, processId: number) => runAs(ids.agent, () => uc.create.execute(proposal(amount, processId), ids.agent)).then(remember);
  const decide = (code: string, factor: string, decision: string, notes?: string) => uc.public.decide(code, { factor, pin: pins.get(code), decision, notes }, evidence);

  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    process.env.DB_DATABASE = TEST_DB;
    process.env.LOG_LEVEL ??= 'error';
    process.env.PROCESS_GENERATION_PAUSE_MS = '0';
    process.env.CLIENT_PORTAL_URL = 'https://portal.teste.ao/acordo';
    owner = new Client({
      host: env('DB_HOST', 'localhost'), port: Number(env('DB_PORT', '5432')), database: TEST_DB,
      user: env('DB_MIGRATION_USER', env('DB_USER')), password: env('DB_MIGRATION_PASSWORD', env('DB_PASSWORD')),
    });
    await owner.connect();
    const { default: ds } = await import('../../src/infrastructure/database/data-source');
    await ds.initialize();
    await ds.runMigrations();
    await ds.destroy();

    tenantId = (await owner.query(`INSERT INTO tenants (name) VALUES ($1) RETURNING id`, [`Validação ${U}`])).rows[0].id;
    const { TENANT_DEFAULTS_SQL } = await import('../../src/modules/platform/infrastructure/tenant-defaults.sql');
    await sql(TENANT_DEFAULTS_SQL);
    const user = async (name: string, role: string) =>
      (await one(`INSERT INTO users (full_name, email, password_hash, role_id) VALUES ($1, $2, 'x', (SELECT id FROM roles WHERE slug = $3 AND tenant_id = app_tenant_id())) RETURNING id`,
        [name, `${name.toLowerCase().replace(/\W/g, '')}-${U}@teste.ao`, role])).id;
    ids.agent = await user('Agente Carla', 'agente_role');
    ids.manager = await user('Gestora Ana', 'gestor_role');
    await sql(`INSERT INTO wallet_agents (agent_id, manager_id) VALUES ($1, $2)`, [ids.agent, ids.manager]);
    ids.org = (await one(`INSERT INTO organizations (name, email, phone_number, address) VALUES ('Credor', $1, $2, 'Luanda') RETURNING id`,
      [`credor-${U}@teste.ao`, `91${String(Date.now() % 10_000_000).padStart(7, '0')}`])).id;

    const { AppModule } = await import('../../src/app.module');
    const { RequestContext } = await import('../../src/shared/application/request-context');
    const imp = (p: string) => import(`../../src/modules/${p}`);
    const ref = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = ref.createNestApplication({ logger: ['error'] });
    await app.init();
    uc = {
      generate: app.get((await imp('processes/application/generate-collection-processes.use-case')).GenerateCollectionProcessesUseCase),
      create: app.get((await imp('negotiations/application/create-negotiation.use-case')).CreateNegotiationUseCase),
      renegotiate: app.get((await imp('negotiations/application/renegotiate.use-case')).RenegotiateUseCase),
      cancel: app.get((await imp('negotiations/application/cancel-negotiation.use-case')).CancelNegotiationUseCase),
      public: app.get((await imp('negotiations/application/public-agreement.use-case')).PublicAgreementUseCase),
      status: app.get((await imp('negotiations/application/client-validation.use-cases')).ClientValidationStatusUseCase),
      resend: app.get((await imp('negotiations/application/client-validation.use-cases')).ResendClientValidationUseCase),
      expire: app.get((await imp('negotiations/application/client-validation.use-cases')).ExpireClientValidationsUseCase),
      acceptance: app.get((await import('../../src/shared/application/client-acceptance.port')).ClientAcceptance),
    };
    runAs = (userId, fn) => RequestContext.run({ requestId: `test:val:${U}`, tenantId, ...(userId ? { userId } : {}) } as never, fn);
  }, 180_000);

  afterAll(async () => {
    await app?.close();
    await owner?.end();
  });

  let main: { negId: number; code: string; debtorId: number; processId: number; factor: string };

  it('um acordo novo nunca entra logo em vigor: fica à espera do cliente e reserva os processos', async () => {
    const c = await newCase('100000.00');
    const r = await create('100000.00', c.processId);
    expect(r.status).toBe('PENDING_CLIENT');
    expect(r.clientValidation).toMatchObject({ delivery: 'QUEUED', sentTo: expect.stringMatching(/^c\*+@teste\.ao$/) });
    expect(r.clientValidation.code).toMatch(/^[0-9A-Z]{5}-[0-9A-Z]{5}$/);
    main = { negId: r.id, code: r.clientValidation.code, ...c };
    // o processo fica reservado: não se cria outro acordo para ele
    await expect(create('100000.00', c.processId)).rejects.toThrow(/acordo activo/);
    // na base só existe o hash do código
    const l = await link(r.id);
    expect(l.code_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(l)).not.toContain(r.clientValidation.code.replace('-', ''));
  });

  it('o email vai pela outbox, cifrado (leva o código), com o endereço oficial e os avisos de segurança', async () => {
    const l = await link(main.negId);
    const m = await one(`SELECT type, encrypted, payload FROM outbox_messages WHERE dedup_key = $1`, [l.outbox_dedup_key]);
    expect(m).toMatchObject({ type: 'debtor.email.send', encrypted: true });
    expect(JSON.stringify(m.payload)).not.toContain(main.code); // cifrado em repouso
  });

  it('antes do 2.º factor a página só diz o que pede: sem valores nem nome', async () => {
    const s = await uc.public.summary(main.code.toLowerCase().replace('-', ' '));
    expect(s).toMatchObject({ state: 'OPEN', kind: 'NEW', factor: 'PHONE', agreementCode: `ACD-${String(main.negId).padStart(5, '0')}` });
    expect(s).not.toHaveProperty('finalAmount');
    expect(s).not.toHaveProperty('debtorName');
    await expect(uc.public.summary('AAAAA-AAAAA')).rejects.toThrow(/Link inválido/);
  });

  it('2.º factor errado: recusa e a tentativa fica gravada; certo: mostra os detalhes', async () => {
    await expect(uc.public.view(main.code, '0000')).rejects.toThrow(/Restam 4 tentativa/);
    expect((await link(main.negId)).failed_attempts).toBe(1);
    const d = await uc.public.view(main.code, main.factor, pins.get(main.code));
    expect(d).toMatchObject({ state: 'OPEN', finalAmount: '100000.00', debtorName: `Cliente 1`, agentName: 'Agente Carla' });
    expect(d.invoices[0].reference).toBe(`VAL-${U}-1`);
  });

  it('código de confirmação do email: os 4 dígitos certos sem o código não chegam (e não se diz qual falhou)', async () => {
    const c = await newCase('2500.00', { nif: '500000088' });
    expect(c.factor).toBe('5000'); // primeiros 4 dígitos, da esquerda para a direita
    const r = await create('2500.00', c.processId);
    const code = r.clientValidation.code;
    expect(r.clientValidation.pin).toMatch(/^\d{6}$/);
    expect(await uc.public.summary(code)).toMatchObject({ factor: 'NIF', requiresPin: true });
    await expect(uc.public.view(code, c.factor)).rejects.toThrow(/O código de confirmação ou os primeiros 4 dígitos do NIF\/BI não estão correctos/);
    await expect(uc.public.view(code, '0088', pins.get(code))).rejects.toThrow(/não estão correctos/); // os últimos 4 já não servem
    const wrongPin = String((Number(pins.get(code)) + 1) % 1_000_000).padStart(6, '0');
    await expect(uc.public.view(code, c.factor, wrongPin)).rejects.toThrow(/Restam 2 tentativa/);
    await expect(uc.public.view(code, c.factor, pins.get(code))).resolves.toMatchObject({ state: 'OPEN', finalAmount: '2500.00' });
    expect((await link(r.id)).pin_hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('o cliente confirma: entra em vigor, com a prova (IP, navegador, via) e o link deixa de servir', async () => {
    const r = await decide(main.code, main.factor, 'CONFIRM');
    expect(r).toMatchObject({ state: 'USED', decision: 'CONFIRM' });
    expect(await neg(main.negId)).toMatchObject({ status: 'ACTIVE', via: 'LINK' });
    expect(await link(main.negId)).toMatchObject({ status: 'USED', decision: 'CONFIRMED', decision_ip: '198.51.100.7', second_factor: 'PHONE' });
    await expect(decide(main.code, main.factor, 'CONFIRM')).rejects.toThrow(/já foi registada/);
    expect((await notified('negotiation.client_confirmed')).map((n) => n.user_id)).toEqual([ids.agent]);
  });

  it('"não reconheço este acordo": recusado, processos libertados, alerta ao criador e à gestora', async () => {
    const c = await newCase('5000.00');
    const r = await create('5000.00', c.processId);
    await decide(r.clientValidation.code, c.factor, 'NOT_RECOGNIZED', 'Nunca falei com ninguém');
    expect(await neg(r.id)).toMatchObject({ status: 'REJECTED_BY_CLIENT', reason: 'NOT_RECOGNIZED' });
    expect(await one(`SELECT count(*)::int AS n FROM negotiation_processes WHERE negotiation_id = $1 AND is_active`, [r.id])).toEqual({ n: 0 });
    const alerts = await notified('negotiation.client_not_recognized');
    expect(alerts.map((a) => a.user_id).sort()).toEqual([ids.agent, ids.manager].sort());
    expect(alerts[0].message).toContain('Nunca falei com ninguém');
  });

  it('"não recebi": reenviar gera link novo e o anterior deixa de valer; no máximo 3 envios por dia', async () => {
    const c = await newCase('6000.00');
    const r = await create('6000.00', c.processId);
    const again = await runAs(ids.agent, () => uc.resend.execute(r.id, ids.agent));
    expect(again.code).not.toBe(r.clientValidation.code);
    expect(again.pin).toMatch(/^\d{6}$/);
    expect((await uc.public.summary(r.clientValidation.code)).state).toBe('REPLACED');
    expect((await uc.public.summary(again.code)).state).toBe('OPEN');
    await runAs(ids.agent, () => uc.resend.execute(r.id, ids.agent));
    await expect(runAs(ids.agent, () => uc.resend.execute(r.id, ids.agent))).rejects.toThrow(/3 envios nas últimas 24 horas/);
    const st = await runAs(ids.agent, () => uc.status.execute(r.id));
    expect(st).toMatchObject({ status: 'PENDING_CLIENT', sendsLeft: 0 });
    expect(st.links).toHaveLength(3);
    expect(st.links[0]).toMatchObject({ status: 'ACTIVE', delivery: 'QUEUED', outboxStatus: 'PENDING' });
    expect(st.links[0].sentTo).toMatch(/\*/);
    expect(st.links[0]).not.toHaveProperty('pinHash'); // o hash do código nunca sai da API
  });

  it('5 tentativas erradas bloqueiam o link e avisam o agente', async () => {
    const c = await newCase('7000.00');
    const r = await create('7000.00', c.processId);
    for (let i = 0; i < 4; i++) await expect(uc.public.view(r.clientValidation.code, '0000')).rejects.toThrow(/Restam/);
    await expect(uc.public.view(r.clientValidation.code, '0000')).rejects.toThrow(/bloqueado/);
    expect((await uc.public.summary(r.clientValidation.code)).state).toBe('LOCKED');
    await expect(decide(r.clientValidation.code, c.factor, 'CONFIRM')).rejects.toThrow(/bloqueado/);
    expect((await notified('negotiation.client_link_locked')).length).toBe(1);
  });

  it('sem resposta dentro do prazo: expira, os processos voltam à cobrança normal', async () => {
    const c = await newCase('8000.00');
    const r = await create('8000.00', c.processId);
    await sql(`UPDATE negotiations SET client_validation_expires_at = now() - interval '1 minute' WHERE id = $1`, [r.id]);
    expect(await runAs(null, () => uc.expire.execute())).toBe(1);
    expect(await neg(r.id)).toMatchObject({ status: 'EXPIRED' });
    expect((await uc.public.summary(r.clientValidation.code)).state).toBe('CLOSED');
    expect(await one(`SELECT count(*)::int AS n FROM negotiation_processes WHERE negotiation_id = $1 AND is_active`, [r.id])).toEqual({ n: 0 });
    // processo livre: pode ter um acordo novo
    expect((await create('8000.00', c.processId)).status).toBe('PENDING_CLIENT');
  });

  it('cliente sem email: não sai email, o agente é avisado; um pagamento confirmado conta como aceitação', async () => {
    const c = await newCase('9000.00', { email: '' });
    const r = await create('9000.00', c.processId);
    expect(r.clientValidation.delivery).toBe('NO_EMAIL');
    expect((await notified('negotiation.client_validation_unreachable')).length).toBeGreaterThanOrEqual(1);
    await runAs(ids.manager, async () => {
      const { UnitOfWork } = await import('../../src/shared/application/unit-of-work.port');
      await app.get(UnitOfWork).run(() => uc.acceptance.acceptByPayment(r.id, ids.manager));
    });
    expect(await neg(r.id)).toMatchObject({ status: 'ACTIVE', via: 'PAYMENT' });
  });

  it('renegociação: o acordo actual mantém-se até o cliente aceitar; recusar deixa tudo como estava', async () => {
    const d = today();
    const reneg = (amount: string) => ({
      discountAmount: '0.00', discountRate: '0', totalAmount: amount, finalAmount: amount, effectiveDate: d, startDate: d, endDate: plusDays(d, 45),
      isInstallment: false, isEqualInstallments: false,
    });
    const p1 = remember(await runAs(ids.agent, () => uc.renegotiate.execute(main.negId, reneg('100000.00'), ids.agent)));
    expect(p1.status).toBe('PENDING_CLIENT');
    expect(await neg(main.negId)).toMatchObject({ status: 'ACTIVE' });
    // uma proposta de cada vez
    await expect(runAs(ids.agent, () => uc.renegotiate.execute(main.negId, reneg('100000.00'), ids.agent))).rejects.toThrow(/proposta de alteração/);
    const s = await uc.public.summary(p1.clientValidation.code);
    expect(s).toMatchObject({ kind: 'RENEGOTIATION', previousAgreementCode: `ACD-${String(main.negId).padStart(5, '0')}` });

    await decide(p1.clientValidation.code, main.factor, 'DECLINE', 'Prefiro manter o acordo');
    expect(await neg(p1.id)).toMatchObject({ status: 'REJECTED_BY_CLIENT', reason: 'DECLINED' });
    expect(await neg(main.negId)).toMatchObject({ status: 'ACTIVE' });
    expect(await one(`SELECT count(*)::int AS n FROM negotiation_processes WHERE negotiation_id = $1 AND is_active`, [main.negId])).toEqual({ n: 1 });

    // nova proposta (a recusada já não bloqueia) e o cliente aceita: só agora o anterior passa a Renegociado
    const p2 = remember(await runAs(ids.agent, () => uc.renegotiate.execute(main.negId, reneg('100000.00'), ids.agent)));
    await decide(p2.clientValidation.code, main.factor, 'CONFIRM');
    expect(await neg(p2.id)).toMatchObject({ status: 'ACTIVE' });
    expect(await neg(main.negId)).toMatchObject({ status: 'RENEGOTIATED' });
    expect(await one(`SELECT negotiation_id FROM negotiation_processes WHERE process_id = $1 AND is_active`, [main.processId])).toEqual({ negotiation_id: p2.id });
  });

  it('as condições mudaram depois do envio: o link fecha', async () => {
    const c = await newCase('4000.00');
    const r = await create('4000.00', c.processId);
    await sql(`UPDATE negotiations SET version = version + 1 WHERE id = $1`, [r.id]);
    expect((await uc.public.summary(r.clientValidation.code)).state).toBe('CLOSED');
    await expect(decide(r.clientValidation.code, c.factor, 'CONFIRM')).rejects.toThrow(/já não é válido/);
  });

  it('empresa suspensa: os links dela deixam de responder', async () => {
    const c = await newCase('3000.00');
    const r = await create('3000.00', c.processId);
    await owner.query(`UPDATE tenants SET status = 'SUSPENDED' WHERE id = $1`, [tenantId]);
    try {
      await expect(uc.public.summary(r.clientValidation.code)).rejects.toThrow(/Link inválido/);
    } finally {
      await owner.query(`UPDATE tenants SET status = 'ACTIVE' WHERE id = $1`, [tenantId]);
    }
  });
});
