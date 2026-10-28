import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import * as bcrypt from 'bcrypt';
import dataSource from '../data-source';

/**
 * Cria (ou repõe a palavra-passe de) uma conta da equipa Cobraqui, para entrar em /plataforma.
 * A primeira conta só pode nascer assim; as seguintes podem criar-se no ecrã "Equipa" por um OWNER.
 *
 *   npm run platform:admin -- --email ana@cobraqui.ao --name "Ana Silva"
 *   npm run platform:admin -- --email ana@cobraqui.ao --name "Ana Silva" --role ADMIN --password 'palavra-passe-com-12+'
 *   npm run platform:admin -- --email ana@cobraqui.ao --reset        (gera nova palavra-passe)
 *
 * Papel por omissão: OWNER. Sem --password é gerada uma palavra-passe aleatória, mostrada só neste terminal.
 */
function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : undefined;
}

async function run(): Promise<void> {
  const email = arg('email')?.trim().toLowerCase();
  if (!email || !email.includes('@')) throw new Error('Indique o email: npm run platform:admin -- --email nome@cobraqui.ao --name "Nome"');
  const role = (arg('role') ?? 'OWNER').toUpperCase();
  if (!['OWNER', 'ADMIN', 'VIEWER'].includes(role)) throw new Error('--role deve ser OWNER, ADMIN ou VIEWER');
  const given = arg('password');
  if (given && given.length < 12) throw new Error('--password deve ter pelo menos 12 caracteres');
  const password = given ?? `${randomBytes(9).toString('base64url')}9a`;
  const hash = await bcrypt.hash(password, 12);

  const ds = await dataSource.initialize();
  try {
    const [existing] = await ds.query('SELECT id FROM platform_admins WHERE lower(email) = $1', [email]);
    if (existing) {
      await ds.query(
        'UPDATE platform_admins SET password_hash = $2, is_active = true, token_version = token_version + 1, updated_at = now() WHERE id = $1',
        [existing.id, hash],
      );
      console.log(`Conta da plataforma ${email} reactivada com nova palavra-passe.`);
    } else {
      const name = arg('name')?.trim();
      if (!name) throw new Error('Indique o nome: --name "Nome Apelido"');
      await ds.query('INSERT INTO platform_admins (email, full_name, password_hash, role) VALUES ($1, $2, $3, $4)', [email, name, hash, role]);
      console.log(`Conta da plataforma criada: ${email} (${role}).`);
    }
    if (!given) console.log(`Palavra-passe: ${password}\nGuarde-a agora e altere-a depois de entrar em /plataforma.`);
  } finally {
    await ds.destroy();
  }
}

run().catch((e) => {
  console.error((e as Error).message);
  process.exit(1);
});
