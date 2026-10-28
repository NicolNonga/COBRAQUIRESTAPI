import { DataSource, EntityManager } from 'typeorm';
import { TenantState, tenantBlockMessage } from '@/shared/domain/tenant';
import { TenantBlockedError, UnauthorizedError } from '@/shared/domain/errors';

/**
 * Login e recuperação de palavra-passe acontecem antes de se saber a empresa. `auth_find_login` (do dono das
 * tabelas) devolve só o utilizador e a empresa; o resto do fluxo corre dentro da política, com a empresa no contexto.
 */
export async function findLogin(ds: DataSource, email: string): Promise<{ userId: number; tenantId: number } | null> {
  const [row] = await ds.query('SELECT user_id AS "userId", tenant_id AS "tenantId" FROM auth_find_login($1)', [email]);
  return row ?? null;
}

/** Estado da empresa da transacção corrente (a tabela de empresas só mostra a do contexto). */
export async function loadTenantState(m: EntityManager): Promise<TenantState | null> {
  const [row] = await m.query(
    `SELECT id, name, status, status_reason AS "statusReason", trial_end_at AS "trialEndAt", paid_until AS "paidUntil"
       FROM tenants WHERE id = app_tenant_id()`,
  );
  return row ?? null;
}

/** Recusa (403, com a razão) se a empresa da transacção não puder trabalhar. */
export async function assertTenantOperational(m: EntityManager): Promise<TenantState> {
  const t = await loadTenantState(m);
  if (!t) throw new UnauthorizedError('Sessão inválida ou expirada');
  const blocked = tenantBlockMessage(t);
  if (blocked) throw new TenantBlockedError(blocked, { status: t.status });
  return t;
}
