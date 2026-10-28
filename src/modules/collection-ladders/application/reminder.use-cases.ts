import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { P } from '@/modules/access-control/domain/permission-catalog';
import { PolicyRepository } from '@/modules/collection-policies/domain/policy.repository';
import { NotificationPublisher } from '@/modules/notifications/domain/notification-publisher.port';
import { NewNotification } from '@/modules/notifications/domain/notification.repository';
import { AuditTrail } from '@/shared/application/audit-trail.port';
import { AuthenticatedUser } from '@/shared/application/authenticated-user';
import { Clock } from '@/shared/application/clock.port';
import { ContactRestrictions, MessageChannel } from '@/shared/application/contact-restrictions.port';
import { DebtorMessagePayload, MessageTypes, Outbox, OutboxMessageInput } from '@/shared/application/outbox.port';
import { resolveTeamScope } from '@/shared/application/team-scope';
import { UnitOfWork } from '@/shared/application/unit-of-work.port';
import { NotFoundError } from '@/shared/domain/errors';
import { PageRequest } from '@/shared/domain/pagination';
import {
  channelsOf, DueReminder, groupReminders, intervalAllows, REMINDER_ANCHORS, ReminderConfigInput, ReminderGroup, ReminderHistoryFilter, ReminderStatus, ReminderStore,
  REMINDER_VARIABLES, reminderVars, renderReminder, validateReminderConfig, whenLabel,
} from '../domain/reminder';
import { luandaToday } from './luanda-date';

/** Onde o agente decide os lembretes de parcelas (ecrã do frontend). */
export const PENDING_REMINDERS_URL = '/ladders/reminders';

@Injectable()
export class ReminderConfigUseCase {
  constructor(private readonly store: ReminderStore, private readonly policies: PolicyRepository, private readonly uow: UnitOfWork, private readonly audit: AuditTrail) {}

  async get() {
    const policy = await this.policies.get();
    if (!policy) throw new NotFoundError('A régua de cobrança ainda não foi definida');
    return {
      ...(await this.store.config()),
      allowedChannels: policy.allowedDebtorChannels,
      minDaysBetweenDebtorMessages: policy.minDaysBetweenDebtorMessages,
      variables: REMINDER_VARIABLES,
      anchors: REMINDER_ANCHORS,
    };
  }

  save(raw: ReminderConfigInput) {
    return this.uow.run(async () => {
      const policy = await this.policies.get();
      if (!policy) throw new NotFoundError('A régua de cobrança ainda não foi definida');
      const input = validateReminderConfig(raw, policy.allowedDebtorChannels);
      const r = await this.store.saveConfig(input);
      await this.audit.record({
        action: 'REMINDER_RULES_CHANGED', entity: 'collection_policy', entityId: 1,
        payload: { ...r, normalEnabled: input.normalEnabled, negotiationEnabled: input.negotiationEnabled, rules: input.rules.length },
      });
      return r;
    });
  }
}

export interface ReminderDispatch {
  outbox: OutboxMessageInput<DebtorMessagePayload>[];
  suppressed: number[];
  noContact: number[];
}

/** Mensagem ao devedor de um grupo (1 por canal), respeitando a oposição e a falta de contacto. */
export const dispatchToDebtor = (g: ReminderGroup, blocked: Set<MessageChannel> | undefined): ReminderDispatch => {
  const ids = g.items.map((i) => i.executionId);
  const vars = reminderVars(g);
  const text = renderReminder(g.rule.messageTemplate, vars);
  const base = { debtorId: g.debtor.debtorId, debtorName: g.debtor.debtorName, processId: g.items[0].processId, reminderExecutionIds: ids, text };
  const out: OutboxMessageInput<DebtorMessagePayload>[] = [];
  let opposed = false;
  for (const ch of channelsOf(g.rule.channel)) {
    const to = ch === 'EMAIL' ? g.debtor.debtorEmail : g.debtor.debtorPhone;
    if (!to) continue;
    if (blocked?.has(ch)) {
      opposed = true;
      continue;
    }
    // a chave inclui a 1.ª execução: se o motor reagrupar depois de um cancelamento, a nova mensagem não é tomada por repetida
    out.push(
      ch === 'EMAIL'
        ? { type: MessageTypes.DEBTOR_EMAIL, dedupKey: `reminder:${ids[0]}:email`, payload: { ...base, to, subject: renderReminder(g.rule.subject || g.rule.title, vars) } }
        : { type: MessageTypes.DEBTOR_SMS, dedupKey: `reminder:${ids[0]}:sms`, payload: { ...base, to } },
    );
  }
  if (out.length) return { outbox: out, suppressed: [], noContact: [] };
  return opposed ? { outbox: [], suppressed: ids, noContact: [] } : { outbox: [], suppressed: [], noContact: ids };
};

