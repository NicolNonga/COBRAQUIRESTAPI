import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { StateCatalog } from '@/modules/catalogs/domain/state-catalog.port';
import { AuditTrail } from '@/shared/application/audit-trail.port';
import { Clock } from '@/shared/application/clock.port';
import { TxOptions, UnitOfWork } from '@/shared/application/unit-of-work.port';
import { GenerationBatchResult, ProcessCommandRepository } from '../domain/process.repository';
import { InclusionRequestRepository } from '../domain/inclusion-request';
import { GenerateCollectionProcessesUseCase } from './generate-collection-processes.use-case';
import { InclusionNoticeService } from './inclusion-notices.service';

/** relógio manual: cada lote "demora" `step` ms */
class StepClock extends Clock {
  t = 0;
  constructor(private readonly step = 0) {
    super();
  }
  now(): Date {
    return new Date(this.t);
  }
  tick(): void {
    this.t += this.step;
  }
}

class RecordingUow extends UnitOfWork {
  runs: TxOptions[] = [];
  async run<T>(work: () => Promise<T>, options: TxOptions = {}): Promise<T> {
    this.runs.push(options);
    return work();
  }
  afterCommit(): void {}
}

const batch = (candidates: number, invoicesLinked = candidates, processesCreated = 0, pendingRequestIds: number[] = []): GenerationBatchResult => ({
  candidates,
  invoicesLinked,
  processesCreated,
  invoicesPending: pendingRequestIds.length,
  pendingRequestIds,
});

function setup(batches: GenerationBatchResult[], opts: { batchSize?: number; stepMs?: number; maxSeconds?: number; released?: number } = {}) {
  const clock = new StepClock(opts.stepMs ?? 0);
  const calls: number[] = [];
  const repo = {
    generateFromOverdueInvoices: jest.fn(async (_o: number, _r: number, size: number) => {
      calls.push(size);
      clock.tick();
      const next = batches.shift();
      if (!next) throw new Error('lote a mais');
      return next;
    }),
  } as unknown as ProcessCommandRepository;
  const states = { invoiceStateId: async () => 7, processStateId: async () => 1 } as unknown as StateCatalog;
  const audits: unknown[] = [];
  const audit = { record: async (e: unknown) => void audits.push(e) } as unknown as AuditTrail;
  const env: Record<string, number> = {
    PROCESS_GENERATION_BATCH_SIZE: opts.batchSize ?? 500,
    PROCESS_GENERATION_PAUSE_MS: 0,
    PROCESS_GENERATION_MAX_SECONDS: opts.maxSeconds ?? 300,
  };
  const cfg = { get: (k: string) => env[k] } as unknown as ConfigService;
  const uow = new RecordingUow();
  const released = { calls: 0 };
  const inclusion = { releaseWithoutActiveNegotiation: async () => (released.calls++, opts.released ?? 0) } as unknown as InclusionRequestRepository;
  const noticed: number[][] = [];
  const notices = { notifyCreated: async (ids: number[]) => void noticed.push(ids) } as unknown as InclusionNoticeService;
  const useCase = new GenerateCollectionProcessesUseCase(repo, states, uow, audit, clock, cfg, inclusion, notices);
  return { useCase, calls, uow, audits, remaining: batches, released, noticed };
}

