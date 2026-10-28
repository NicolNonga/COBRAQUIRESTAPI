import { InvoiceStateCode, StateCatalog } from '@/modules/catalogs/domain/state-catalog.port';
import { AuditTrail } from '@/shared/application/audit-trail.port';
import { Clock } from '@/shared/application/clock.port';
import { InvoiceRepository } from '../domain/invoice.repository';
import { MarkOverdueInvoicesUseCase } from './mark-overdue-invoices.use-case';

function setup(now: string) {
  const markOverdue = jest.fn(async () => 3);
  const repo = { markOverdue } as unknown as InvoiceRepository;
  const ids: Record<string, number> = { [InvoiceStateCode.OVERDUE]: 7, [InvoiceStateCode.PENDING]: 1, [InvoiceStateCode.IN_PROGRESS]: 2 };
  const states = { invoiceStateId: async (c: string) => ids[c] } as unknown as StateCatalog;
  const audit = { record: jest.fn() } as unknown as AuditTrail;
  const uc = new MarkOverdueInvoicesUseCase(repo, states, { now: () => new Date(now) } as Clock, audit);
  return { uc, markOverdue };
}

describe('MarkOverdueInvoicesUseCase', () => {
  it('à meia-noite e meia de Luanda (23:30 UTC) "hoje" já é o novo dia: as facturas de ontem passam a vencidas', async () => {
    const { uc, markOverdue } = setup('2026-11-24T23:30:00Z');
    await uc.execute();
    expect(markOverdue).toHaveBeenCalledWith(7, [1, 2], '2026-11-25');
  });

  it('durante o dia, o dia de Luanda e o de UTC coincidem', async () => {
    const { uc, markOverdue } = setup('2026-11-25T10:00:00Z');
    await uc.execute();
    expect(markOverdue).toHaveBeenCalledWith(7, [1, 2], '2026-11-25');
  });
});
