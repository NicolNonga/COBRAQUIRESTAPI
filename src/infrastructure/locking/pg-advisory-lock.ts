import { Injectable, Logger } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { DistributedLock } from '@/shared/application/distributed-lock.port';
import { bindTenant, txStorage } from '../database/transaction-context';

/**
 * Lock distribuído com advisory locks do Postgres:
 *  - `tryWithLock`: `pg_try_advisory_xact_lock`, libertado no fim da transacção;
 *  - `tryWithSessionLock`: `pg_try_advisory_lock` numa ligação dedicada, para trabalho com várias transacções.
 * As duas formas usam a mesma chave, por isso excluem-se uma à outra.
 */
@Injectable()
export class PgAdvisoryLock extends DistributedLock {
  private readonly logger = new Logger(PgAdvisoryLock.name);

  constructor(@InjectDataSource() private readonly dataSource: DataSource) {
    super();
  }

  async tryWithLock<T>(key: string, work: () => Promise<T>): Promise<{ acquired: boolean; result?: T }> {
    const effects: Array<() => void | Promise<void>> = [];
    const outcome = await this.dataSource.transaction(async (manager) => {
      const [{ locked }] = await manager.query(
        'SELECT pg_try_advisory_xact_lock(hashtext($1)) AS locked',
        [key],
      );
      if (!locked) return { acquired: false };
      await bindTenant(manager);
      const result = await txStorage.run({ manager, afterCommit: effects }, work);
      return { acquired: true, result };
    });
    for (const fx of effects) {
      try {
        await fx();
      } catch (e) {
        this.logger.error({ err: e }, 'Falha num efeito pós-commit');
      }
    }
    return outcome;
  }

  /** `pg_try_advisory_lock` (de sessão) numa ligação dedicada; `work` usa as outras ligações do pool. */
  async tryWithSessionLock<T>(key: string, work: () => Promise<T>): Promise<{ acquired: boolean; result?: T }> {
    const qr = this.dataSource.createQueryRunner();
    await qr.connect();
    // se o unlock falhar, a ligação não volta ao pool com o lock preso: é fechada (e o Postgres liberta-o)
    let discard: Error | undefined;
    try {
      const [{ locked }] = await qr.query('SELECT pg_try_advisory_lock(hashtext($1)) AS locked', [key]);
      if (!locked) return { acquired: false };
      try {
        return { acquired: true, result: await work() };
      } finally {
        await qr.query('SELECT pg_advisory_unlock(hashtext($1))', [key]).catch((err: Error) => {
          discard = err;
          this.logger.warn({ err, key }, 'Falha ao libertar o lock; a ligação vai ser fechada');
        });
      }
    } finally {
      // `release()` devolve a ligação ao pool; com erro, o PostgresQueryRunner fecha-a (pg-pool não a reutiliza)
      const pgRunner = qr as unknown as { releasePostgresConnection?: (err?: Error) => Promise<void> };
      if (discard && pgRunner.releasePostgresConnection) await pgRunner.releasePostgresConnection(discard);
      else await qr.release();
    }
  }
}
