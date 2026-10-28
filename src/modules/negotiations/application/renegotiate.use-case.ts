import { Money } from '@/shared/domain/money';
import { Inject, Injectable } from '@nestjs/common';
import { AuditTrail } from '@/shared/application/audit-trail.port';
import { Clock } from '@/shared/application/clock.port';
import { UnitOfWork } from '@/shared/application/unit-of-work.port';
import { BusinessRuleError, ConflictError, NotFoundError } from '@/shared/domain/errors';
import { FinancialCalculator } from '../domain/financial-calculator';
import { NegotiationInput, NegotiationPolicy } from '../domain/negotiation';
import {
  assertTransition,
  computeRenegotiationBalance,
  NEGOTIATION_SETTINGS,
  NegotiationSettings,
  RenegotiationBalance,
  requiresApproval,
} from '../domain/negotiation-lifecycle';
import { Negotiation, NegotiationRepository } from '../domain/negotiation.repository';
import { ApprovalRequestNotifier } from './approval-request.notifier';
import { IncludedInvoice, InclusionValidator } from './inclusion-requests.use-cases';
import { ClientValidationService } from './client-validation.service';
import { ClientValidationRepository } from '../domain/client-validation.repository';
import { luandaToday } from './negotiation-lifecycle.use-cases';

export type RenegotiationInput = Omit<NegotiationInput, 'debtAmount' | 'processIds'> & {
  /** pendências de inclusão aceites pelo cliente: as facturas entram no novo acordo (saldo = saldo actual + facturas) */
  includeRequestIds?: number[];
};

@Injectable()
export class RenegotiationBalanceUseCase {
  constructor(
    private readonly repo: NegotiationRepository,
    private readonly calc: FinancialCalculator,
    private readonly clock: Clock,
    @Inject(NEGOTIATION_SETTINGS) private readonly settings: NegotiationSettings,
    private readonly uow: UnitOfWork,
    private readonly inclusion: InclusionValidator,
  ) {}

  /**
   * Saldo actual para renegociar (capital em aberto + multa + juros), com detalhe por prestação.
   * Leitura numa transacção: o findForUpdate usa lock de linha e o TypeORM exige transacção aberta
   * (sem ela dava 500 "An open transaction is required for pessimistic lock").
   */
  /** Com `includeRequestIds`: valida as pendências (como na inclusão) e soma as facturas ao saldo. */
  execute(id: number, includeRequestIds: number[] = []): Promise<RenegotiationBalance & { negotiationId: number; status: string; includedInvoices: IncludedInvoice[]; includedTotal: string; totalWithIncluded: string }> {
    return this.uow.run(async () => {
      const neg = await this.repo.findForUpdate(id);
      if (!neg) throw new NotFoundError('Negociação não encontrada');
      assertTransition(neg.status, 'RENEGOTIATED');
      const bal = await this.compute(neg);
      const inc = await this.inclusion.validate(id, includeRequestIds);
      return {
        negotiationId: id,
        status: neg.status,
        ...bal,
        includedInvoices: inc.invoices,
        includedTotal: inc.total,
        totalWithIncluded: Money.of(bal.total).plus(inc.total).toString(),
      };
    });
  }

  async compute(neg: Negotiation): Promise<RenegotiationBalance> {
    const open = await this.repo.openInstallments(neg.id);
    // à vista: abate o que já foi pago (alocações confirmadas)
    const base = neg.isInstallment ? neg : { ...neg, finalAmount: Money.of(neg.finalAmount).minus((await this.repo.paymentSummary(neg.id)).allocated).toString() };
    return computeRenegotiationBalance(this.calc, base, open, luandaToday(this.clock), this.settings.lateMonthlyInterestPercent);
  }
}

