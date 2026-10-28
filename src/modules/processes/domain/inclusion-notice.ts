import { InclusionEscalationRow, InclusionNoticeRow } from './inclusion-request';

const MONEY = new Intl.NumberFormat('pt-PT', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const money = (amount: string, currency: string) => `${MONEY.format(Number(amount))} ${currency === 'AOA' ? 'Kz' : currency}`;
const processCode = (id: number) => `PRC-${String(id).padStart(5, '0')}`;

/**
 * Email ao cliente quando facturas vencidas ficam fora do acordo em curso.
 * Só informa: não pede aceitação nem resposta (a confirmação é feita pelo agente, que a regista).
 */
export function inclusionNoticeEmail(rows: InclusionNoticeRow[]): { subject: string; text: string } {
  const [first] = rows;
  const one = rows.length === 1;
  const intro = one
    ? `Informamos que a factura ${first.invoiceReference}, no valor de ${money(first.amount, first.currency)}, vencida em ${first.dueDate}, não está incluída no acordo de pagamento que tem em curso connosco.`
    : `Informamos que as seguintes facturas vencidas não estão incluídas no acordo de pagamento que tem em curso connosco:\n${rows
        .map((r) => `  - ${r.invoiceReference}: ${money(r.amount, r.currency)}, vencida em ${r.dueDate}`)
        .join('\n')}`;
  return {
    subject: one ? 'Informação: factura vencida fora do acordo de pagamento' : 'Informação: facturas vencidas fora do acordo de pagamento',
    text: [
      `Exmo(a). Sr(a). ${first.debtorName},`,
      '',
      intro,
      '',
      `O seu gestor de cobrança irá contactá-lo(a) para esclarecer a situação e, se assim o entender, incluir ${one ? 'esta factura' : 'estas facturas'} no acordo.`,
      '',
      'Esta mensagem é apenas informativa e não requer qualquer resposta ou aceitação da sua parte. O acordo em curso não é alterado sem a sua confirmação ao seu gestor de cobrança.',
      '',
      'Com os melhores cumprimentos,',
      first.tenantName,
    ].join('\n'),
  };
}

export interface InternalNotice {
  userId: number;
  title: string;
  message: string;
  negotiationId: number;
  processId: number;
  requestIds: number[];
}

/** Aviso no sino ao agente do processo e ao responsável do acordo (uma vez por pessoa e por processo). */
export function inclusionInternalNotices(rows: InclusionNoticeRow[], emailOutcome: Map<number, 'QUEUED' | 'NO_EMAIL' | 'BLOCKED'>): InternalNotice[] {
  const byProcess = new Map<number, InclusionNoticeRow[]>();
  for (const r of rows) byProcess.set(r.processId, [...(byProcess.get(r.processId) ?? []), r]);
  const out: InternalNotice[] = [];
  for (const [processId, items] of byProcess) {
    const [first] = items;
    const total = items.length === 1 ? `A factura ${first.invoiceReference} (${money(first.amount, first.currency)})` : `${items.length} facturas`;
    const outcome = emailOutcome.get(first.requestId);
    const emailNote =
      outcome === 'QUEUED' ? 'O cliente recebeu um email informativo.' : outcome === 'BLOCKED' ? 'O cliente opôs-se a contacto por email: não foi enviado email.' : 'O cliente não tem email: não foi enviado email.';
    const recipients = [...new Set([first.agentId, first.negotiationOwnerId].filter((u): u is number => u != null))];
    for (const userId of recipients) {
      out.push({
        userId,
        title: 'Factura vencida fora do acordo',
        message: `${total} de ${first.debtorName} venceu e ficou fora do acordo #${first.negotiationId} (${processCode(processId)}). ${emailNote} Contacte o cliente e registe se aceita incluí-la.`,
        negotiationId: first.negotiationId,
        processId,
        requestIds: items.map((i) => i.requestId),
      });
    }
  }
  return out;
}

/** Aviso ao gestor: pendências sem decisão há demasiado tempo (uma mensagem por destinatário). */
export function inclusionEscalationNotices(rows: InclusionEscalationRow[], days: number): Array<{ userId: number; message: string; requestIds: number[]; negotiationId: number }> {
  const byUser = new Map<number, InclusionEscalationRow[]>();
  for (const r of rows) {
    // sem gestor (ou agente sem carteira): vai para o responsável do acordo, se não for o próprio agente
    const target = r.managerId ?? (r.negotiationOwnerId !== r.agentId ? r.negotiationOwnerId : null);
    if (target == null) continue;
    byUser.set(target, [...(byUser.get(target) ?? []), r]);
  }
  return [...byUser].map(([userId, items]) => {
    const [first] = items;
    const who = (r: InclusionEscalationRow) => (r.agentName ? `agente: ${r.agentName}` : 'sem agente atribuído');
    const message =
      items.length === 1
        ? `A factura ${first.invoiceReference} de ${first.debtorName} está há ${days} ou mais dias à espera de contacto para inclusão no acordo #${first.negotiationId} (${who(first)}).`
        : `${items.length} facturas fora de acordos estão há ${days} ou mais dias à espera de contacto: ${items
            .slice(0, 5)
            .map((r) => `${r.invoiceReference} (${r.debtorName}, ${who(r)})`)
            .join('; ')}${items.length > 5 ? '…' : ''}.`;
    return { userId, message, requestIds: items.map((i) => i.requestId), negotiationId: first.negotiationId };
  });
}
