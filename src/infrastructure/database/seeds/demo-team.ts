import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import * as bcrypt from 'bcrypt';
import dataSource from '../data-source';
import { syncPermissionCatalog } from '@/modules/access-control/infrastructure/permission-catalog.sync';

/**
 * Equipa de teste: 2 gestores e 4 agentes (2 por gestor), com carteiras e processos atribuídos.
 * Serve para testar a visibilidade por agente/gestor, a régua e os lembretes.
 *
 *   npm run seed:demo                              (palavra-passe aleatória, mostrada só neste terminal)
 *   npm run seed:demo -- --password 'minha-palavra-passe'
 *   npm run seed:demo -- --reset                   (repõe a palavra-passe das contas de teste)
 *
 * O que faz (pode correr várias vezes sem duplicar):
 *  1. cria as contas @teste.ao em falta e liga cada agente ao seu gestor;
 *  2. põe os devedores SEM carteira na carteira de um agente de teste, à vez (não mexe nas carteiras existentes);
 *  3. atribui os processos abertos sem responsável ao dono da carteira do devedor.
 * Nunca corre em produção.
 */
const TEAM = [
  { email: 'gestor1@teste.ao', name: 'Gestora Ana Teste', role: 'gestor_role', manager: null },
  { email: 'gestor2@teste.ao', name: 'Gestor Bruno Teste', role: 'gestor_role', manager: null },
  { email: 'agente1@teste.ao', name: 'Agente Carla Teste', role: 'agente_role', manager: 'gestor1@teste.ao' },
  { email: 'agente2@teste.ao', name: 'Agente Daniel Teste', role: 'agente_role', manager: 'gestor1@teste.ao' },
  { email: 'agente3@teste.ao', name: 'Agente Eva Teste', role: 'agente_role', manager: 'gestor2@teste.ao' },
  { email: 'agente4@teste.ao', name: 'Agente Fábio Teste', role: 'agente_role', manager: 'gestor2@teste.ao' },
] as const;

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : undefined;
}

/** empresa onde os seeds escrevem: --tenant <id>, SEED_TENANT_ID ou 1 */
const seedTenant = (): string => {
  const i = process.argv.indexOf('--tenant');
  const v = i > -1 ? process.argv[i + 1] : process.env.SEED_TENANT_ID ?? '1';
  if (!/^\d+$/.test(String(v))) throw new Error('--tenant deve ser o número da empresa');
  return String(v);
};

async function run(): Promise<void> {
  if (process.env.NODE_ENV === 'production') throw new Error('A equipa de teste não pode ser criada em produção.');
  const reset = process.argv.includes('--reset');
  const password = arg('password') ?? randomBytes(9).toString('base64url');
  if (password.length < 12) throw new Error('A palavra-passe deve ter pelo menos 12 caracteres');
  const hash = await bcrypt.hash(password, 12);

  const ds = await dataSource.initialize();
  try {
    await ds.transaction(async (m) => {
      // os dados de referência e os utilizadores ficam numa empresa (RLS): SEED_TENANT_ID ou --tenant, por omissão a 1
      await m.query("SELECT set_config('app.tenant_id', $1, true)", [seedTenant()]);
      await syncPermissionCatalog((sql, p) => m.query(sql, p));
      const ids = new Map<string, number>();
      const fresh: string[] = [];
      for (const u of TEAM) {
        const [role] = await m.query('SELECT id FROM roles WHERE slug = $1', [u.role]);
        if (!role) throw new Error(`Perfil "${u.role}" não existe. Corra primeiro: npm run seed`);
        const [existing] = await m.query('SELECT id FROM users WHERE lower(email) = $1', [u.email]);
        if (existing) {
          ids.set(u.email, existing.id);
          if (reset) {
            await m.query('UPDATE users SET password_hash = $2, is_active = true, first_access = false, token_version = token_version + 1, updated_at = now() WHERE id = $1', [existing.id, hash]);
            fresh.push(u.email);
          }
        } else {
          const [row] = await m.query('INSERT INTO users (full_name, email, password_hash, role_id, first_access) VALUES ($1, $2, $3, $4, false) RETURNING id', [u.name, u.email, hash, role.id]);
          ids.set(u.email, row.id);
          fresh.push(u.email);
        }
      }
      for (const u of TEAM) {
        if (u.manager) {
          await m.query('INSERT INTO wallet_agents (agent_id, manager_id) VALUES ($1, $2) ON CONFLICT (tenant_id, agent_id) DO NOTHING', [ids.get(u.email), ids.get(u.manager)]);
        }
      }
      const agents = TEAM.filter((u) => u.manager).map((u) => ids.get(u.email));
      const wallets: unknown[] = await m.query(
        `INSERT INTO user_wallets (debtor_id, user_id)
         SELECT d.id, ($1::int[])[1 + ((row_number() OVER (ORDER BY d.id) - 1) % array_length($1::int[], 1))::int]
           FROM debtors d
          WHERE d.is_active AND NOT EXISTS (SELECT 1 FROM user_wallets w WHERE w.debtor_id = d.id)
         ON CONFLICT (tenant_id, debtor_id) DO NOTHING RETURNING id`,
        [agents],
      );
      const assigned: unknown[] = await m.query(
        `INSERT INTO process_assignments (process_id, user_id)
         SELECT p.id, w.user_id FROM processes p JOIN user_wallets w ON w.debtor_id = p.debtor_id JOIN users u ON u.id = w.user_id AND u.is_active
          WHERE p.closed_at IS NULL
         ON CONFLICT (tenant_id, process_id) DO NOTHING RETURNING id`,
      );
      const summary: Array<{ email: string; debtors: number; processes: number }> = await m.query(
        `SELECT u.email, (SELECT count(*)::int FROM user_wallets w WHERE w.user_id = u.id) AS debtors,
                (SELECT count(*)::int FROM process_assignments pa JOIN processes p ON p.id = pa.process_id AND p.closed_at IS NULL WHERE pa.user_id = u.id) AS processes
           FROM users u WHERE u.id = ANY($1::int[]) ORDER BY u.email`,
        [[...ids.values()]],
      );

      console.log(`\nEquipa de teste pronta: ${wallets.length} devedor(es) postos em carteira, ${assigned.length} processo(s) atribuído(s).\n`);
      console.table(summary.map((s) => ({ Conta: s.email, Gestor: TEAM.find((t) => t.email === s.email)?.manager ?? '—', 'Devedores na carteira': s.debtors, 'Processos abertos': s.processes })));
      if (fresh.length) {
        console.log(`\nPalavra-passe — é A MESMA para estas ${fresh.length} contas (gestores e agentes):`);
        console.log(`  ${password}`);
        console.log(`Contas: ${fresh.join(', ')}\n`);
      }
      else console.log('\nAs contas já existiam; as palavras-passe não foram alteradas. Use --reset para as repor.\n');
    });
  } finally {
    await ds.destroy();
  }
}

run().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