describe('GenerateCollectionProcessesUseCase (lotes)', () => {
  beforeAll(() => Logger.overrideLogger(false));
  afterAll(() => Logger.overrideLogger(['log', 'error', 'warn', 'debug', 'verbose']));

  it('repete lotes cheios e pára no primeiro que vem com menos do que o tamanho', async () => {
    const t = setup([batch(500, 500, 40), batch(500, 500, 10), batch(123, 123, 3)]);
    const r = await t.useCase.execute();
    expect(t.calls).toEqual([500, 500, 500]);
    expect(r).toMatchObject({ batches: 3, invoicesLinked: 1123, processesCreated: 53, hasMore: false, stoppedBy: 'DONE' });
  });

  it('sem facturas: um só lote, nada gravado na auditoria', async () => {
    const t = setup([batch(0)]);
    const r = await t.useCase.execute();
    expect(r).toMatchObject({ batches: 1, invoicesLinked: 0, hasMore: false });
    expect(t.audits).toHaveLength(0);
  });

  it('cada lote é uma unidade de trabalho própria, com novas tentativas para erros transitórios', async () => {
    const t = setup([batch(500), batch(10)]);
    await t.useCase.execute();
    // 1.ª: libertar pendências de acordos que terminaram; depois um por lote
    expect(t.uow.runs).toEqual([{ retries: 3 }, { retries: 3 }, { retries: 3 }]);
  });

  it('um lote com facturas que não se ligam não pára o ciclo (não usa invoicesLinked como fim)', async () => {
    const t = setup([batch(500, 0), batch(500, 480), batch(20, 20)]);
    const r = await t.useCase.execute();
    expect(r).toMatchObject({ batches: 3, invoicesLinked: 500, stoppedBy: 'DONE' });
  });

  it('dois lotes cheios seguidos sem progresso: pára em vez de repetir o mesmo lote até ao fim do tempo', async () => {
    const t = setup([batch(500, 0), batch(500, 0), batch(500, 0)]);
    const r = await t.useCase.execute();
    expect(r).toMatchObject({ batches: 2, hasMore: true, stoppedBy: 'NO_PROGRESS' });
    expect(t.remaining).toHaveLength(1);
  });

  it('tempo esgotado: pára entre lotes e indica que há mais', async () => {
    // cada lote "demora" 2 s, limite de 5 s → 3 lotes
    const t = setup([batch(500), batch(500), batch(500), batch(500), batch(500)], { stepMs: 2000, maxSeconds: 5 });
    const r = await t.useCase.execute();
    expect(r).toMatchObject({ batches: 3, invoicesLinked: 1500, hasMore: true, stoppedBy: 'TIME_LIMIT' });
  });

  it('o limite de tempo do chamador (rota HTTP) sobrepõe-se ao da configuração', async () => {
    const t = setup([batch(500), batch(500), batch(500)], { stepMs: 1000 });
    const r = await t.useCase.execute({ maxDurationMs: 1500 });
    expect(r).toMatchObject({ batches: 2, stoppedBy: 'TIME_LIMIT' });
  });

  it('auditoria por lote, só quando liga facturas, com o número do lote', async () => {
    const t = setup([batch(500, 500, 7), batch(500, 0), batch(3, 3, 1)]);
    await t.useCase.execute();
    expect(t.audits).toEqual([
      expect.objectContaining({ action: 'COLLECTION_PROCESSES_GENERATED', payload: { candidates: 500, invoicesLinked: 500, processesCreated: 7, batch: 1 } }),
      expect.objectContaining({ payload: { candidates: 3, invoicesLinked: 3, processesCreated: 1, batch: 3 } }),
    ]);
  });

  it('liberta primeiro as pendências de acordos que terminaram (as facturas entram neste mesmo ciclo)', async () => {
    const t = setup([batch(7)], { released: 7 });
    const r = await t.useCase.execute();
    expect(t.released.calls).toBe(1);
    expect(r).toMatchObject({ pendingReleased: 7, invoicesLinked: 7 });
  });

  it('facturas de devedores com acordo activo: contam como progresso e disparam o email e os avisos', async () => {
    // lote cheio só com pendências (nenhuma ligada): não é "sem progresso"
    const t = setup([batch(500, 0, 0, [1, 2, 3]), batch(500, 0, 0, [4]), batch(10, 10)]);
    const r = await t.useCase.execute();
    expect(r).toMatchObject({ batches: 3, invoicesLinked: 10, invoicesPending: 4, stoppedBy: 'DONE' });
    expect(t.noticed).toEqual([[1, 2, 3], [4]]);
    expect(t.audits).toEqual(
      expect.arrayContaining([expect.objectContaining({ action: 'INVOICE_INCLUSION_PENDING', payload: { requestIds: [1, 2, 3], batch: 1 } })]),
    );
  });
});
