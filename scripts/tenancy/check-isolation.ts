/* eslint-disable no-console */
import 'reflect-metadata';
import { config } from 'dotenv';
import { Client } from 'pg';
import { GLOBAL_TABLES, PLATFORM_ONLY_TABLES, PLATFORM_TABLES, TENANT_NULLABLE_TABLES, TENANT_TABLES } from '../../src/infrastructure/database/tenancy.registry';

/**
 * Verificação do isolamento entre empresas (docs/MULTI-TENANT.md §8).
 *
 *   npm run tenancy:check                → só leitura, pode correr na base real:
 *        todas as tabelas classificadas; tabelas de empresa com tenant_id NOT NULL, RLS forçado e política;
 *        a API (DB_USER) sem superutilizador nem BYPASSRLS.
 *   npm run tenancy:check -- --isolation → cria uma 2.ª empresa com dados e tenta ler/escrever entre empresas.
 *        Só numa base de TESTE: exige TENANCY_TEST_DB (nome terminado em _test) e as credenciais do dono (DB_MIGRATION_*).
 */
// lê o .env da API (como as migrações); variáveis já definidas no terminal têm prioridade
config();
const env = (k: string, d?: string) => process.env[k] ?? d ?? '';
let failures = 0;
const ok = (name: string, cond: boolean, extra?: unknown) => {
  if (!cond) failures++;
  console.log(`${cond ? 'OK  ' : 'FALHA'} ${name}${cond || extra === undefined ? '' : ` → ${JSON.stringify(extra)}`}`);
};
const client = (user: string, password: string, database: string) =>
  new Client({ host: env('DB_HOST', 'localhost'), port: Number(env('DB_PORT', '5432')), user, password, database });

async function coverage(db: string) {
  const app = client(env('DB_USER'), env('DB_PASSWORD'), db);
  await app.connect();
  try {
    const { rows } = await app.query(`
      SELECT c.relname AS t, c.relrowsecurity AS rls, c.relforcerowsecurity AS force,
             EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid AND p.polname = 'tenant_isolation') AS policy,
             (SELECT a.attnotnull FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped) AS notnull
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind = 'r'`);
    const known = new Set<string>([...TENANT_TABLES, ...GLOBAL_TABLES, ...PLATFORM_TABLES]);
    const unknown = rows.filter((r) => !known.has(r.t)).map((r) => r.t);
    ok(`todas as ${rows.length} tabelas estão classificadas`, unknown.length === 0, { porClassificar: unknown });
    const nullable = new Set<string>(TENANT_NULLABLE_TABLES);
    const bad = rows
      .filter((r) => (TENANT_TABLES as readonly string[]).includes(r.t))
      .filter((r) => !r.rls || !r.force || !r.policy || (r.notnull !== true && !nullable.has(r.t)) || r.notnull === null)
      .map((r) => r.t);
    ok(`as ${TENANT_TABLES.length} tabelas de empresa têm tenant_id, RLS forçado e política`, bad.length === 0, { semProteccao: bad });
    const leaked = rows.filter((r) => (GLOBAL_TABLES as readonly string[]).includes(r.t) && r.rls).map((r) => r.t);
    ok('as tabelas globais não têm RLS (seriam invisíveis)', leaked.length === 0, leaked);
    const [role] = (await app.query('SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user')).rows;
    ok(`a API (${env('DB_USER')}) não é superutilizador nem tem BYPASSRLS`, !role.rolsuper && !role.rolbypassrls, role);
    const exposed = (await app.query(
      `SELECT t FROM unnest($1::text[]) t WHERE to_regclass('public.' || t) IS NOT NULL AND has_table_privilege(current_user, 'public.' || t, 'SELECT')`,
      [[...PLATFORM_ONLY_TABLES]],
    )).rows.map((r: { t: string }) => r.t);
    ok('a API das empresas não lê as tabelas da plataforma (contas, assinaturas, avisos, registo)', exposed.length === 0, { acessiveis: exposed });
    const writesTenants = (await app.query(`SELECT has_table_privilege(current_user, 'public.tenants', 'UPDATE') AS w`)).rows[0].w;
    ok('a API das empresas não altera a tabela de empresas', writesTenants === false, { update: writesTenants });
    const fks = (await app.query(`
      SELECT count(*)::int AS n FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid JOIN pg_class p ON p.oid = k.confrelid
       WHERE k.contype = 'f' AND array_length(k.conkey, 1) = 1 AND c.relname = ANY($1) AND p.relname = ANY($1)`, [[...TENANT_TABLES]])).rows[0].n;
    ok('nenhuma chave estrangeira simples entre tabelas de empresa (seriam atalhos entre empresas)', fks === 0, { simples: fks });
  } finally {
    await app.end();
  }
}

