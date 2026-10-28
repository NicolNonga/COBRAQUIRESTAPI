import { Injectable } from '@nestjs/common';
import { NotificationPublisher } from '@/modules/notifications/domain/notification-publisher.port';
import {
  assertInclusionDecision,
  InclusionChannel,
  InclusionDecision,
  InclusionRequestRepository,
  InclusionRequestView,
  OPEN_INCLUSION_STATUSES,
} from '@/modules/processes/domain/inclusion-request';
import { AuditTrail } from '@/shared/application/audit-trail.port';
import { UnitOfWork } from '@/shared/application/unit-of-work.port';
import { BusinessRuleError, NotFoundError } from '@/shared/domain/errors';
import { Money } from '@/shared/domain/money';
import { NegotiationRepository } from '../domain/negotiation.repository';

export interface InclusionDecisionInput {
  requestIds: number[];
  decision: InclusionDecision;
  /** obrigatório ao registar a resposta do cliente; opcional ao reabrir */
  channel?: InclusionChannel;
  notes: string;
}

export interface IncludedInvoice {
  requestId: number;
  invoiceId: number;
  reference: string;
  processId: number;
  amount: string;
}

/** Facturas fora do acordo (pendentes e histórico) com um resumo por estado. */
@Injectable()
export class ListInclusionRequestsUseCase {
  constructor(private readonly requests: InclusionRequestRepository, private readonly uow: UnitOfWork) {}

  execute(negotiationId: number): Promise<{ items: InclusionRequestView[]; summary: Record<string, number>; openAmount: string }> {
    return this.uow.run(async () => {
      const items = await this.requests.listForNegotiation(negotiationId);
      const summary: Record<string, number> = {};
      let open = Money.of('0');
      for (const i of items) {
        summary[i.status] = (summary[i.status] ?? 0) + 1;
        if (OPEN_INCLUSION_STATUSES.includes(i.status)) open = open.plus(i.amount);
      }
      return { items, summary, openAmount: open.toString() };
    });
  }
}

/**
 * O agente regista a resposta do cliente (Aceita / Não aceita / Sem resposta) ou reabre a pendência.
 * A nota é obrigatória: é a prova da confirmação (o email ao cliente não pede consentimento).
 */
@Injectable()
export class DecideInclusionRequestsUseCase {
  constructor(
    private readonly requests: InclusionRequestRepository,
    private readonly negotiations: NegotiationRepository,
    private readonly notifications: NotificationPublisher,
    private readonly uow: UnitOfWork,
    private readonly audit: AuditTrail,
  ) {}

  async execute(negotiationId: number, input: InclusionDecisionInput, userId: number) {
    if (input.decision !== 'PENDING' && !input.channel) throw new BusinessRuleError('Indique como falou (ou tentou falar) com o cliente');
    const ids = [...new Set(input.requestIds)].sort((a, b) => a - b);
    return this.uow.run(async () => {
      const neg = await this.negotiations.findForUpdate(negotiationId);
      if (!neg) throw new NotFoundError('Negociação não encontrada');
      if (neg.status !== 'ACTIVE' && neg.status !== 'PENDING_APPROVAL' && neg.status !== 'PENDING_CLIENT') {
        throw new BusinessRuleError('O acordo já não está activo: as facturas pendentes voltam ao processo pelo fluxo normal');
      }
      const locked = await this.requests.lockForNegotiation(negotiationId, ids);
      const missing = ids.filter((id) => !locked.some((l) => l.id === id));
      if (missing.length) throw new NotFoundError('Pendências não encontradas neste acordo', { requestIds: missing });
      for (const r of locked) assertInclusionDecision(r.status, input.decision);

      await this.requests.decide(ids, input.decision, { userId, channel: input.channel ?? 'OTHER', notes: input.notes.trim() });
      await this.audit.record({
        action: input.decision === 'PENDING' ? 'INVOICE_INCLUSION_REOPENED' : 'INVOICE_INCLUSION_DECIDED',
        entity: 'negotiation',
        entityId: negotiationId,
        payload: { requestIds: ids, invoiceIds: locked.map((l) => l.invoiceId), from: locked.map((l) => l.status), decision: input.decision, channel: input.channel ?? null, notes: input.notes.trim() },
      });

      // o cliente aceitou: quem é responsável pelo acordo fica a saber que pode avançar com a inclusão
      if (input.decision === 'ACCEPTED' && neg.createdById && neg.createdById !== userId) {
        await this.notifications.publish({
          userId: neg.createdById,
          type: 'negotiation.inclusion_accepted',
          title: 'Cliente aceitou incluir facturas',
          message: `O cliente aceitou incluir ${ids.length === 1 ? '1 factura' : `${ids.length} facturas`} no acordo #${negotiationId}. A inclusão faz-se por renegociação.`,
          data: { negotiationId, requestIds: ids },
          priority: 'medium',
          actionUrl: `/negotiations/${negotiationId}?tab=pendentes`,
        });
      }
      return { negotiationId, requestIds: ids, status: input.decision };
    });
  }
}

/**
 * Validação final antes de incluir (na transacção da renegociação, com as linhas bloqueadas):
 * pendência aceite e do acordo; factura ainda vencida, por pagar, sem disputa aberta, fora de qualquer processo
 * e do mesmo devedor; processo do acordo (aberto e com o acordo activo — garantido por lockForNegotiation).
 */
@Injectable()
export class InclusionValidator {
  constructor(private readonly requests: InclusionRequestRepository) {}

  async validate(negotiationId: number, requestIds: number[]): Promise<{ invoices: IncludedInvoice[]; total: string }> {
    const ids = [...new Set(requestIds)].sort((a, b) => a - b);
    if (!ids.length) return { invoices: [], total: '0.00' };
    const locked = await this.requests.lockForNegotiation(negotiationId, ids);
    const missing = ids.filter((id) => !locked.some((l) => l.id === id));
    if (missing.length) throw new NotFoundError('Pendências não encontradas neste acordo (ou o acordo já não está activo)', { requestIds: missing });

    const invoices = await this.requests.lockInvoices(locked.map((l) => l.invoiceId));
    const problems: string[] = [];
    const out: IncludedInvoice[] = [];
    let total = Money.of('0');
    for (const r of locked) {
      const inv = invoices.find((i) => i.invoiceId === r.invoiceId);
      const ref = inv?.reference ?? `#${r.invoiceId}`;
      if (r.status !== 'ACCEPTED') problems.push(`${ref}: o cliente ainda não aceitou (estado ${r.status})`);
      if (!inv) {
        problems.push(`${ref}: factura não encontrada`);
        continue;
      }
      if (inv.stateCode !== 'OVERDUE') problems.push(`${ref}: já não está vencida por pagar (estado ${inv.stateCode})`);
      if (inv.inDispute) problems.push(`${ref}: tem uma disputa aberta`);
      if (inv.inProcess || inv.linkedProcessId != null) problems.push(`${ref}: já foi associada a um processo`);
      if (inv.debtorId !== r.debtorId) problems.push(`${ref}: pertence a outro devedor`);
      out.push({ requestId: r.id, invoiceId: inv.invoiceId, reference: inv.reference, processId: r.processId, amount: inv.amount });
      total = total.plus(inv.amount);
    }
    if (problems.length) throw new BusinessRuleError(`Não é possível incluir: ${problems.join('; ')}`, { problems });
    return { invoices: out, total: total.toString() };
  }
}
