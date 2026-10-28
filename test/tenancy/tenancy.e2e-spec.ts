/**
 * Isolamento entre empresas, ponta a ponta: a API real (AppModule), a ligar-se à base com os papéis de produção
 * (cobraqui_app e cobraqui_platform). Protege o que foi feito no multi-empresa contra alterações futuras.
 *
 * Só corre numa base de teste:  TENANCY_TEST_DB=cobra_aqui_test npm run test:tenancy
 * Preparar uma vez (ver docs/MULTI-TENANT.md §16): criar a base, correr as migrações e o db-roles.sql nela.
 * As migrações em falta correm sozinhas no início. Cada execução cria empresas novas (nomes únicos), por isso pode repetir-se.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import * as bcrypt from 'bcrypt';
import { config } from 'dotenv';
import { Client } from 'pg';
import { HttpSession, RealtimeProbe } from './http-session';

config();
const TEST_DB = process.env.TENANCY_TEST_DB ?? '';
const suite = TEST_DB.endsWith('_test') ? describe : describe.skip;
if (!TEST_DB.endsWith('_test')) {
  // eslint-disable-next-line no-console
  console.warn('Testes de isolamento ignorados: defina TENANCY_TEST_DB=<base>_test (ver docs/MULTI-TENANT.md §16).');
}

const env = (k: string, d = '') => process.env[k] ?? d;
const pg = (user: string, password: string) =>
  new Client({ host: env('DB_HOST', 'localhost'), port: Number(env('DB_PORT', '5432')), user, password, database: TEST_DB });
const U = Date.now().toString(36);
/** parte numérica para NIF e telefones */
const N = String(Date.now() % 1_000_000_000).padStart(9, '0');
const PW = 'Senha-Forte-2026!';
const PLATFORM_PW = 'Plataforma-Teste-2026';