/**
 * Renegociação atómica (uma transacção, Idempotency-Key no controller):
 *  1. bloqueia o acordo anterior (FOR UPDATE) — tem de estar ACTIVE ou BROKEN;
 *  2. calcula no servidor o saldo de abertura ("inclui tudo") — o cliente não o pode forjar;
 *  3. valida a nova proposta com as mesmas regras de uma negociação normal;
 *  4. novo acordo (proposta) com previous_negotiation_id e os mesmos processos; aprovação só acima do limite;
 *  5. o cliente valida (email com link): só então o anterior passa a RENEGOTIATED. Até lá continua em vigor.
 * Dois pedidos simultâneos: o segundo espera o lock e falha (já RENEGOTIATED); o índice único
 * em previous_negotiation_id é a última barreira.
 */
@Injectable()
export class RenegotiateUseCase {
  constructor(
    private readonly repo: NegotiationRepository,
    private readonly balance: RenegotiationBalanceUseCase,
    private readonly policy: NegotiationPolicy,
    private readonly approvalNotifier: ApprovalRequestNotifier,
    private readonly clock: Clock,
    private readonly uow: UnitOfWork,
    private readonly audit: AuditTrail,
    @Inject(NEGOTIATION_SETTINGS) private readonly settings: NegotiationSettings,
    private readonly inclusion: InclusionValidator,
    private readonly clientValidation: ClientValidationService,
    private readonly clientRepo: ClientValidationRepository,
  ) {}

  execute(previousId: number, { includeRequestIds = [], ...input }: RenegotiationInput, userId: number) {
    return this.uow.run(async () => {
      const prev = await this.repo.findForUpdate(previousId);
      if (!prev) throw new NotFoundError('Negociação não encontrada');
      assertTransition(prev.status, 'RENEGOTIATED');
      const pays = await this.repo.paymentSummary(previousId);
      if (pays.pending > 0) {
        throw new BusinessRuleError(`Há ${pays.pending} pagamento(s) pendente(s) de confirmação neste acordo. Confirme ou anule antes de renegociar.`);
      }

      const bal = await this.balance.compute(prev);
      // inclusão de facturas aceites pelo cliente: validação final com as linhas bloqueadas (só com o acordo ACTIVE)
      if (includeRequestIds.length && prev.status !== 'ACTIVE') {
        throw new BusinessRuleError('Só é possível incluir facturas num acordo activo');
      }
      const inc = await this.inclusion.validate(previousId, includeRequestIds);
      const processIds = await this.repo.processIdsOf(previousId);
      const debtAmount = Money.of(bal.total).plus(inc.total).toString();
      const full: NegotiationInput = { ...input, debtAmount, processIds };
      this.policy.validate(full, luandaToday(this.clock)); // desconto/total validados sobre o NOVO saldo

      // O acordo anterior continua em vigor até o cliente confirmar esta proposta: a troca (anterior → RENEGOTIATED,
      // processos e facturas incluídas → este) é feita na confirmação (ClientValidationService.activate).
      const pending = requiresApproval(input.discountRate, this.settings);
      const neg = await this.repo.create(full, userId, {
        status: pending ? 'PENDING_APPROVAL' : 'PENDING_CLIENT',
        previousNegotiationId: previousId,
        // anterior quebrado: os processos já estão livres e ficam reservados a esta proposta
        processesActive: prev.status !== 'ACTIVE',
        clientValidationExpiresAt: pending ? null : this.clientValidation.expiryFromInput(full),
      });
      if (pending) await this.approvalNotifier.notify(neg.id, userId, input.discountRate, previousId);
      // facturas aceites pelo cliente: ficam reservadas a esta proposta; só entram no processo quando o cliente confirmar
      await this.clientRepo.reserveInclusion(inc.invoices.map((i) => i.requestId), neg.id);
      const clientValidation = pending ? null : await this.clientValidation.start(neg.id, userId);

      await this.audit.record({
        action: 'NEGOTIATION_RENEGOTIATED',
        entity: 'negotiation',
        entityId: neg.id,
        payload: {
          previousId, previousStatus: prev.status, openingBalance: bal, newStatus: neg.status, finalAmount: neg.finalAmount,
          includedInvoices: inc.invoices, includedTotal: inc.total, debtAmount,
        },
      });
      return { id: neg.id, status: neg.status, openingBalance: bal, includedInvoices: inc.invoices, debtAmount, clientValidation };
    });
  }
}
