/**
 * Eliminar pagamentos (base real, papel cobraqui_app, RLS ligado):
 * quem registou elimina o seu pagamento PENDENTE (engano); confirmado, anulado ou estornado nunca se elimina —
 * nem pela aplicação nem por SQL directo (trigger trg_payments_delete_guard).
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
suite('Eliminar pagamentos pendentes (base real)', () => {
  let app: INestApplication;
  let owner: InstanceType<typeof Client>;
  let tenantId = 0;
  const U = Date.now().toString(36);
  const ids = { agent: 0, manager: 0, org: 0, method: 0, currency: 0 };
  let uc: Record<string, any> = {};
  let runAs: <T>(userId: number | null, fn: () => Promise<T>) => Promise<T>;
  let negotiationId = 0;
  let seq = 0;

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
  const notified = (type: string) =>
    sql(`SELECT (item->>'userId')::int AS user_id, item->>'message' AS message
           FROM outbox_messages m, jsonb_array_elements(m.payload->'items') item
          WHERE m.type = 'notification.requested' AND m.tenant_id = app_tenant_id() AND item->>'type' = $1`, [type]);
  const who = (id: number, isManager = false): any => ({ id, email: `u${id}@teste.ao`, tenantId, roleId: null, organizationId: null, isManager, permissions: [] });
  const agent = () => who(ids.agent);
  const manager = () => who(ids.manager, true);

  const register = (reference = `REF-${U}-${++seq}`) =>
    runAs(ids.agent, () =>
      uc.uow.run(() => uc.register.execute(
        {
          negotiationId, receiver: 'AGENCY', amount: '1000.00', currencyId: ids.currency, paymentMethodId: ids.method, paidOn: today(), reference,
          proof: { originalName: 'comprovativo.pdf', mimeType: 'application/pdf', size: 8, buffer: Buffer.from('%PDF-1.4') },
        },
        ids.agent,
      )),
    );
  const row = (id: string) => one(`SELECT id, status, proof_path FROM payments WHERE id = $1`, [id]);

  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    process.env.DB_DATABASE = TEST_DB;
    process.env.LOG_LEVEL ??= 'error';
    process.env.PROCESS_GENERATION_PAUSE_MS = '0';
    owner = new Client({
      host: env('DB_HOST', 'localhost'), port: Number(env('DB_PORT', '5432')), database: TEST_DB,
      user: env('DB_MIGRATION_USER', env('DB_USER')), password: env('DB_MIGRATION_PASSWORD', env('DB_PASSWORD')),
    });
    await owner.connect();
    const { default: ds } = await import('../../src/infrastructure/database/data-source');
    await ds.initialize();
    await ds.runMigrations();
    await ds.destroy();

    tenantId = (await owner.query(`INSERT INTO tenants (name) VALUES ($1) RETURNING id`, [`Pagamentos ${U}`])).rows[0].id;
    const { TENANT_DEFAULTS_SQL } = await import('../../src/modules/platform/infrastructure/tenant-defaults.sql');
    await sql(TENANT_DEFAULTS_SQL);
    const user = async (name: string, role: string) =>
      (await one(`INSERT INTO users (full_name, email, password_hash, role_id) VALUES ($1, $2, 'x', (SELECT id FROM roles WHERE slug = $3 AND tenant_id = app_tenant_id())) RETURNING id`,
        [name, `${name.toLowerCase().replace(/\W/g, '')}-${U}@teste.ao`, role])).id;
    ids.agent = await user('Agente Rui', 'agente_role');
    ids.manager = await user('Gestora Eva', 'gestor_role');
    await sql(`INSERT INTO wallet_agents (agent_id, manager_id) VALUES ($1, $2)`, [ids.agent, ids.manager]);
    ids.org = (await one(`INSERT INTO organizations (name, email, phone_number, address) VALUES ('Credor', $1, $2, 'Luanda') RETURNING id`,
      [`credor-${U}@teste.ao`, `92${String(Date.now() % 10_000_000).padStart(7, '0')}`])).id;
    ids.method = (await one(`SELECT min(id) AS id FROM payment_methods WHERE tenant_id = app_tenant_id()`)).id;
    ids.currency = (await one(`SELECT id FROM currencies WHERE code = 'AOA'`)).id;

    const { AppModule } = await import('../../src/app.module');
    const { RequestContext } = await import('../../src/shared/application/request-context');
    const imp = (p: string) => import(`../../src/modules/${p}`);
    const ref = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = ref.createNestApplication({ logger: ['error'] });
    await app.init();
    const decisions = await imp('payments/application/payment-decision.use-cases');
    uc = {
      generate: app.get((await imp('processes/application/generate-collection-processes.use-case')).GenerateCollectionProcessesUseCase),
      create: app.get((await imp('negotiations/application/create-negotiation.use-case')).CreateNegotiationUseCase),
      register: app.get((await imp('payments/application/register-payment.use-case')).RegisterPaymentUseCase),
      confirm: app.get(decisions.ConfirmPaymentUseCase),
      cancel: app.get(decisions.CancelPaymentUseCase),
      remove: app.get(decisions.DeletePaymentUseCase),
      storage: app.get((await import('../../src/shared/application/file-storage.port')).FileStorage),
      uow: app.get((await import('../../src/shared/application/unit-of-work.port')).UnitOfWork),
    };
    runAs = (userId, fn) => RequestContext.run({ requestId: `test:pay:${U}`, tenantId, ...(userId ? { userId } : {}) } as never, fn);

    // devedor com factura vencida → processo → acordo (à espera do cliente: já aceita pagamentos)
    const debtorId = (await one(
      `INSERT INTO debtors (name, email, phone_number, address, organization_id, debtor_type_id)
       VALUES ('Cliente P', $1, $2, 'Luanda', $3, (SELECT min(id) FROM debtor_types WHERE tenant_id = app_tenant_id())) RETURNING id`,
      [`cliente-p-${U}@teste.ao`, `94${String(Date.now() % 10_000_000).padStart(7, '0')}`, ids.org],
    )).id;
    await sql(
      `INSERT INTO invoices (reference_number, amount, issue_date, time_limit_days, due_date, debtor_id, currency_id, invoice_state_id, created_by_id)
       VALUES ($1, '50000.00', current_date - 70, 30, current_date - 40, $2, $3, (SELECT id FROM invoice_states WHERE code = 'OVERDUE'), $4)`,
      [`PAG-${U}`, debtorId, ids.currency, ids.agent],
    );
    await runAs(null, () => uc.generate.execute());
    const processId = (await one(`SELECT id FROM processes WHERE debtor_id = $1 AND closed_at IS NULL`, [debtorId])).id;
    await sql(`INSERT INTO process_assignments (process_id, user_id) VALUES ($1, $2)`, [processId, ids.agent]);
    const d = today();
    const neg = await runAs(ids.agent, () => uc.create.execute({
      debtAmount: '50000.00', discountAmount: '0.00', discountRate: '0', totalAmount: '50000.00', finalAmount: '50000.00', effectiveDate: d, startDate: d,
      endDate: plusDays(d, 30), isInstallment: false, isEqualInstallments: false, processIds: [processId],
    }, ids.agent));
    negotiationId = neg.id;
  }, 180_000);

  afterAll(async () => {
    await app?.close();
    await owner?.end();
  });

  it('quem registou elimina o pendente: a linha e o comprovativo desaparecem, fica a auditoria e a gestora é avisada', async () => {
    const reference = `REF-${U}-ERRADA`;
    const { id } = await register(reference);
    const { proof_path } = await row(id);
    expect(await runAs(ids.agent, () => uc.storage.exists(proof_path))).toBe(true);

    // a gestora não elimina o pagamento de outra pessoa (para isso há "Anular")
    await expect(runAs(ids.manager, () => uc.remove.execute(manager(), id, 'Não é meu'))).rejects.toThrow(/Só quem registou/);

    await runAs(ids.agent, () => uc.remove.execute(agent(), id, 'Valor errado no registo'));
    expect(await row(id)).toBeUndefined();
    expect(await runAs(ids.agent, () => uc.storage.exists(proof_path))).toBe(false);

    const audit = await one(`SELECT actor_id, payload FROM audit_logs WHERE action = 'PAYMENT_DELETED' AND entity_id = $1`, [id]);
    expect(audit.actor_id).toBe(ids.agent);
    expect(audit.payload).toMatchObject({ reason: 'Valor errado no registo', amount: '1000.00', reference, negotiationId });
    expect(await notified('payment.deleted')).toEqual([expect.objectContaining({ user_id: ids.manager, message: expect.stringContaining('Valor errado no registo') })]);

    // a referência fica livre para o registo correcto
    await expect(register(reference)).resolves.toMatchObject({ id: expect.any(String) });
  });

  it('confirmado não se elimina: nem pela aplicação nem por SQL directo', async () => {
    const { id } = await register();
    await runAs(ids.manager, () => uc.confirm.execute(manager(), id));
    expect((await row(id)).status).toBe('CONFIRMED');
    await expect(runAs(ids.agent, () => uc.remove.execute(agent(), id, 'Quero apagar'))).rejects.toThrow(/já foi confirmado.*estorno/);
    await expect(sql(`DELETE FROM payments WHERE id = $1`, [id])).rejects.toThrow(/só se eliminam pagamentos pendentes/);
    expect((await row(id)).status).toBe('CONFIRMED');
  });

  it('anulado fica no histórico: não se elimina', async () => {
    const { id } = await register();
    await runAs(ids.manager, () => uc.cancel.execute(manager(), id, 'Comprovativo ilegível'));
    await expect(runAs(ids.agent, () => uc.remove.execute(agent(), id, 'Quero apagar'))).rejects.toThrow(/já foi anulado/);
    await expect(sql(`DELETE FROM payments WHERE id = $1`, [id])).rejects.toThrow(/só se eliminam pagamentos pendentes/);
  });
});
