/**
 * Vencimentos dos acordos, num só formato, para a régua e para o painel:
 *  - acordo em prestações: uma linha por parcela (alvo INSTALLMENT = id da parcela);
 *  - acordo de pagamento único: uma linha "virtual" com vencimento na data limite (alvo NEGOTIATION = id do acordo).
 *    Um pagamento único não grava parcelas, por isso sem esta linha nunca recebia lembretes nem aparecia no painel.
 *
 * Colunas: target_type, target_id, negotiation_id, installment_number (null no pagamento único), due_date,
 * amount (no pagamento único: o que falta pagar = valor final − pagamentos aplicados) e is_open (ainda por pagar).
 * O estado do acordo (ACTIVE…) fica a cargo de quem usa.
 */
const ALLOCATED = (negotiationId: string) =>
  `COALESCE((SELECT sum(pa.amount) FROM payment_allocations pa WHERE pa.negotiation_id = ${negotiationId} AND pa.reversed_at IS NULL), 0)`;

export const NEGOTIATION_DUES = `(
    SELECT 'INSTALLMENT'::varchar AS target_type, ni.id::int AS target_id, ni.negotiation_id::int AS negotiation_id,
           ni.installment_number::int AS installment_number, ni.due_date, ni.amount::numeric(18,2) AS amount,
           ni.status IN ('PENDING','OVERDUE') AS is_open
      FROM negotiation_installments ni
    UNION ALL
    SELECT 'NEGOTIATION'::varchar, sn.id::int, sn.id::int, NULL::int, sn.end_date,
           GREATEST(sn.final_amount - ${ALLOCATED('sn.id')}, 0)::numeric(18,2),
           sn.final_amount > ${ALLOCATED('sn.id')}
      FROM negotiations sn
     WHERE NOT sn.is_installment AND sn.end_date IS NOT NULL
  )`;

/** "Parcela 2" ou "Pagamento único" */
export const DUE_LABEL = (alias: string) =>
  `CASE WHEN ${alias}.installment_number IS NULL THEN 'Pagamento único' ELSE 'Parcela ' || ${alias}.installment_number END`;
