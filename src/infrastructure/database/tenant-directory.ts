import { DataSource } from 'typeorm';

/**
 * A tabela de empresas só mostra a do contexto (RLS). Os jobs e o arranque precisam da lista: estas funções
 * (do dono das tabelas, migração TenancyJobs) devolvem só os ids.
 */
export async function operationalTenantIds(ds: DataSource): Promise<number[]> {
  const rows: Array<{ id: number }> = await ds.query('SELECT id FROM operational_tenant_ids()');
  return rows.map((r) => r.id);
}

export async function allTenantIds(ds: DataSource): Promise<number[]> {
  const rows: Array<{ id: number }> = await ds.query('SELECT id FROM all_tenant_ids()');
  return rows.map((r) => r.id);
}