suite('Isolamento entre empresas (ponta a ponta)', () => {
  let app: INestApplication;
  let base: string;
  let owner: InstanceType<typeof Client>;
  let platform: HttpSession;
  const A = { id: 0, admin: `admin-a-${U}@teste.ao`, s: null as unknown as HttpSession, token: '', org: 0, debtor: 0 };
  const B = { id: 0, admin: `admin-b-${U}@teste.ao`, s: null as unknown as HttpSession, token: '', org: 0, debtor: 0 };
  const platformEmail = `plataforma-${U}@cobraqui.ao`;

  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    process.env.DB_DATABASE = TEST_DB;
    process.env.LOG_LEVEL ??= 'error';
    owner = pg(env('DB_MIGRATION_USER', env('DB_USER')), env('DB_MIGRATION_PASSWORD', env('DB_PASSWORD')));
    await owner.connect();
    // migrações em falta, com o dono das tabelas
    const { default: ds } = await import('../../src/infrastructure/database/data-source');
    await ds.initialize();
    await ds.runMigrations();
    await ds.destroy();

    const { AppModule } = await import('../../src/app.module');
    const { configureApp } = await import('../../src/app.setup');
    const { PermissionCatalogBootstrap } = await import('../../src/modules/access-control/infrastructure/permission-catalog.bootstrap');
    const ref = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = ref.createNestApplication({ logger: ['error'] });
    configureApp(app, app.get(ConfigService));
    await app.listen(0, '127.0.0.1');
    base = `${(await app.getUrl()).replace('[::1]', '127.0.0.1')}/api`;
    await app.get(PermissionCatalogBootstrap).sync();

    await owner.query('INSERT INTO platform_admins (email, full_name, password_hash, role) VALUES ($1, $2, $3, $4)', [
      platformEmail, 'Equipa Teste', await bcrypt.hash(PLATFORM_PW, 10), 'OWNER',
    ]);
    platform = new HttpSession(base);
    expect((await platform.post('platform/auth', { email: platformEmail, password: PLATFORM_PW })).status).toBe(200);
  }, 180_000);

  afterAll(async () => {
    await app?.close();
    await owner?.end();
  });

  it('a API liga-se com papéis que respeitam o isolamento', async () => {
    const app_ = pg(env('DB_USER'), env('DB_PASSWORD'));
    await app_.connect();
    try {
      const [r] = (await app_.query('SELECT rolsuper OR rolbypassrls AS bypass FROM pg_roles WHERE rolname = current_user')).rows;
      expect(r.bypass).toBe(false);
      await expect(app_.query('SELECT 1 FROM platform_admins')).rejects.toThrow(/permission denied/);
      await expect(app_.query("UPDATE tenants SET status = 'ACTIVE'")).rejects.toThrow(/permission denied/);
      // sem empresa no contexto: nada se vê e nada se grava
      expect((await app_.query('SELECT count(*)::int AS n FROM debtors')).rows[0].n).toBe(0);
      await expect(app_.query("INSERT INTO debtor_types (name) VALUES ('x')")).rejects.toThrow(/null value|row-level security/);
    } finally {
      await app_.end();
    }
  });

  it('a plataforma cria duas empresas e os administradores entram pelo convite', async () => {
    for (const t of [A, B]) {
      const r = await platform.post('platform/tenants', {
        name: `Empresa ${t === A ? 'A' : 'B'} ${U}`,
        start: 'TRIAL',
        trialDays: 14,
        admin: { fullName: 'Administrador', email: t.admin },
      });
      expect(r.status).toBe(201);
      t.id = r.body.data.id;
      const link: string = r.body.data.invite.link;
      expect(link).toBeTruthy(); // fora de produção o link vem na resposta
      const s = new HttpSession(base);
      expect((await s.post('reset_password', { token: link.slice(-64), newPassword: PW })).status).toBe(200);
      const login = await s.post('auth', { email: t.admin, password: PW });
      expect(login.status).toBe(200);
      expect(login.body.data.user.tenant.id).toBe(t.id);
      t.s = s;
      t.token = login.body.data.token.token;
    }
    // configuração inicial completa, numa só transacção
    const { rows } = await owner.query(
      `SELECT (SELECT count(*) FROM roles WHERE tenant_id = $1)::int AS roles,
              (SELECT count(*) FROM collection_policies WHERE id = $1)::int AS policy,
              (SELECT count(*) FROM integration_settings WHERE id = $1)::int AS integration`,
      [A.id],
    );
    expect(rows[0]).toEqual({ roles: 3, policy: 1, integration: 1 });
  });

  it('a mesma empresa não se cria duas vezes e um email não serve em duas empresas', async () => {
    const before = (await owner.query('SELECT count(*)::int AS n FROM tenants')).rows[0].n;
    expect((await platform.post('platform/tenants', { name: `Empresa A ${U}`, admin: { fullName: 'X Y', email: `outro-${U}@teste.ao` } })).status).toBe(409);
    expect((await platform.post('platform/tenants', { name: `Empresa C ${U}`, admin: { fullName: 'X Y', email: A.admin } })).status).toBe(409);
    expect((await owner.query('SELECT count(*)::int AS n FROM tenants')).rows[0].n).toBe(before);
  });

  const createOrg = async (t: typeof A, tag: string) => {
    const f = new FormData();
    f.set('name', `Credor ${U}`); // o mesmo nome nas duas empresas
    f.set('email', `credor-${tag}-${U}@teste.ao`);
    f.set('phone_number', `92${Math.floor(1e6 + Math.random() * 8e6)}`);
    f.set('address', 'Luanda');
    const r = await t.s.post('organization', f);
    expect(r.status).toBe(201);
    return r.body.data.id as number;
  };
  const debtorForm = async (t: typeof A, tag: string, orgId: number) => {
    const [type] = (await owner.query('SELECT id FROM debtor_types WHERE tenant_id = $1 ORDER BY id LIMIT 1', [t.id])).rows;
    const f = new FormData();
    f.set('name', `Devedor ${U}`);
    f.set('nif', `5${N}`);
    f.set('email', `devedor-${U}@teste.ao`);
    f.set('phone_number', `93${N.slice(-7)}`); // igual nas duas empresas
    f.set('address', 'Luanda');
    f.set('organizationId', String(orgId));
    f.set('typeDebtor_id', String(type.id));
    f.set('contact_person_name', 'Ana');
    f.set('contact_person_email', `ana-${tag}-${U}@teste.ao`);
    f.set('contact_person_contact', '923000000');
    f.set('contact_person_position', 'Directora');
    f.set('file', new Blob([Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('logo')])], { type: 'image/png' }), 'logo.png');
    return f;
  };

  it('dados iguais podem existir em empresas diferentes, nunca repetidos na mesma', async () => {
    A.org = await createOrg(A, 'a');
    B.org = await createOrg(B, 'b');
    expect((await A.s.post('debtors', await debtorForm(A, 'a', A.org))).status).toBe(201);
    expect((await B.s.post('debtors', await debtorForm(B, 'b', B.org))).status).toBe(201); // mesmo nome, NIF e email: outra empresa
    expect((await A.s.post('debtors', await debtorForm(A, 'a2', A.org))).status).toBe(409);
    A.debtor = (await owner.query('SELECT id FROM debtors WHERE tenant_id = $1 AND name = $2', [A.id, `Devedor ${U}`])).rows[0].id;
    B.debtor = (await owner.query('SELECT id FROM debtors WHERE tenant_id = $1 AND name = $2', [B.id, `Devedor ${U}`])).rows[0].id;
  });

  it('cada empresa só vê e só mexe nos seus dados', async () => {
    const listA = await A.s.get('debtors?perPage=100');
    expect(listA.status).toBe(200);
    expect(listA.body.data.map((d: { id: number }) => d.id)).toEqual([A.debtor]);
    // ids de outra empresa: como se não existissem
    expect((await B.s.get(`debtors/${A.debtor}/debt`)).status).toBe(404);
    expect((await B.s.put(`debtors/desable/${A.debtor}`)).status).toBe(404);
    expect((await B.s.get(`file/logo_debtor/dowload/${A.debtor}`)).status).toBe(404);
    expect((await A.s.get(`file/logo_debtor/dowload/${A.debtor}`)).status).toBe(200);
    // ligar um registo seu a um credor de outra empresa não passa
    const cross = await B.s.post('debtors', await debtorForm(B, 'x', A.org));
    expect(cross.status).toBeGreaterThanOrEqual(400);
    expect((await owner.query('SELECT count(*)::int AS n FROM debtors WHERE tenant_id = $1', [B.id])).rows[0].n).toBe(1);
  });

  it('ficheiros: cada empresa na sua pasta; um relatório pedido pelo nome só abre na empresa dele', async () => {
    const logos = (await owner.query('SELECT tenant_id, logo_path FROM debtors WHERE id = ANY($1)', [[A.debtor, B.debtor]])).rows;
    for (const r of logos) expect(r.logo_path.startsWith(`t${r.tenant_id}/logos/`)).toBe(true);
    const name = `${randomUUID()}.xlsx`;
    const dir = join(resolve(env('UPLOAD_DIR', 'uploads')), `t${A.id}`, 'import-errors');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, name), 'relatório');
    expect((await A.s.get(`file/import-errors/${name}`)).status).toBe(200);
    expect((await B.s.get(`file/import-errors/${name}`)).status).toBe(404);
    // mesmo que uma linha da empresa B apontasse para um ficheiro da A, o ficheiro não sai
    const aLogo = logos.find((r: { tenant_id: number }) => r.tenant_id === A.id)!.logo_path;
    const bLogo = logos.find((r: { tenant_id: number }) => r.tenant_id === B.id)!.logo_path;
    await owner.query('UPDATE debtors SET logo_path = $1 WHERE id = $2', [aLogo, B.debtor]);
    try {
      expect((await B.s.get(`file/logo_debtor/dowload/${B.debtor}`)).status).toBe(404);
    } finally {
      await owner.query('UPDATE debtors SET logo_path = $1 WHERE id = $2', [bLogo, B.debtor]);
    }
    expect((await B.s.get(`file/logo_debtor/dowload/${B.debtor}`)).status).toBe(200);
  });

  it('as sessões da plataforma e das empresas não se misturam', async () => {
    expect((await platform.get('users')).status).toBe(401);
    expect((await A.s.get('platform/tenants')).status).toBe(401);
  });

  it('suspender: bloqueio no pedido seguinte, tempo real fechado com a razão, a outra empresa continua', async () => {
    const live = new RealtimeProbe(base, A.token);
    await live.until(() => live.connected);
    expect((await platform.post(`platform/tenants/${A.id}/suspend`, { reason: 'Pagamento em atraso' })).status).toBe(200);
    await live.until(() => live.closed);
    expect(live.events.find((e) => e.event === 'session.blocked')?.data.message).toMatch(/Pagamento em atraso/);
    const blocked = await A.s.get('debtors');
    expect(blocked.status).toBe(403);
    expect(blocked.body.code).toBe('TENANT_BLOCKED');
    expect((await B.s.get('debtors')).status).toBe(200);
    // uma ligação nova é recusada logo no handshake (nunca chega a ficar ligada), com a razão
    const again = new RealtimeProbe(base, A.token);
    await again.until(() => again.closed);
    expect(again.connected).toBe(false);
    expect(again.refused?.data).toEqual({ code: 'TENANT_BLOCKED', message: expect.stringMatching(/Pagamento em atraso/) });
    expect((await platform.post(`platform/tenants/${A.id}/reactivate`, {})).status).toBe(200);
    expect((await A.s.get('debtors')).status).toBe(200);
  });

  it('fim do teste: acesso bloqueado logo, o job marca EXPIRED, o pagamento devolve o acesso', async () => {
    await owner.query(`UPDATE tenants SET trial_start_at = now() - interval '20 days', trial_end_at = now() - interval '1 minute' WHERE id = $1`, [B.id]);
    expect((await B.s.get('debtors')).status).toBe(403); // antes do job
    const { TenantLifecycleJob } = await import('../../src/modules/platform/application/tenant-lifecycle.job');
    await app.get(TenantLifecycleJob).run();
    expect((await owner.query('SELECT status FROM tenants WHERE id = $1', [B.id])).rows[0].status).toBe('EXPIRED');
    const login = await new HttpSession(base).post('auth', { email: B.admin, password: PW });
    expect(login.status).toBe(403);
    expect(login.body.message).toMatch(/terminou/);
    const paid = await platform.post(`platform/tenants/${B.id}/subscription`, { plan: 'Base', paidUntil: new Date(Date.now() + 30 * 86_400_000).toISOString() });
    expect(paid.status).toBe(200);
    expect((await B.s.get('debtors')).status).toBe(200);
  });

  it('conta da plataforma: 2FA no login e códigos de recuperação de uso único', async () => {
    const { base32Decode, hotp, totpStep } = await import('../../src/modules/platform/domain/totp');
    const setup = await platform.post('platform/auth/2fa/setup');
    expect(setup.status).toBe(200);
    const secret = base32Decode(setup.body.data.secret);
    const enable = await platform.post('platform/auth/2fa/enable', { code: hotp(secret, totpStep()) });
    expect(enable.status).toBe(200);
    const recovery: string[] = enable.body.data.recoveryCodes;
    expect(recovery).toHaveLength(10);

    const s = new HttpSession(base);
    const step1 = await s.post('platform/auth', { email: platformEmail, password: PLATFORM_PW });
    expect(step1.body.data.mfaRequired).toBe(true);
    expect((await s.get('platform/tenants')).status).toBe(401); // sem sessão até ao 2.º passo
    expect((await s.post('platform/auth/2fa', { mfaToken: step1.body.data.mfaToken, code: '000000' })).status).toBe(401);
    // o código já usado na activação não serve outra vez; o do passo seguinte sim
    expect((await s.post('platform/auth/2fa', { mfaToken: step1.body.data.mfaToken, code: hotp(secret, totpStep() + 1) })).status).toBe(200);
    expect((await s.get('platform/tenants')).status).toBe(200);

    const r = new HttpSession(base);
    const st = await r.post('platform/auth', { email: platformEmail, password: PLATFORM_PW });
    expect((await r.post('platform/auth/2fa', { mfaToken: st.body.data.mfaToken, code: recovery[0] })).status).toBe(200);
    const r2 = new HttpSession(base);
    const st2 = await r2.post('platform/auth', { email: platformEmail, password: PLATFORM_PW });
    expect((await r2.post('platform/auth/2fa', { mfaToken: st2.body.data.mfaToken, code: recovery[0] })).status).toBe(401);
  });

  it('conta da plataforma: recuperar a palavra-passe por link de uso único', async () => {
    const unknown = await new HttpSession(base).post('platform/auth/forgot', { email: `ninguem-${U}@cobraqui.ao` });
    expect(unknown.status).toBe(200);
    expect(unknown.body.devLink).toBeUndefined();
    const ok = await new HttpSession(base).post('platform/auth/forgot', { email: platformEmail });
    expect(ok.body.message).toBe(unknown.body.message); // a resposta não revela se a conta existe
    const token = String(ok.body.devLink).slice(-64);
    const s = new HttpSession(base);
    expect((await s.post('platform/auth/reset', { token, newPassword: 'Nova-Senha-Plataforma-1' })).status).toBe(200);
    expect((await s.post('platform/auth/reset', { token, newPassword: 'Outra-Senha-Plataforma-2' })).status).toBe(400);
    expect((await s.post('platform/auth', { email: platformEmail, password: 'Nova-Senha-Plataforma-1' })).body.data.mfaRequired).toBe(true);
    // a sessão aberta antes da reposição deixou de valer
    expect((await platform.get('platform/tenants')).status).toBe(401);
  });
});
