/**
 * Geração de processos em lotes, contra a base real (papel cobraqui_app, RLS ligado):
 * lotes com commit próprio, idempotência, duas execuções ao mesmo tempo, SKIP LOCKED e o lock de sessão dos jobs.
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
const BATCH = 100;
const DEBTORS = 40;
const OVERDUE = 1_234; // 13 lotes de 100 (o último com 34)

suite('Geração de processos em lotes (base real)', () => {
  let app: INestApplication;
  let owner: InstanceType<typeof Client>;
  let tenantId = 0;
  let generate: (opts?: { maxDurationMs?: number }) => Promise<Record<string, unknown>>;
  let runAs: <T>(fn: () => Promise<T>) => Promise<T>;
  let refSeq = 0;
  const U = Date.now().toString(36);

  /**
   * Corre como dono das tabelas (sem RLS), já com a empresa no contexto: os defaults tenant_id = app_tenant_id()
   * usam-na, e as contagens filtram por ela explicitamente.
   */
  async function asOwner(sql: string, params: unknown[] = []) {
    await owner.query('BEGIN');
    try {
      await owner.query(`SELECT set_config('app.tenant_id', $1, true)`, [String(tenantId)]);
      const r = await owner.query(sql, params);
      await owner.query('COMMIT');
      return r.rows;
    } catch (e) {
      await owner.query('ROLLBACK');
      throw e;
    }
  }

  /** cria `n` facturas vencidas (estado OVERDUE), espalhadas pelos devedores, com vencimentos diferentes */
  async function overdueInvoices(n: number, debtorIds: number[], dueOffsetDays = 30) {
    const start = refSeq;
    refSeq += n;
    await asOwner(
      `INSERT INTO invoices (reference_number, amount, issue_date, time_limit_days, due_date, debtor_id, currency_id, invoice_state_id, created_by_id)
       SELECT 'LOTE-${U}-' || g, 1000, current_date - ($4 + (g % 60)) - 30, 30, current_date - ($4 + (g % 60)), ($2::int[])[1 + (g % array_length($2::int[], 1))], 1,
              (SELECT id FROM invoice_states WHERE code = 'OVERDUE'), $3
         FROM generate_series($1::int, $1::int + $5::int - 1) g`,
      [start, debtorIds, creatorId, dueOffsetDays, n],
    );
  }

  const count = async (sql: string, params: unknown[] = []) => Number((await asOwner(sql, params))[0].n);
  let debtorIds: number[] = [];
  let creatorId = 0;

  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    process.env.DB_DATABASE = TEST_DB;
    process.env.LOG_LEVEL ??= 'error';
    process.env.PROCESS_GENERATION_BATCH_SIZE = String(BATCH);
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

    // empresa própria deste teste, com os dados iniciais de uma empresa nova
    tenantId = (await owner.query(`INSERT INTO tenants (name) VALUES ($1) RETURNING id`, [`Lotes ${U}`])).rows[0].id;
    const { TENANT_DEFAULTS_SQL } = await import('../../src/modules/platform/infrastructure/tenant-defaults.sql');
    await asOwner(TENANT_DEFAULTS_SQL);
    creatorId = (await asOwner(`INSERT INTO users (full_name, email, password_hash) VALUES ('Criador', $1, 'x') RETURNING id`, [`lotes-${U}@teste.ao`]))[0].id;
    const [org] = await asOwner(`INSERT INTO organizations (name, email, phone_number, address) VALUES ('Credor Lotes', $1, '900000000', 'Luanda') RETURNING id`, [`credor-${U}@teste.ao`]);
    debtorIds = (await asOwner(
      `INSERT INTO debtors (name, email, phone_number, address, organization_id, debtor_type_id)
       SELECT 'Devedor ' || g, 'dev' || g || '-${U}@teste.ao', '9' || lpad(g::text, 8, '0'), 'Luanda', $1, (SELECT min(id) FROM debtor_types WHERE tenant_id = app_tenant_id())
         FROM generate_series(1, $2::int) g RETURNING id`,
      [org.id, DEBTORS],
    )).map((r: { id: number }) => r.id);

    const { AppModule } = await import('../../src/app.module');
    const { GenerateCollectionProcessesUseCase } = await import('../../src/modules/processes/application/generate-collection-processes.use-case');
    const { RequestContext } = await import('../../src/shared/application/request-context');
    const ref = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = ref.createNestApplication({ logger: ['error'] });
    await app.init();
    const useCase = app.get(GenerateCollectionProcessesUseCase);
    runAs = (fn) => RequestContext.run({ requestId: `test:lotes:${U}`, tenantId }, fn);
    generate = (opts) => runAs(() => useCase.execute(opts) as unknown as Promise<Record<string, unknown>>);
  }, 180_000);

  afterAll(async () => {
    await app?.close();
    await owner?.end();
  });

  it('liga todas as facturas vencidas em lotes de N, as mais antigas primeiro, um processo por devedor', async () => {
    await overdueInvoices(OVERDUE, debtorIds);
    // fora do lote: ainda não venceu (data futura) e já está em processo
    await asOwner(
      `INSERT INTO invoices (reference_number, amount, issue_date, time_limit_days, due_date, debtor_id, currency_id, invoice_state_id, created_by_id, in_process)
       VALUES ($1, 1, current_date, 30, current_date + 10, $3, 1, (SELECT id FROM invoice_states WHERE code = 'OVERDUE'), $4, false),
              ($2, 1, current_date - 90, 30, current_date - 60, $3, 1, (SELECT id FROM invoice_states WHERE code = 'OVERDUE'), $4, true)`,
      [`FUT-${U}`, `JA-${U}`, debtorIds[0], creatorId],
    );

    const r = await generate();
    expect(r).toMatchObject({ batches: 13, invoicesLinked: OVERDUE, processesCreated: DEBTORS, hasMore: false, stoppedBy: 'DONE' });
    expect(await count(`SELECT count(*) AS n FROM invoices WHERE reference_number LIKE 'LOTE-${U}-%' AND NOT in_process`)).toBe(0);
    expect(await count(`SELECT count(*) AS n FROM process_invoices pi JOIN invoices i ON i.id = pi.invoice_id WHERE i.reference_number LIKE 'LOTE-${U}-%'`)).toBe(OVERDUE);
    expect(await count(`SELECT count(*) AS n FROM processes WHERE closed_at IS NULL AND tenant_id = app_tenant_id()`)).toBe(DEBTORS);
    expect(await count(`SELECT count(*) AS n FROM invoices WHERE reference_number = $1 AND in_process`, [`FUT-${U}`])).toBe(0);
    // uma auditoria por lote com facturas ligadas
    expect(await count(`SELECT count(*) AS n FROM audit_logs WHERE action = 'COLLECTION_PROCESSES_GENERATED' AND tenant_id = app_tenant_id()`)).toBe(13);
  });

  it('repetir não faz nada (idempotente): um lote vazio', async () => {
    expect(await generate()).toMatchObject({ batches: 1, invoicesLinked: 0, processesCreated: 0, hasMore: false });
  });

  it('facturas novas de devedores com processo aberto entram nesse processo (não criam outro)', async () => {
    await overdueInvoices(150, debtorIds);
    expect(await generate()).toMatchObject({ batches: 2, invoicesLinked: 150, processesCreated: 0 });
    expect(await count(`SELECT count(*) AS n FROM processes WHERE closed_at IS NULL AND tenant_id = app_tenant_id()`)).toBe(DEBTORS);
  });

  it('duas execuções ao mesmo tempo dividem o trabalho sem repetir nem bloquear (SKIP LOCKED)', async () => {
    await overdueInvoices(900, debtorIds);
    const [a, b] = await Promise.all([generate(), generate()]);
    expect(Number(a.invoicesLinked) + Number(b.invoicesLinked)).toBe(900);
    expect(await count(`SELECT count(*) AS n FROM invoices WHERE reference_number LIKE 'LOTE-${U}-%' AND NOT in_process`)).toBe(0);
    expect(await count(`SELECT count(*) AS n FROM (SELECT invoice_id FROM process_invoices GROUP BY invoice_id HAVING count(*) > 1) d`)).toBe(0);
  });

  it('uma factura que outra transacção tem presa fica para depois, sem fazer esperar o lote', async () => {
    await overdueInvoices(5, debtorIds);
    const locker = new Client({
      host: env('DB_HOST', 'localhost'), port: Number(env('DB_PORT', '5432')), database: TEST_DB,
      user: env('DB_MIGRATION_USER', env('DB_USER')), password: env('DB_MIGRATION_PASSWORD', env('DB_PASSWORD')),
    });
    await locker.connect();
    try {
      await locker.query('BEGIN');
      const [held] = (await locker.query(
        `SELECT id FROM invoices WHERE tenant_id = $1 AND NOT in_process AND reference_number LIKE 'LOTE-${U}-%' ORDER BY id LIMIT 1 FOR UPDATE`,
        [tenantId],
      )).rows;
      const started = Date.now();
      expect(await generate()).toMatchObject({ invoicesLinked: 4 });
      expect(Date.now() - started).toBeLessThan(3_000); // não esperou pelo lock (lock_timeout é 5 s)
      await locker.query('COMMIT');
      expect(await count('SELECT count(*) AS n FROM invoices WHERE id = $1 AND NOT in_process', [held.id])).toBe(1);
    } finally {
      await locker.end();
    }
    expect(await generate()).toMatchObject({ invoicesLinked: 1 });
  });

  it('uma factura com ligação "presa" (dados inconsistentes) não bloqueia a fila: fica de fora e o resto avança', async () => {
    // BATCH facturas, todas as mais antigas, com ligação a um processo mas in_process = false
    await overdueInvoices(BATCH, debtorIds, 400);
    await asOwner(
      `INSERT INTO process_invoices (process_id, invoice_id)
       SELECT p.id, i.id FROM invoices i JOIN processes p ON p.debtor_id = i.debtor_id AND p.closed_at IS NULL
        WHERE NOT i.in_process AND i.reference_number LIKE 'LOTE-${U}-%'`,
    );
    await overdueInvoices(30, debtorIds);
    expect(await generate()).toMatchObject({ invoicesLinked: 30, stoppedBy: 'DONE' });
  });

  it('lock de sessão dos jobs: exclusivo por chave enquanto o trabalho corre, livre no fim', async () => {
    const { DistributedLock } = await import('../../src/shared/application/distributed-lock.port');
    const lock = app.get(DistributedLock);
    const key = `test:lotes:${U}`;
    let inner: { acquired: boolean } | undefined;
    const outer = await lock.tryWithSessionLock(key, async () => {
      inner = await lock.tryWithSessionLock(key, async () => 'não devia correr');
      // a forma por transacção usa a mesma chave: também fica de fora
      expect((await lock.tryWithLock(key, async () => 1)).acquired).toBe(false);
      return 'ok';
    });
    expect(outer).toEqual({ acquired: true, result: 'ok' });
    expect(inner).toEqual({ acquired: false });
    expect(await lock.tryWithSessionLock(key, async () => 2)).toEqual({ acquired: true, result: 2 });
  });
});
