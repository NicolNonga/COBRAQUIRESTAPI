import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NotificationPublisher } from '@/modules/notifications/domain/notification-publisher.port';
import { Clock } from '@/shared/application/clock.port';
import { ContactRestrictions } from '@/shared/application/contact-restrictions.port';
import { DebtorMessagePayload, MessageTypes, Outbox, OutboxMessageInput } from '@/shared/application/outbox.port';
import { UnitOfWork } from '@/shared/application/unit-of-work.port';
import { inclusionEscalationNotices, inclusionInternalNotices, inclusionNoticeEmail } from '../domain/inclusion-notice';
import { InclusionNoticeRow, InclusionNoticeStatus, InclusionRequestRepository } from '../domain/inclusion-request';

/**
 * Avisos das pendências de inclusão. Corre na transacção de quem as criou (o lote da geração):
 * o email (outbox) e as notificações só saem se o lote fizer commit.
 */
@Injectable()
export class InclusionNoticeService {
  constructor(
    private readonly requests: InclusionRequestRepository,
    private readonly outbox: Outbox,
    private readonly notifications: NotificationPublisher,
    private readonly restrictions: ContactRestrictions,
  ) {}

  /** email informativo ao cliente (um por devedor) e aviso ao agente e ao responsável do acordo */
  async notifyCreated(requestIds: number[]): Promise<void> {
    const rows = await this.requests.noticeRows(requestIds);
    if (!rows.length) return;

    const byDebtor = new Map<number, InclusionNoticeRow[]>();
    for (const r of rows) byDebtor.set(r.debtorId, [...(byDebtor.get(r.debtorId) ?? []), r]);
    const blocked = await this.restrictions.blocked([...byDebtor.keys()]);

    const outcome = new Map<number, InclusionNoticeStatus>();
    const emails: OutboxMessageInput<DebtorMessagePayload>[] = [];
    for (const [debtorId, items] of byDebtor) {
      const [first] = items;
      const status: InclusionNoticeStatus = !first.debtorEmail ? 'NO_EMAIL' : blocked.get(debtorId)?.has('EMAIL') ? 'BLOCKED' : 'QUEUED';
      for (const i of items) outcome.set(i.requestId, status);
      if (status !== 'QUEUED') continue;
      const { subject, text } = inclusionNoticeEmail(items);
      emails.push({
        type: MessageTypes.DEBTOR_EMAIL,
        dedupKey: `inclusion-notice:${items[0].requestId}`,
        payload: { debtorId, debtorName: first.debtorName, processId: first.processId, to: first.debtorEmail as string, subject, text },
      });
    }
    if (emails.length) await this.outbox.enqueueMany(emails);
    for (const status of ['QUEUED', 'NO_EMAIL', 'BLOCKED'] as const) {
      await this.requests.setNoticeStatus([...outcome].filter(([, s]) => s === status).map(([id]) => id), status);
    }

    const notices = inclusionInternalNotices(rows, outcome);
    if (notices.length) {
      await this.notifications.publish(
        notices.map((n) => ({
          userId: n.userId,
          type: 'negotiation.inclusion_pending',
          title: n.title,
          message: n.message,
          data: { negotiationId: n.negotiationId, processId: n.processId, requestIds: n.requestIds },
          priority: 'high' as const,
          actionUrl: `/negotiations/${n.negotiationId}?tab=pendentes`,
        })),
      );
    }
  }
}

/**
 * Escalada ao gestor: pendências sem decisão há INCLUSION_ESCALATION_DAYS dias (por omissão 3).
 * Cada pendência é escalada uma só vez (volta a contar se o agente a reabrir).
 */
@Injectable()
export class EscalateInclusionRequestsUseCase {
  constructor(
    private readonly requests: InclusionRequestRepository,
    private readonly notifications: NotificationPublisher,
    private readonly uow: UnitOfWork,
    private readonly clock: Clock,
    private readonly cfg: ConfigService,
  ) {}

  async execute(): Promise<{ escalated: number; notified: number }> {
    const days = Number(this.cfg.get('INCLUSION_ESCALATION_DAYS') ?? 3);
    const before = new Date(this.clock.now().getTime() - days * 86_400_000);
    return this.uow.run(async () => {
      const rows = await this.requests.claimToEscalate(before, 500);
      if (!rows.length) return { escalated: 0, notified: 0 };
      const notices = inclusionEscalationNotices(rows, days);
      if (notices.length) {
        await this.notifications.publish(
          notices.map((n) => ({
            userId: n.userId,
            type: 'negotiation.inclusion_escalated',
            title: 'Facturas à espera de contacto',
            message: n.message,
            data: { requestIds: n.requestIds, negotiationId: n.negotiationId },
            priority: 'high' as const,
            actionUrl: `/negotiations/${n.negotiationId}?tab=pendentes`,
          })),
        );
      }
      // marcadas mesmo sem destinatário (sem gestor nem responsável): não voltam a ser tentadas a cada execução
      await this.requests.markEscalated(rows.map((r) => r.requestId));
      return { escalated: rows.length, notified: notices.length };
    });
  }
}
