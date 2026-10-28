import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NotificationPublisher } from '@/modules/notifications/domain/notification-publisher.port';
import { InclusionRequestRepository } from '@/modules/processes/domain/inclusion-request';
import { UserRepository } from '@/modules/users/domain/user.repository';
import { AuditTrail } from '@/shared/application/audit-trail.port';
import { Clock } from '@/shared/application/clock.port';
import { ContactRestrictions } from '@/shared/application/contact-restrictions.port';
import { DebtorMessagePayload, MessageTypes, Outbox } from '@/shared/application/outbox.port';
import { UnitOfWork } from '@/shared/application/unit-of-work.port';
import { BusinessRuleError, ConflictError, NotFoundError } from '@/shared/domain/errors';
import {
  agreementCode,
  clientValidationEmail,
  firstDueDate,
  generateClientCode,
  generateClientPin,
  hashClientCode,
  hashClientPin,
  maskEmail,
  termsHash,
  validationExpiry,
} from '../domain/client-validation';
import { ClientDelivery, ClientValidationRepository } from '../domain/client-validation.repository';
import { assertTransition } from '../domain/negotiation-lifecycle';
import { NegotiationRepository } from '../domain/negotiation.repository';
import { InclusionValidator } from './inclusion-requests.use-cases';
import { NegotiationInput } from '../domain/negotiation';

export interface ClientValidationStart {
  linkId: number;
  delivery: ClientDelivery;
  sentTo: string | null;
  expiresAt: Date;
  /** só fora de produção (testes sem servidor de email); em produção o código e o código de confirmação só existem no email */
  code?: string;
  pin?: string;
}

/** Fora de produção o código volta na resposta (como as palavras-passe temporárias): permite testar sem email. */
const revealCode = (cfg: Pick<ConfigService, 'get'>) => cfg.get('NODE_ENV') !== 'production';

/**
 * Validação dos acordos pelo cliente. Corre sempre na transacção de quem chama (criação, aprovação, reenvio,
 * página pública, confirmação de pagamento): email (outbox) e avisos só saem se essa transacção fizer commit.
 */
@Injectable()
export class ClientValidationService {
  private readonly logger = new Logger(ClientValidationService.name);

  constructor(
    private readonly repo: ClientValidationRepository,
    private readonly negotiations: NegotiationRepository,
    private readonly inclusion: InclusionValidator,
    private readonly inclusionRequests: InclusionRequestRepository,
    private readonly outbox: Outbox,
    private readonly restrictions: ContactRestrictions,
    private readonly notifications: NotificationPublisher,
    private readonly users: UserRepository,
    private readonly audit: AuditTrail,
    private readonly clock: Clock,
    private readonly cfg: ConfigService,
  ) {}

  private days(): number {
    return Number(this.cfg.get('NEGOTIATION_CLIENT_VALIDATION_DAYS') ?? 7);
  }

  /** endereço do portal mostrado no email: CLIENT_PORTAL_URL, ou o site do LINK_FORGET_PASSWORD + /acordo */
  portalUrl(): string {
    const explicit = this.cfg.get<string>('CLIENT_PORTAL_URL');
    if (explicit) return explicit.replace(/\/+$/, '');
    try {
      return `${new URL(String(this.cfg.get('LINK_FORGET_PASSWORD'))).origin}/acordo`;
    } catch {
      return 'http://localhost:3000/acordo';
    }
  }

  /** prazo a partir da proposta (antes de gravada): N dias, nunca depois do primeiro pagamento */
  expiryFromInput(input: Pick<NegotiationInput, 'isInstallment' | 'installments' | 'endDate'>): Date {
    const first = input.isInstallment && input.installments?.length
      ? [...input.installments].sort((a, b) => a.dueDate.localeCompare(b.dueDate))[0].dueDate
      : input.endDate;
    const expiresAt = validationExpiry(this.clock.now(), first, this.days());
    if (expiresAt <= this.clock.now()) {
      throw new BusinessRuleError('A data do primeiro pagamento já passou: o cliente não teria tempo para validar. Escolha datas futuras.');
    }
    return expiresAt;
  }

  /** prazo para um acordo que vai agora para o cliente (N dias, nunca depois do primeiro pagamento) */
  async expiryFor(negotiationId: number): Promise<Date> {
    const terms = await this.repo.termsOf(negotiationId);
    if (!terms) throw new NotFoundError('Negociação não encontrada');
    const expiresAt = validationExpiry(this.clock.now(), firstDueDate(terms), this.days());
    if (expiresAt <= this.clock.now()) {
      throw new BusinessRuleError('A data do primeiro pagamento já passou: o cliente já não pode validar estas condições. Crie uma proposta com novas datas.');
    }
    return expiresAt;
  }