const summary = (g: ReminderGroup) => {
  const v = reminderVars(g);
  if (g.rule.anchor === 'COLLECTION_START') return `${g.debtor.debtorName}: ${g.items.map((i) => i.targetLabel).join(', ')} — ${v.valor}, ${v.dias_em_cobranca} dias em cobrança`;
  return `${g.debtor.debtorName}: ${g.items.length === 1 ? g.items[0].targetLabel : `${g.items.length} ${g.rule.context === 'NORMAL' ? 'facturas' : 'parcelas'}`} — ${v.valor}, vencimento ${v.data_vencimento}`;
};

/**
 * Motor da régua de cobrança (corre no mesmo job dos planos de tarefas).
 * Numa só transacção: regista as execuções (trava contra duplicados), enfileira as mensagens ao cliente e os alertas internos.
 *  - cada cliente só recebe de uma parte (com acordo em vigor → parcelas; sem acordo → cobrança normal);
 *  - parcelas saem sozinhas, salvo clientes da lista de excepções (ficam à espera do agente);
 *  - intervalo mínimo entre mensagens ao mesmo cliente (regras gerais): o que vier antes do tempo não sai (SKIPPED_INTERVAL);
 *  - destinatários por linha: cliente, agente, gestor.
 */
@Injectable()
export class RunRemindersUseCase {
  private readonly logger = new Logger(RunRemindersUseCase.name);
  private readonly catchUp: number;

  constructor(
    private readonly store: ReminderStore,
    private readonly restrictions: ContactRestrictions,
    private readonly notifications: NotificationPublisher,
    private readonly outbox: Outbox,
    private readonly clock: Clock,
    private readonly uow: UnitOfWork,
    private readonly audit: AuditTrail,
    cfg: ConfigService,
  ) {
    this.catchUp = Number(cfg.get('LADDER_CATCHUP_DAYS', 2));
  }