async function isolation(db: string) {
  if (!db.endsWith('_test')) throw new Error('--isolation só corre numa base de teste: defina TENANCY_TEST_DB=<nome>_test');
  const owner = client(env('DB_MIGRATION_USER', 'postgres'), env('DB_MIGRATION_PASSWORD', env('DB_PASSWORD')), db);
  const app = client(env('DB_USER'), env('DB_PASSWORD'), db);
  await owner.connect();
  await app.connect();
  const asTenant = async <T>(t: number | null, fn: () => Promise<T>): Promise<T> => {
    await app.query('BEGIN');
    try {
      await app.query("SELECT set_config('app.tenant_id', $1, true)", [t === null ? '' : String(t)]);
      const r = await fn();
      await app.query('COMMIT');
      return r;
    } catch (e) {
      await app.query('ROLLBACK');
      throw e;
    }
  };
  const err = async (fn: () => Promise<unknown>) => { try { await fn(); return 'ACEITE'; } catch (e) { return (e as Error).message; } };
  try {
    const [{ id: t2 }] = (await owner.query(`INSERT INTO tenants (name, status) VALUES ('Isolamento ' || now(), 'ACTIVE') RETURNING id`)).rows;
    const [{ id: t1 }] = (await owner.query('SELECT min(id) AS id FROM tenants')).rows;
    await asTenant(t2, async () => {
      await app.query(`INSERT INTO debtor_types (name) VALUES ('Teste isolamento')`);
      await app.query(`INSERT INTO organizations (name, email, phone_number, address) VALUES ('Credor isolamento', 'iso@x.ao', '000', 'x')`);
    });
    for (const t of TENANT_TABLES) {
      const other = await asTenant(t2, async () => (await app.query(`SELECT count(*)::int AS n FROM ${t} WHERE tenant_id = $1`, [t1])).rows[0].n);
      const upd = await asTenant(t2, async () => (await app.query(`UPDATE ${t} SET tenant_id = tenant_id WHERE tenant_id = $1`, [t1])).rowCount);
      const none = await asTenant(null, async () => (await app.query(`SELECT count(*)::int AS n FROM ${t}`)).rows[0].n);
      if (other !== 0 || upd !== 0 || none !== 0) ok(`isolamento em ${t}`, false, { vêOutra: other, alteraOutra: upd, semContexto: none });
    }
    ok(`isolamento nas ${TENANT_TABLES.length} tabelas de empresa`, failures === 0);
    ok('não insere dados noutra empresa', /row-level security/.test(await err(() => asTenant(t2, () => app.query(`INSERT INTO debtor_types (tenant_id, name) VALUES ($1, 'x')`, [t1])))));
    ok('sem empresa no contexto, inserir falha', /null value|row-level security/.test(await err(() => asTenant(null, () => app.query(`INSERT INTO debtor_types (name) VALUES ('y')`)))));
    const anyDebtor = (await owner.query('SELECT id FROM debtors WHERE tenant_id = $1 LIMIT 1', [t1])).rows[0]?.id;
    if (anyDebtor) {
      ok('não liga um registo seu a um devedor de outra empresa', /foreign key/.test(await err(() => asTenant(t2, () => app.query(
        `INSERT INTO debtor_contact_persons (debtor_id, name, email, contact, position) VALUES ($1, 'x', 'x@x.ao', '1', 'x')`, [anyDebtor])))));
    }
    await app.query('SELECT 1');
    const leak = (await app.query(`SELECT coalesce(nullif(current_setting('app.tenant_id', true), ''), 'vazio') AS v`)).rows[0].v;
    ok('o tenant não passa de uma transacção para a seguinte na mesma ligação', leak === 'vazio', leak);
  } finally {
    await app.end();
    await owner.end();
  }
}

(async () => {
  const isolationMode = process.argv.includes('--isolation');
  const db = isolationMode ? env('TENANCY_TEST_DB') : env('DB_DATABASE');
  await coverage(db);
  if (isolationMode) await isolation(db);
  console.log(failures ? `\n${failures} falha(s).` : '\nTudo verificado.');
  process.exit(failures ? 1 : 0);
})().catch((e) => {
  console.error((e as Error).message);
  process.exit(2);
});