  /** Novo link (o anterior deixa de valer) e email ao cliente. Usado ao criar, ao aprovar e ao reenviar. */
  async start(negotiationId: number, byUserId: number | null, kind: 'SENT' | 'RESENT' = 'SENT'): Promise<ClientValidationStart> {
    const neg = await this.negotiations.findForUpdate(negotiationId);
    if (!neg) throw new NotFoundError('Negociação não encontrada');
    if (neg.status !== 'PENDING_CLIENT') throw new BusinessRuleError('O acordo não está à espera da validação do cliente');
    const terms = await this.repo.termsOf(negotiationId);
    if (!terms) throw new NotFoundError('Negociação não encontrada');
    const expiresAt = await this.expiryFor(negotiationId);
    await this.repo.setExpiry(negotiationId, expiresAt);
    await this.repo.supersedeActive(negotiationId);

    const code = generateClientCode();
    const pin = generateClientPin();
    const codeHash = hashClientCode(code);
    const blocked = (await this.restrictions.blocked([terms.debtorId])).get(terms.debtorId)?.has('EMAIL');
    const delivery: ClientDelivery = !terms.debtorEmail ? 'NO_EMAIL' : blocked ? 'BLOCKED' : 'QUEUED';
    const linkId = await this.repo.createLink({
      negotiationId, negotiationVersion: neg.version, codeHash, termsHash: termsHash(terms),
      sentTo: terms.debtorEmail, delivery, expiresAt, createdById: byUserId, pinHash: hashClientPin(codeHash, pin),
    });

    if (delivery === 'QUEUED') {
      const { subject, text } = clientValidationEmail(terms, { code, pin, portalUrl: this.portalUrl(), expiresAt });
      const key = `client-validation:${linkId}`;
      // sensitive: o payload leva o código (segredo) → cifrado em repouso e apagado depois de enviado
      await this.outbox.enqueue<DebtorMessagePayload>({
        type: MessageTypes.DEBTOR_EMAIL, dedupKey: key, sensitive: true,
        payload: { debtorId: terms.debtorId, debtorName: terms.debtorName, processId: null, to: terms.debtorEmail as string, subject, text },
      });
      await this.repo.setOutboxKey(linkId, key);
    } else if (neg.createdById) {
      await this.notifications.publish({
        userId: neg.createdById,
        type: 'negotiation.client_validation_unreachable',
        title: 'Cliente sem forma de validar por email',
        message: `${agreementCode(negotiationId)}: ${delivery === 'NO_EMAIL' ? 'o cliente não tem email registado' : 'o cliente opôs-se a contactos por email'}. O acordo fica à espera da validação; um pagamento confirmado também conta como aceitação.`,
        data: { negotiationId, delivery },
        priority: 'high',
        actionUrl: `/negotiations/${negotiationId}`,
      });
    }
    await this.audit.record({
      action: kind === 'RESENT' ? 'NEGOTIATION_CLIENT_VALIDATION_RESENT' : 'NEGOTIATION_CLIENT_VALIDATION_SENT',
      entity: 'negotiation',
      entityId: negotiationId,
      payload: { linkId, delivery, sentTo: maskEmail(terms.debtorEmail), expiresAt },
    });
    const reveal = revealCode(this.cfg);
    return { linkId, delivery, sentTo: maskEmail(terms.debtorEmail), expiresAt, code: reveal ? code : undefined, pin: reveal ? pin : undefined };
  }

  /**
   * O cliente aceitou (link ou pagamento): o acordo entra em vigor.
   * Renegociação: só agora o acordo anterior passa a RENEGOTIATED e os processos (e as facturas incluídas) passam para este.
   */
  async activate(negotiationId: number, via: 'LINK' | 'PAYMENT', byUserId: number | null): Promise<void> {
    const neg = await this.negotiations.findForUpdate(negotiationId);
    if (!neg) throw new NotFoundError('Negociação não encontrada');
    assertTransition(neg.status, 'ACTIVE');

    if (neg.previousNegotiationId) {
      const prev = await this.negotiations.findForUpdate(neg.previousNegotiationId);
      if (!prev || (prev.status !== 'ACTIVE' && prev.status !== 'BROKEN')) {
        throw new BusinessRuleError(`O acordo anterior já não está em vigor (${prev?.status ?? 'inexistente'}): esta proposta deixou de fazer sentido.`);
      }
      if (prev.status === 'ACTIVE') {
        if ((await this.repo.paymentsSince(prev.id, neg.createdAt)) > 0) {
          throw new BusinessRuleError('O acordo anterior recebeu pagamentos depois desta proposta, por isso o saldo mudou. O seu gestor de cobrança vai enviar uma proposta actualizada.');
        }
        if ((await this.negotiations.paymentSummary(prev.id)).pending > 0) {
          throw new BusinessRuleError('Há pagamentos do acordo anterior por confirmar. Tente de novo mais tarde.');
        }
      }
      if (!(await this.negotiations.markRenegotiated(prev.id, prev.version))) throw new ConflictError('O acordo anterior foi alterado em simultâneo');
      if (prev.status === 'ACTIVE') await this.negotiations.activateProcesses(neg.id);
    }

    // facturas fora do acordo que o cliente aceitou incluir: validação final e associação, só agora
    const reserved = await this.repo.reservedInclusion(neg.id);
    if (reserved.length) {
      const inc = await this.inclusion.validate(neg.id, reserved);
      await this.inclusionRequests.linkToProcess(inc.invoices.map((i) => ({ invoiceId: i.invoiceId, processId: i.processId })));
      await this.inclusionRequests.markIncluded(inc.invoices.map((i) => i.requestId), neg.id);
    }

    await this.repo.markActive(neg.id, via);
    await this.repo.supersedeActive(neg.id);
    await this.audit.record({
      action: 'NEGOTIATION_CLIENT_CONFIRMED',
      entity: 'negotiation',
      entityId: neg.id,
      payload: { via, previousNegotiationId: neg.previousNegotiationId, includedRequests: reserved, byUserId },
    });
    if (neg.createdById) {
      await this.notifications.publish({
        userId: neg.createdById,
        type: 'negotiation.client_confirmed',
        title: 'Cliente confirmou o acordo',
        message: `${agreementCode(neg.id)} foi confirmado pelo cliente${via === 'PAYMENT' ? ' (pagamento)' : ''} e está em vigor.${neg.previousNegotiationId ? ` Substitui ${agreementCode(neg.previousNegotiationId)}.` : ''}`,
        data: { negotiationId: neg.id, via },
        priority: 'medium',
        actionUrl: `/negotiations/${neg.id}`,
      });
    }
    this.logger.log({ negotiationId: neg.id, via }, 'Acordo confirmado pelo cliente');
  }

