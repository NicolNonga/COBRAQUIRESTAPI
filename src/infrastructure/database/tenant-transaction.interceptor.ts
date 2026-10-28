import { CallHandler, ExecutionContext, Injectable, NestInterceptor, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { InjectDataSource } from '@nestjs/typeorm';
import { from, lastValueFrom, Observable } from 'rxjs';
import { DataSource } from 'typeorm';
import { RequestContext } from '@/shared/application/request-context';
import { inTenantTx } from './transaction-context';

export const NO_TENANT_TX = 'noTenantTransaction';

/**
 * A rota gere as suas próprias transacções (por exemplo, chamadas longas ao ERP): o pedido não abre uma transacção.
 * Cada `UnitOfWork.run` dentro dela continua a definir a empresa (decisão 2).
 */
export const NoTenantTransaction = () => SetMetadata(NO_TENANT_TX, true);

/**
 * Decisão 2 (docs/MULTI-TENANT.md): cada pedido autenticado corre numa transacção onde a API define a empresa
 * (`set_config('app.tenant_id', …, true)`); as políticas RLS usam esse valor e ele desaparece no COMMIT.
 * Os `UnitOfWork.run` dos casos de uso participam nesta transacção. Pedidos sem empresa (login, saúde) não abrem nenhuma.
 */
@Injectable()
export class TenantTransactionInterceptor implements NestInterceptor {
  constructor(@InjectDataSource() private readonly ds: DataSource, private readonly reflector: Reflector) {}

  intercept(ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (ctx.getType() !== 'http' || !RequestContext.get()?.tenantId) return next.handle();
    if (this.reflector.getAllAndOverride<boolean>(NO_TENANT_TX, [ctx.getHandler(), ctx.getClass()])) return next.handle();
    return from(inTenantTx(this.ds, () => lastValueFrom(next.handle(), { defaultValue: undefined })));
  }
}
