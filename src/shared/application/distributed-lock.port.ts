/**
 * Lock distribuído para jobs agendados: garante que, com N réplicas da API,
 * apenas uma executa o job de cada vez (implementado com pg advisory locks).
 */
export abstract class DistributedLock {
  /** Executa `work` se conseguir o lock; caso contrário devolve `{ acquired: false }`. Tudo numa só transacção. */
  abstract tryWithLock<T>(key: string, work: () => Promise<T>): Promise<{ acquired: boolean; result?: T }>;

  /**
   * Como `tryWithLock`, mas `work` corre FORA de transacção e abre as suas (ex.: um commit por lote).
   * O lock fica numa ligação à parte até `work` terminar; se o processo morrer, a ligação fecha e o lock sai.
   */
  abstract tryWithSessionLock<T>(key: string, work: () => Promise<T>): Promise<{ acquired: boolean; result?: T }>;
}
