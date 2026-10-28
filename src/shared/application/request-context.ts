import { AsyncLocalStorage } from 'node:async_hooks';

export interface RequestContextData {
  requestId: string;
  userId?: number;
  /** empresa do pedido: vem do JWT (nunca do corpo/URL); jobs e fila de envio definem-na explicitamente */
  tenantId?: number;
  ip?: string;
  userAgent?: string;
}

/** Contexto por pedido (correlation-id, utilizador) acessível em qualquer camada. */
export class RequestContext {
  private static readonly als = new AsyncLocalStorage<RequestContextData>();

  static run<T>(data: RequestContextData, fn: () => T): T {
    return this.als.run(data, fn);
  }
  static get(): RequestContextData | undefined {
    return this.als.getStore();
  }
  static setTenant(tenantId: number): void {
    const s = this.als.getStore();
    if (s) s.tenantId = tenantId;
  }
  /** empresa do pedido; lança erro se não houver (operações de empresa sem contexto são recusadas) */
  static requireTenant(): number {
    const t = this.als.getStore()?.tenantId;
    if (!t) throw new Error('Operação de empresa sem empresa no contexto');
    return t;
  }
  static setUser(userId: number): void {
    const s = this.als.getStore();
    if (s) s.userId = userId;
  }
}
