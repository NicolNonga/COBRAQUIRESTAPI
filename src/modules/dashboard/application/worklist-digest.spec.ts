import { AgentWorklist } from '../infrastructure/sql-worklist.queries';
import { agentDigest, managerDigest, WorklistDigestUseCase } from './worklist-digest.use-case';

const agent = (o: Partial<AgentWorklist> = {}): AgentWorklist => ({
  agentId: 3, agentName: 'Carla', managerId: 2, openProcesses: 20, tasksOverdue: 0, tasksPending: 0, remindersAwaiting: 0, installmentsOverdue: 0, invoicesOverdue: 0, processesWithoutContact: 0, ...o,
});

describe('Resumo diário "A precisar de si"', () => {
  it('sem nada por fazer não há notificação', () => {
    expect(agentDigest(agent())).toBeNull();
    expect(managerDigest([agent()])).toBeNull();
  });
  it('texto do agente e urgência', () => {
    expect(agentDigest(agent({ installmentsOverdue: 1, processesWithoutContact: 19 }))).toEqual({ message: 'Hoje tem: 1 parcela vencida por pagar · 19 processos sem contacto há 7 dias.', urgent: true });
    expect(agentDigest(agent({ tasksPending: 2 }))?.urgent).toBe(false);
  });
  it('notifica cada agente e o gestor uma vez; quem já recebeu hoje fica de fora', async () => {
    const sent: Array<{ userId: number }> = [];
    const q = { byAgent: async () => [agent({ tasksOverdue: 2 }), agent({ agentId: 4, agentName: 'Daniel', tasksOverdue: 1 }), agent({ agentId: 5, managerId: 9 })], alreadyNotified: async () => new Set([4]) };
    const uc = new WorklistDigestUseCase(q as never, { publish: async (x: Array<{ userId: number }>) => void sent.push(...x) } as never, { now: () => new Date('2026-11-10T07:00:00Z') } as never);
    const r = await uc.execute();
    expect(sent.map((s) => s.userId).sort()).toEqual([2, 3]);
    expect(r.notified).toBe(2);
  });
});
