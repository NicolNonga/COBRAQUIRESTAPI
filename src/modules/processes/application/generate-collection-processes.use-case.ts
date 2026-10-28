import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InvoiceStateCode, ProcessStateCode, StateCatalog } from '@/modules/catalogs/domain/state-catalog.port';
import { AuditTrail } from '@/shared/application/audit-trail.port';
import { Clock } from '@/shared/application/clock.port';
import { UnitOfWork } from '@/shared/application/unit-of-work.port';
import { InclusionRequestRepository } from '../domain/inclusion-request';
import { GenerationBatchResult, GenerationResult, ProcessCommandRepository } from '../domain/process.repository';
import { InclusionNoticeService } from './inclusion-notices.service';

export interface GenerationOptions {
  /** tempo máximo desta execução; o que faltar fica para a próxima (por omissão PROCESS_GENERATION_MAX_SECONDS) */
  maxDurationMs?: number;
}

/** erros transitórios (serialização, deadlock, lock_timeout): o lote é repetido até 3 vezes, com backoff */
const BATCH_RETRIES = 3;
/** lotes cheios seguidos sem ligar nenhuma factura: o lote seguinte seria igual, por isso pára */
const MAX_BATCHES_WITHOUT_PROGRESS = 2;

/**
 * Cria/actualiza processos de cobrança a partir de facturas vencidas, em lotes.
 *
 * Cada lote é uma transacção própria (commit e locks libertados no fim), com no máximo N facturas,
 * as mais antigas primeiro. Se um lote falhar, os anteriores ficam gravados; repetir é seguro (idempotente).
 * Pára quando um lote vem com menos facturas do que o tamanho do lote (era o último) ou quando o tempo acaba.
 *
 * Só faz commit por lote quando é chamado fora de uma transacção (jobs, integração, rota sem transacção do pedido).
 * Dentro de uma transacção já aberta os lotes juntam-se a ela (comportamento antigo, tudo ou nada).
 */
@Injectable()
export class GenerateCollectionProcessesUseCase {
  private readonly logger = new Logger(GenerateCollectionProcessesUseCase.name);

  constructor(
    private readonly processes: ProcessCommandRepository,
    private readonly states: StateCatalog,
    private readonly uow: UnitOfWork,
    private readonly audit: AuditTrail,
    private readonly clock: Clock,
    private readonly cfg: ConfigService,
    private readonly inclusion: InclusionRequestRepository,
    private readonly notices: InclusionNoticeService,
  ) {}

  async execute(options: GenerationOptions = {}): Promise<GenerationResult> {
    const batchSize = Number(this.cfg.get('PROCESS_GENERATION_BATCH_SIZE') ?? 500);
    const pauseMs = Number(this.cfg.get('PROCESS_GENERATION_PAUSE_MS') ?? 50);
    const maxDurationMs = options.maxDurationMs ?? Number(this.cfg.get('PROCESS_GENERATION_MAX_SECONDS') ?? 300) * 1000;

    const overdue = await this.states.invoiceStateId(InvoiceStateCode.OVERDUE);
    // o processo nasce REGISTADO; passa a "Em cobrança" quando a cobrança arranca
    const registered = await this.states.processStateId(ProcessStateCode.REGISTERED);

    const started = this.clock.now().getTime();
    const total: GenerationResult = {
      processesCreated: 0, invoicesLinked: 0, invoicesPending: 0, pendingReleased: 0, batches: 0, hasMore: false, stoppedBy: 'DONE', durationMs: 0,
    };
    // acordos que terminaram desde a última execução: as pendências fecham e as facturas voltam a ser candidatas (entram já neste ciclo)
    total.pendingReleased = await this.uow.run(() => this.inclusion.releaseWithoutActiveNegotiation(), { retries: BATCH_RETRIES });
    let slowestBatchMs = 0;
    let withoutProgress = 0;

    for (;;) {
      const batchStarted = this.clock.now().getTime();
      const r = await this.uow.run(() => this.runBatch(overdue, registered, batchSize, total.batches + 1), { retries: BATCH_RETRIES });
      const batchMs = this.clock.now().getTime() - batchStarted;
      slowestBatchMs = Math.max(slowestBatchMs, batchMs);
      total.batches++;
      total.processesCreated += r.processesCreated;
      total.invoicesLinked += r.invoicesLinked;
      total.invoicesPending += r.invoicesPending;
      this.logger.debug({ batch: total.batches, candidates: r.candidates, invoicesLinked: r.invoicesLinked, invoicesPending: r.invoicesPending, batchMs }, 'Lote de geração de processos');

      // último lote: apanhou menos do que cabia (não usar invoicesLinked, que pode ser 0 num lote com facturas problemáticas)
      if (r.candidates < batchSize) break;

      withoutProgress = r.invoicesLinked + r.invoicesPending === 0 ? withoutProgress + 1 : 0;
      if (withoutProgress >= MAX_BATCHES_WITHOUT_PROGRESS) {
        // com a mesma ordenação, o próximo lote apanharia as mesmas facturas: parar em vez de repetir até ao fim do tempo
        total.stoppedBy = 'NO_PROGRESS';
        total.hasMore = true;
        this.logger.warn({ batches: total.batches, batchSize }, 'Geração de processos parada: lotes cheios sem nenhuma factura ligada');
        break;
      }
      if (this.clock.now().getTime() - started >= maxDurationMs) {
        total.stoppedBy = 'TIME_LIMIT';
        total.hasMore = true;
        break;
      }
      if (pauseMs > 0) await new Promise((resolve) => setTimeout(resolve, pauseMs)); // folga para as outras transacções e a réplica
    }

    total.durationMs = this.clock.now().getTime() - started;
    if (total.invoicesLinked > 0 || total.invoicesPending > 0 || total.pendingReleased > 0 || total.hasMore) {
      // tempo médio por lote: o alvo é 0,5–2 s; ajustar PROCESS_GENERATION_BATCH_SIZE a partir daqui
      this.logger.log({ ...total, batchSize, avgBatchMs: Math.round(total.durationMs / total.batches), slowestBatchMs }, 'Processos de cobrança gerados');
    }
    return total;
  }

  private async runBatch(overdue: number, registered: number, batchSize: number, batch: number): Promise<GenerationBatchResult> {
    const r = await this.processes.generateFromOverdueInvoices(overdue, registered, batchSize);
    if (r.invoicesLinked > 0) {
      const { candidates, processesCreated, invoicesLinked } = r;
      await this.audit.record({ action: 'COLLECTION_PROCESSES_GENERATED', entity: 'process', payload: { candidates, processesCreated, invoicesLinked, batch } });
    }
    if (r.invoicesPending > 0) {
      await this.audit.record({ action: 'INVOICE_INCLUSION_PENDING', entity: 'invoice_inclusion_request', payload: { requestIds: r.pendingRequestIds, batch } });
      // email informativo e aviso ao agente/responsável: na mesma transacção (só saem se o lote fizer commit)
      await this.notices.notifyCreated(r.pendingRequestIds);
    }
    return r;
  }
}
