import { AsyncLocalStorage } from 'node:async_hooks';
import { DataSource, EntityManager } from 'typeorm';
import { RequestContext } from '@/shared/application/request-context';

export interface TxStore {
  manager: EntityManager;
  afterCommit: Array<() => void | Promise<void>>;
}

/** Armazena a transacção corrente por contexto assíncrono. */
export const txStorage = new AsyncLocalStorage<TxStore>();

/**
 * Define a empresa da transacção corrente para as políticas RLS (docs/MULTI-TENANT.md §0, decisão 2).
 * `set_config(…, true)` vale só até ao COMMIT/ROLLBACK: a ligação volta ao pool sem empresa.
 * Sem empresa no contexto fica vazio → as tabelas de empresa não mostram nada e as inserções falham.
 */
export async function bindTenant(manager: EntityManager): Promise<void> {
  const tenantId = RequestContext.get()?.tenantId;
  await manager.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId ? String(tenantId) : '']);
}

/** Gestor da transacção corrente (o pedido corre sempre numa; jobs e fila abrem as suas). */
export const currentManager = (ds: DataSource): EntityManager => txStorage.getStore()?.manager ?? ds.manager;

/**
 * Corre `fn` na transacção corrente ou, se não houver (guards, handlers da fila), numa transacção curta
 * com a empresa do contexto definida. Os efeitos pós-commit pedidos dentro dela correm depois do COMMIT.
 */
export async function inTenantTx<T>(ds: DataSource, fn: (m: EntityManager) => Promise<T>): Promise<T> {
  const store = txStorage.getStore();
  if (store) return fn(store.manager);
  const effects: Array<() => void | Promise<void>> = [];
  const result = await ds.transaction(async (m) => {
    await bindTenant(m);
    return txStorage.run({ manager: m, afterCommit: effects }, () => fn(m));
  });
  for (const fx of effects) {
    try {
      await fx();
    } catch {
      /* efeitos pós-commit nunca desfazem a operação já confirmada */
    }
  }
  return result;
}

/** Consulta SQL dentro de uma transacção com a empresa do contexto. */
export const tenantQuery = <T = any>(ds: DataSource, sql: string, params?: unknown[]): Promise<T> => inTenantTx(ds, (m) => m.query(sql, params));
