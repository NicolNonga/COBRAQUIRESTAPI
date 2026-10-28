import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager } from 'typeorm';
import { PLATFORM_DS } from '@/infrastructure/database/typeorm-config';
import { RequestContext } from '@/shared/application/request-context';

/**
 * Acesso à base pela área da plataforma: ligação própria (papel cobraqui_platform), nunca a transacção de um pedido
 * de empresa. Sem empresa no contexto as tabelas de empresa ficam vazias; só a criação de uma empresa entra nela.
 */
@Injectable()
export class PlatformDb {
  constructor(@InjectDataSource(PLATFORM_DS) readonly ds: DataSource) {}

  query<T = any>(sql: string, params?: unknown[]): Promise<T> {
    return this.ds.query(sql, params);
  }

  tx<T>(fn: (m: EntityManager) => Promise<T>): Promise<T> {
    return this.ds.transaction(async (m) => {
      await m.query("SELECT set_config('app.tenant_id', '', true)");
      return fn(m);
    });
  }

  /** Linhas de um UPDATE/DELETE … RETURNING (o TypeORM devolve [linhas, contagem] nesses casos). */
  static rows<T>(result: unknown): T[] {
    return (Array.isArray(result) && Array.isArray(result[0]) && typeof result[1] === 'number' ? result[0] : result) as T[];
  }

  /** Dentro de `tx`: daqui em diante as tabelas de empresa são as desta empresa (RLS). */
  async enterTenant(m: EntityManager, tenantId: number): Promise<void> {
    await m.query("SELECT set_config('app.tenant_id', $1, true)", [String(tenantId)]);
  }

  /** Tudo o que a equipa Cobraqui faz fica registado: quem, o quê, em que empresa, de onde. */
  async audit(m: EntityManager, e: { adminId: number | null; action: string; tenantId?: number | null; details?: Record<string, unknown> }): Promise<void> {
    const ctx = RequestContext.get();
    await m.query(
      `INSERT INTO platform_audit_logs (admin_id, action, tenant_id, details, ip, request_id) VALUES ($1, $2, $3, $4::jsonb, $5, $6)`,
      [e.adminId, e.action, e.tenantId ?? null, JSON.stringify(e.details ?? {}), ctx?.ip ?? null, ctx?.requestId ?? null],
    );
  }
}
