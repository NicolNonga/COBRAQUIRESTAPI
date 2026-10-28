/* eslint-disable no-console */
import 'reflect-metadata';
import { config } from 'dotenv';
import { access, mkdir, readdir, rename } from 'node:fs/promises';
import { dirname, join, normalize, resolve, sep } from 'node:path';
import dataSource from '../../src/infrastructure/database/data-source';

/**
 * Passa os ficheiros antigos para a pasta da empresa a que pertencem (uploads/t<empresa>/…) e actualiza os caminhos
 * na base. Corre uma vez, depois de actualizar a API; pode repetir-se (o que já está numa pasta de empresa é ignorado).
 *
 *   npm run files:by-tenant            → só mostra o que faria
 *   npm run files:by-tenant -- --apply → move e actualiza
 *
 * Cada ficheiro é tratado à parte: move, actualiza a linha; se a actualização falhar, devolve o ficheiro ao sítio.
 */
config();

const COLUMNS: Array<[table: string, column: string]> = [
  ['payments', 'proof_path'],
  ['creditor_settlements', 'proof_path'],
  ['invoices', 'document_path'],
  ['debtors', 'logo_path'],
  ['organizations', 'logo_path'],
  ['import_batches', 'file_path'],
  ['import_batches', 'error_report_path'],
];
const apply = process.argv.includes('--apply');
const root = resolve(process.env.UPLOAD_DIR || 'uploads');
const inside = (p: string) => {
  const abs = resolve(root, normalize(p));
  if (!abs.startsWith(root + sep)) throw new Error(`Caminho fora da pasta de ficheiros: ${p}`);
  return abs;
};
const exists = (p: string) => access(p).then(() => true, () => false);

async function run(): Promise<void> {
  const ds = await dataSource.initialize();
  const stats = { moved: 0, alreadyThere: 0, missing: 0, failed: 0 };
  try {
    const tenants: number[] = (await ds.query('SELECT id FROM all_tenant_ids()')).map((r: { id: number }) => r.id);
    for (const t of tenants) {
      for (const [table, column] of COLUMNS) {
        // cada empresa no seu contexto (as tabelas têm RLS forçado)
        const rows: Array<{ id: number; p: string }> = await ds.transaction(async (m) => {
          await m.query("SELECT set_config('app.tenant_id', $1, true)", [String(t)]);
          // filtro explícito: com um superutilizador o RLS não se aplica e veria as linhas de todas as empresas
          return m.query(`SELECT id, ${column} AS p FROM ${table} WHERE tenant_id = $1 AND ${column} IS NOT NULL AND ${column} !~ '^t[0-9]+/' ORDER BY id`, [t]);
        });
        for (const r of rows) {
          const target = `t${t}/${r.p.replace(/^\/+/, '')}`;
          const from = inside(r.p);
          const to = inside(target);
          const srcExists = await exists(from);
          const dstExists = await exists(to);
          if (!srcExists && !dstExists) stats.missing++;
          console.log(`${apply ? '' : '[simulação] '}${table}#${r.id} (empresa ${t}): ${r.p} → ${target}${!srcExists && !dstExists ? '  (ficheiro em falta: só o caminho muda)' : ''}`);
          if (!apply) continue;
          let movedNow = false;
          try {
            if (srcExists && !dstExists) {
              await mkdir(dirname(to), { recursive: true });
              await rename(from, to);
              movedNow = true;
              stats.moved++;
            } else if (dstExists) {
              stats.alreadyThere++;
            }
            await ds.transaction(async (m) => {
              await m.query("SELECT set_config('app.tenant_id', $1, true)", [String(t)]);
              await m.query(`UPDATE ${table} SET ${column} = $1 WHERE id = $2 AND tenant_id = $3`, [target, r.id, t]);
            });
          } catch (e) {
            stats.failed++;
            if (movedNow) await rename(to, from).catch(() => undefined);
            console.error(`  falhou: ${(e as Error).message}`);
          }
        }
      }
    }
    // ficheiros antigos sem nenhuma linha a apontar para eles (p.ex. relatórios de erros de importações antigas)
    const legacy: string[] = [];
    for (const dir of await readdir(root).catch(() => [] as string[])) {
      if (/^t\d+$/.test(dir)) continue;
      const files = await readdir(join(root, dir)).catch(() => [] as string[]);
      legacy.push(...files.map((f) => `${dir}/${f}`));
    }
    console.log(
      `\n${apply ? 'Feito' : 'Simulação'}: ${stats.moved} movidos, ${stats.alreadyThere} já estavam na pasta da empresa, ` +
        `${stats.missing} em falta no disco, ${stats.failed} falhas.` +
        (legacy.length ? `\n${legacy.length} ficheiro(s) antigo(s) sem referência na base continuam em ${root} (só a empresa 1 os pode abrir).` : '') +
        (apply ? '' : '\nPara aplicar: npm run files:by-tenant -- --apply'),
    );
    if (stats.failed) process.exitCode = 1;
  } finally {
    await ds.destroy();
  }
}

run().catch((e) => {
  console.error((e as Error).message);
  process.exit(2);
});