  /** O cliente recusou. "Não reconheço" é um alerta de possível acordo não autorizado: vai também ao gestor. */
  async reject(negotiationId: number, reason: 'DECLINED' | 'NOT_RECOGNIZED', notes: string | null): Promise<void> {
    const neg = await this.negotiations.findForUpdate(negotiationId);
    if (!neg) throw new NotFoundError('Negociação não encontrada');
    assertTransition(neg.status, 'REJECTED_BY_CLIENT');
    await this.repo.markRejectedByClient(negotiationId, reason, notes);
    await this.endProposal(negotiationId);
    await this.audit.record({ action: 'NEGOTIATION_CLIENT_REJECTED', entity: 'negotiation', entityId: negotiationId, payload: { reason, notes } });

    const code = agreementCode(negotiationId);
    const recipients = new Set<number>();
    if (neg.createdById) recipients.add(neg.createdById);
    if (reason === 'NOT_RECOGNIZED' && neg.createdById) {
      const manager = await this.users.managerOf(neg.createdById);
      if (manager) recipients.add(manager);
    }
    if (recipients.size) {
      await this.notifications.publish(
        [...recipients].map((userId) => ({
          userId,
          type: reason === 'NOT_RECOGNIZED' ? 'negotiation.client_not_recognized' : 'negotiation.client_declined',
          title: reason === 'NOT_RECOGNIZED' ? 'Cliente não reconhece o acordo' : 'Cliente recusou o acordo',
          message:
            reason === 'NOT_RECOGNIZED'
              ? `${code}: o cliente diz que não reconhece esta proposta. Verifique quem a criou e se houve contacto real com o cliente.${notes ? ` Nota do cliente: "${notes}"` : ''}`
              : `${code}: o cliente recusou as condições propostas.${notes ? ` Nota do cliente: "${notes}"` : ''}${neg.previousNegotiationId ? ` O acordo ${agreementCode(neg.previousNegotiationId)} mantém-se.` : ''}`,
          data: { negotiationId, reason },
          priority: 'high' as const,
          actionUrl: `/negotiations/${negotiationId}`,
        })),
      );
    }
  }

  /** acordos à espera do cliente cujo prazo acabou → EXPIRED (job) */
  async expireDue(uow: UnitOfWork): Promise<number> {
    return uow.run(async () => {
      const rows = await this.repo.claimExpired(this.clock.now(), 200);
      for (const r of rows) {
        await this.repo.markExpired(r.id);
        await this.endProposal(r.id, 'EXPIRED');
        await this.audit.record({ action: 'NEGOTIATION_CLIENT_EXPIRED', entity: 'negotiation', entityId: r.id });
      }
      const notes = rows.filter((r) => r.createdById).map((r) => ({
        userId: r.createdById as number,
        type: 'negotiation.client_expired',
        title: 'Acordo expirou sem validação do cliente',
        message: `${agreementCode(r.id)} não foi validado pelo cliente dentro do prazo.${r.previousNegotiationId ? ` O acordo ${agreementCode(r.previousNegotiationId)} mantém-se.` : ' Os processos voltaram à cobrança normal.'}`,
        data: { negotiationId: r.id },
        priority: 'medium' as const,
        actionUrl: `/negotiations/${r.id}`,
      }));
      if (notes.length) await this.notifications.publish(notes);
      return rows.length;
    });
  }

  /** a proposta terminou sem entrar em vigor: processos livres (só se eram dela), prestações e reservas canceladas, link invalidado */
  async endProposal(negotiationId: number, linkStatus: 'SUPERSEDED' | 'EXPIRED' = 'SUPERSEDED'): Promise<void> {
    await this.negotiations.releaseProcessesAndInstallments(negotiationId);
    await this.repo.releaseInclusion(negotiationId);
    await this.repo.supersedeActive(negotiationId, linkStatus);
  }
}
