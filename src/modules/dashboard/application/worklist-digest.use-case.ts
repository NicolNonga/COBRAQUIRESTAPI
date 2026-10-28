import { Injectable, Logger } from '@nestjs/common';
import { NotificationPublisher } from '@/modules/notifications/domain/notification-publisher.port';
import { NewNotification } from '@/modules/notifications/domain/notification.repository';
import { Clock } from '@/shared/application/clock.port';
import { AgentWorklist, SqlWorklistQueries, WORKLIST_NO_CONTACT_DAYS } from '../infrastructure/sql-worklist.queries';

export const WORKLIST_DIGEST_TYPE = 'worklist.daily';
const n = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/** Texto do resumo de um agente; null = nada por fazer (não se notifica). */
export const agentDigest = (a: AgentWorklist): { message: string; urgent: boolean } | null => {
  const parts = [
    a.tasksOverdue && n(a.tasksOverdue, 'contacto em atraso', 'contactos em atraso'),
    a.installmentsOverdue && n(a.installmentsOverdue, 'parcela vencida por pagar', 'parcelas vencidas por pagar'),
    a.remindersAwaiting && n(a.remindersAwaiting, 'lembrete de parcela por decidir', 'lembretes de parcelas por decidir'),
    a.tasksPending && n(a.tasksPending, 'contacto a fazer', 'contactos a fazer'),
    a.invoicesOverdue && n(a.invoicesOverdue, 'factura vencida', 'facturas vencidas'),
    a.processesWithoutContact && `${n(a.processesWithoutContact, 'processo', 'processos')} sem contacto há ${WORKLIST_NO_CONTACT_DAYS} dias`,
  ].filter(Boolean) as string[];
  return parts.length ? { message: `Hoje tem: ${parts.join(' · ')}.`, urgent: a.tasksOverdue + a.installmentsOverdue + a.remindersAwaiting > 0 } : null;
};

/** Resumo do gestor: quantos agentes da equipa têm trabalho em atraso. */
export const managerDigest = (team: AgentWorklist[]): string | null => {
  const late = team.filter((a) => a.tasksOverdue + a.installmentsOverdue > 0);
  const overdue = team.reduce((s, a) => s + a.tasksOverdue, 0);
  const inst = team.reduce((s, a) => s + a.installmentsOverdue, 0);
  const idle = team.reduce((s, a) => s + a.processesWithoutContact, 0);
  if (!late.length && !idle) return null;
  const parts = [
    overdue && n(overdue, 'contacto em atraso', 'contactos em atraso'),
    inst && n(inst, 'parcela vencida', 'parcelas vencidas'),
    idle && `${n(idle, 'processo', 'processos')} sem contacto há ${WORKLIST_NO_CONTACT_DAYS} dias`,
  ].filter(Boolean);
  return `A sua equipa tem: ${parts.join(' · ')}${late.length ? ` (${n(late.length, 'agente', 'agentes')} com atraso)` : ''}.`;
};

/**
 * Resumo diário "A precisar de si" no sino das notificações: uma vez por dia, a cada agente com trabalho
 * por fazer e a cada gestor cuja equipa tem atrasos. Correr duas vezes no mesmo dia não repete.
 */
@Injectable()
export class WorklistDigestUseCase {
  private readonly logger = new Logger(WorklistDigestUseCase.name);
  constructor(private readonly q: SqlWorklistQueries, private readonly notifications: NotificationPublisher, private readonly clock: Clock) {}

  async execute() {
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Luanda' }).format(this.clock.now());
    const [agents, done] = await Promise.all([this.q.byAgent({ kind: 'ALL' }, today), this.q.alreadyNotified(WORKLIST_DIGEST_TYPE, today)]);
    const items: NewNotification[] = [];
    for (const a of agents) {
      const d = agentDigest(a);
      if (!d || done.has(a.agentId)) continue;
      items.push({ userId: a.agentId, type: WORKLIST_DIGEST_TYPE, title: 'A precisar de si', message: d.message, priority: d.urgent ? 'high' : 'medium', actionUrl: '/dashboard', data: { ...a } });
    }
    const teams = new Map<number, AgentWorklist[]>();
    for (const a of agents) if (a.managerId) teams.set(a.managerId, [...(teams.get(a.managerId) ?? []), a]);
    for (const [managerId, team] of teams) {
      const message = managerDigest(team);
      // um gestor que também tem processos seus já recebeu o resumo dele; o da equipa vai à parte
      if (!message || done.has(managerId)) continue;
      items.push({ userId: managerId, type: WORKLIST_DIGEST_TYPE, title: 'A sua equipa precisa de atenção', message, priority: 'medium', actionUrl: '/dashboard', data: { agents: team.length } });
    }
    if (items.length) await this.notifications.publish(items);
    const result = { today, notified: items.length };
    this.logger.log(result, 'Resumo diário de tarefas enviado');
    return result;
  }
}
