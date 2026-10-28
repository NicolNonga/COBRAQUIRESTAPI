import { Injectable } from '@nestjs/common';
import { Clock } from '@/shared/application/clock.port';
import { UnitOfWork } from '@/shared/application/unit-of-work.port';
import { BusinessRuleError, NotFoundError } from '@/shared/domain/errors';
import { maskEmail } from '../domain/client-validation';
import { ClientLinkView, ClientValidationRepository } from '../domain/client-validation.repository';
import { NegotiationRepository } from '../domain/negotiation.repository';
import { ClientValidationService, ClientValidationStart } from './client-validation.service';

/** reenvios por acordo em 24 h (não encher a caixa do cliente nem permitir abusos) */
export const MAX_SENDS_PER_DAY = 3;

export interface ClientValidationStatus {
  negotiationId: number;
  status: string;
  expiresAt: Date | null;
  confirmedAt: Date | null;
  confirmedVia: string | null;
  rejectedAt: Date | null;
  rejectionReason: string | null;
  rejectionNotes: string | null;
  expiredAt: Date | null;
  /** envios ainda possíveis nas próximas 24 h */
  sendsLeft: number;
  links: Array<Omit<ClientLinkView, 'termsHash' | 'negotiationVersion' | 'pinHash'>>;
}

/** O que aconteceu à validação: links enviados, estado do email na fila, tentativas, decisão. */
@Injectable()
export class ClientValidationStatusUseCase {
  constructor(
    private readonly repo: ClientValidationRepository,
    private readonly negotiations: NegotiationRepository,
    private readonly uow: UnitOfWork,
    private readonly clock: Clock,
  ) {}

  execute(negotiationId: number): Promise<ClientValidationStatus> {
    return this.uow.run(async () => {
      const neg = await this.negotiations.findForUpdate(negotiationId);
      if (!neg) throw new NotFoundError('Negociação não encontrada');
      const links = await this.repo.linksOf(negotiationId);
      const sent24h = await this.repo.linksCreatedSince(negotiationId, new Date(this.clock.now().getTime() - 86_400_000));
      return {
        negotiationId,
        status: neg.status,
        expiresAt: neg.clientValidationExpiresAt,
        confirmedAt: neg.clientConfirmedAt,
        confirmedVia: neg.clientConfirmationVia,
        rejectedAt: neg.clientRejectedAt,
        rejectionReason: neg.clientRejectionReason,
        rejectionNotes: neg.clientRejectionNotes,
        expiredAt: neg.expiredAt,
        sendsLeft: neg.status === 'PENDING_CLIENT' ? Math.max(0, MAX_SENDS_PER_DAY - sent24h) : 0,
        // o email completo nunca sai daqui: o agente pede ao cliente que diga o seu e compara
        links: links.map(({ termsHash: _t, negotiationVersion: _v, pinHash: _p, ...l }) => ({ ...l, sentTo: maskEmail(l.sentTo) })),
      };
    });
  }
}

/** "O cliente diz que não recebeu": novo link (o anterior deixa de valer) e novo email. */
@Injectable()
export class ResendClientValidationUseCase {
  constructor(
    private readonly repo: ClientValidationRepository,
    private readonly negotiations: NegotiationRepository,
    private readonly service: ClientValidationService,
    private readonly uow: UnitOfWork,
    private readonly clock: Clock,
  ) {}

  execute(negotiationId: number, userId: number): Promise<ClientValidationStart> {
    return this.uow.run(async () => {
      const neg = await this.negotiations.findForUpdate(negotiationId);
      if (!neg) throw new NotFoundError('Negociação não encontrada');
      if (neg.status !== 'PENDING_CLIENT') throw new BusinessRuleError('Este acordo já não está à espera da validação do cliente');
      const sent24h = await this.repo.linksCreatedSince(negotiationId, new Date(this.clock.now().getTime() - 86_400_000));
      if (sent24h >= MAX_SENDS_PER_DAY) {
        throw new BusinessRuleError(`Já foram feitos ${MAX_SENDS_PER_DAY} envios nas últimas 24 horas. Confirme o email do cliente e tente amanhã.`);
      }
      return this.service.start(negotiationId, userId, 'RESENT');
    });
  }
}

/** Job: acordos à espera do cliente cujo prazo acabou → EXPIRED (processos e facturas reservadas libertados). */
@Injectable()
export class ExpireClientValidationsUseCase {
  constructor(private readonly service: ClientValidationService, private readonly uow: UnitOfWork) {}

  execute(): Promise<number> {
    return this.service.expireDue(this.uow);
  }
}