  execute() {
    const today = luandaToday(this.clock.now());
    return this.uow.run(async () => {
      const rows: DueReminder[] = [
        ...(await this.store.claimNormal(today, this.catchUp)),
        ...(await this.store.claimCollectionStart(today, this.catchUp)),
        ...(await this.store.claimNegotiation(today, this.catchUp)),
      ];
      if (!rows.length) return { today, reminders: 0 };
      // primeiro o mais atrasado: se o intervalo mínimo só deixar sair uma mensagem por cliente, sai a mais urgente
      const groups = groupReminders(rows).sort((a, b) => Number(b.rule.offsetDays) - Number(a.rule.offsetDays) || a.rule.ruleId - b.rule.ruleId);
      const debtorIds = [...new Set(groups.map((g) => g.debtor.debtorId))];
      const blocked = await this.restrictions.blocked(debtorIds);
      const minDays = await this.store.minDaysBetweenMessages();
      const last = minDays > 0 ? await this.store.lastDebtorMessages(debtorIds, rows.map((r) => r.executionId)) : new Map<number, string>();
      const messagedNow = new Set<number>();

      const messages: OutboxMessageInput<DebtorMessagePayload>[] = [];
      const alerts: NewNotification[] = [];
      const suppressed: number[] = [];
      const noContact: number[] = [];
      const skipped: number[] = [];
      const orphans: string[] = [];
      let awaiting = 0;

      for (const g of groups) {
        const when = whenLabel(g.rule.offsetDays, g.rule.anchor);
        const ids = g.items.map((i) => i.executionId);
        const processUrl = g.items[0].processId ? `/processes/${g.items[0].processId}` : `/debtors/${g.debtor.debtorId}`;
        const data = { ruleId: g.rule.ruleId, debtorId: g.debtor.debtorId, processId: g.items[0].processId, executionIds: ids };
        const waitsForAgent = g.rule.toDebtor && g.items.every((i) => i.executionStatus === 'AWAITING_APPROVAL');

        if (waitsForAgent) {
          // cliente na lista de excepções: o agente confirma se já foi pago e envia (ou dispensa)
          awaiting += g.items.length;
          const users = [...new Set([...g.agentIds, ...g.managerIds])];
          if (!users.length) orphans.push(g.debtor.debtorName);
          alerts.push(...users.map((userId) => ({
            userId, type: 'reminder.awaiting_approval', priority: 'high' as const,
            title: 'A precisar de ti — urgente',
            message: `${summary(g)} (${when}). Este cliente está na lista em que o agente aprova antes: confirme se já foi pago; se não, envie o lembrete.`,
            data, actionUrl: PENDING_REMINDERS_URL,
          })));
          continue;
        }

        let outcome: 'SENT' | 'SKIPPED' | 'OPPOSED' | 'NO_CONTACT' | null = null;
        if (g.rule.toDebtor) {
          const debtorId = g.debtor.debtorId;
          if (minDays > 0 && (messagedNow.has(debtorId) || !intervalAllows(minDays, last.get(debtorId), today))) {
            skipped.push(...ids);
            outcome = 'SKIPPED';
          } else {
            const d = dispatchToDebtor(g, blocked.get(debtorId));
            messages.push(...d.outbox);
            suppressed.push(...d.suppressed);
            noContact.push(...d.noContact);
            outcome = d.outbox.length ? 'SENT' : d.suppressed.length ? 'OPPOSED' : 'NO_CONTACT';
            if (d.outbox.length) messagedNow.add(debtorId);
          }
        }

        if (g.rule.toAgent || g.rule.toManager) {
          const users = [...new Set([...(g.rule.toAgent ? g.agentIds : []), ...(g.rule.toManager ? g.managerIds : [])])];
          if (!users.length) orphans.push(g.debtor.debtorName);
          const note = {
            SENT: 'Lembrete enviado ao cliente',
            SKIPPED: 'Lembrete ao cliente não enviado (intervalo mínimo entre mensagens)',
            OPPOSED: 'Lembrete ao cliente não enviado (o cliente opôs-se ao contacto)',
            NO_CONTACT: 'Lembrete ao cliente não enviado (sem email/telefone)',
          };
          const message = outcome ? `${note[outcome]} (${when}). ${summary(g)}` : renderReminder(g.rule.messageTemplate, reminderVars(g));
          alerts.push(...users.map((userId) => ({ userId, type: 'reminder.manager_alert', priority: 'medium' as const, title: g.rule.title, message, data, actionUrl: processUrl })));
        }
      }

      // sem gestor de carteira (nem agente): quem gere a régua fica a saber
      if (orphans.length) {
        const names = [...new Set(orphans)];
        const admins = await this.store.policyManagers(P.POLICY_MANAGE);
        alerts.push(...admins.map((userId) => ({
          userId, type: 'reminder.no_manager', priority: 'high' as const,
          title: 'Lembretes sem gestor de carteira',
          message: `${names.length} cliente(s) com lembretes hoje não têm gestor de carteira nem agente: ${names.slice(0, 10).join(', ')}${names.length > 10 ? '…' : ''}. Atribua-os a uma carteira.`,
          data: { debtors: names.length }, actionUrl: '/wallet',
        })));
      }

      await this.store.setStatus(suppressed, 'SUPPRESSED_OPPOSITION');
      await this.store.setStatus(noContact, 'NO_CONTACT');
      await this.store.setStatus(skipped, 'SKIPPED_INTERVAL');
      if (messages.length) await this.outbox.enqueueMany(messages);
      if (alerts.length) await this.notifications.publish(alerts);

      const result = {
        today, reminders: rows.length, groups: groups.length, debtorMessages: messages.length, awaitingApproval: awaiting,
        internalAlerts: alerts.length, suppressedByOpposition: suppressed.length, noContact: noContact.length, skippedByInterval: skipped.length,
        withoutManager: new Set(orphans).size,
      };
      await this.audit.record({ action: 'REMINDERS_EXECUTED', entity: 'collection_policy', entityId: 1, payload: result });
      this.logger.log(result, 'Régua de cobrança executada');
      return result;
    });
  }
}

/** Clientes em que o agente aprova os lembretes de parcelas antes de saírem (só quem tem a permissão os gere). */
@Injectable()
export class ReminderExceptionsUseCase {
  constructor(private readonly store: ReminderStore, private readonly uow: UnitOfWork, private readonly audit: AuditTrail) {}

  list(req: PageRequest & { search?: string }) {
    return this.store.exceptions(req);
  }

  of(debtorId: number) {
    return this.store.isException(debtorId);
  }

  add(me: AuthenticatedUser, debtorId: number, note: string | null) {
    return this.uow.run(async () => {
      const added = await this.store.addException(debtorId, me.id, note);
      if (added) await this.audit.record({ action: 'REMINDER_EXCEPTION_ADDED', entity: 'debtor', entityId: debtorId, payload: { note } });
      return { added };
    });
  }

  remove(debtorId: number) {
    return this.uow.run(async () => {
      const removed = await this.store.removeException(debtorId);
      if (removed) await this.audit.record({ action: 'REMINDER_EXCEPTION_REMOVED', entity: 'debtor', entityId: debtorId });
      return { removed };
    });
  }
}

/** Lembretes de parcelas à espera do agente: enviar (em massa ou um a um) ou dispensar. */
@Injectable()
export class PendingRemindersUseCase {
  constructor(
    private readonly store: ReminderStore,
    private readonly restrictions: ContactRestrictions,
    private readonly outbox: Outbox,
    private readonly clock: Clock,
    private readonly uow: UnitOfWork,
    private readonly audit: AuditTrail,
  ) {}

  list(me: AuthenticatedUser, req: PageRequest) {
    return this.store.pending(resolveTeamScope(me, P.AGENTS_VIEW_ALL), req);
  }

  history(me: AuthenticatedUser, f: ReminderHistoryFilter) {
    return this.store.history(resolveTeamScope(me, P.AGENTS_VIEW_ALL), f);
  }

  send(me: AuthenticatedUser, executionIds: number[]) {
    const today = luandaToday(this.clock.now());
    return this.uow.run(async () => {
      const rows = await this.store.lockPending([...new Set(executionIds)], resolveTeamScope(me, P.AGENTS_VIEW_ALL), today);
      const settled = rows.filter((r) => !r.open).map((r) => r.executionId);
      const groups = groupReminders(rows.filter((r) => r.open));
      const blocked = await this.restrictions.blocked(groups.map((g) => g.debtor.debtorId));
      const messages: OutboxMessageInput<DebtorMessagePayload>[] = [];
      const byStatus: Record<'QUEUED' | 'SUPPRESSED_OPPOSITION' | 'NO_CONTACT', number[]> = { QUEUED: [], SUPPRESSED_OPPOSITION: [], NO_CONTACT: [] };
      for (const g of groups) {
        const d = dispatchToDebtor(g, blocked.get(g.debtor.debtorId));
        messages.push(...d.outbox);
        byStatus.SUPPRESSED_OPPOSITION.push(...d.suppressed);
        byStatus.NO_CONTACT.push(...d.noContact);
        if (d.outbox.length) byStatus.QUEUED.push(...g.items.map((i) => i.executionId));
      }
      await this.store.setStatus(settled, 'CANCELLED_SETTLED', { userId: me.id, note: 'Parcela já liquidada ou negociação terminada' });
      for (const [status, ids] of Object.entries(byStatus)) await this.store.setStatus(ids, status as ReminderStatus, { userId: me.id });
      if (messages.length) await this.outbox.enqueueMany(messages);
      const result = {
        requested: executionIds.length, sent: byStatus.QUEUED.length, messages: messages.length, alreadySettled: settled.length,
        suppressedByOpposition: byStatus.SUPPRESSED_OPPOSITION.length, noContact: byStatus.NO_CONTACT.length, notFound: new Set(executionIds).size - rows.length,
      };
      await this.audit.record({ action: 'REMINDERS_RELEASED', entity: 'collection_policy', entityId: 1, payload: result });
      return result;
    });
  }

  dismiss(me: AuthenticatedUser, executionIds: number[], note: string | null) {
    const today = luandaToday(this.clock.now());
    return this.uow.run(async () => {
      const rows = await this.store.lockPending([...new Set(executionIds)], resolveTeamScope(me, P.AGENTS_VIEW_ALL), today);
      const ids = rows.map((r) => r.executionId);
      await this.store.setStatus(ids, 'DISMISSED', { userId: me.id, note });
      if (ids.length) await this.audit.record({ action: 'REMINDERS_DISMISSED', entity: 'collection_policy', entityId: 1, payload: { count: ids.length, note } });
      return { dismissed: ids.length, notFound: new Set(executionIds).size - ids.length };
    });
  }
}
