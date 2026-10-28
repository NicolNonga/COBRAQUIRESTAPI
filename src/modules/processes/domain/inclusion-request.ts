import { BusinessRuleError } from '@/shared/domain/errors';

/**
 * Pendência de inclusão: factura vencida de um devedor com acordo activo, fora do processo e do montante do acordo,
 * à espera de o cliente aceitar (ou não) que ela entre no acordo.
 */
export type InclusionStatus = 'PENDING' | 'ACCEPTED' | 'DECLINED' | 'NO_RESPONSE' | 'INCLUDED' | 'RELEASED';
/** estados em que a pendência ainda está viva (a factura continua fora do processo) */
export const OPEN_INCLUSION_STATUSES: readonly InclusionStatus[] = ['PENDING', 'ACCEPTED', 'DECLINED', 'NO_RESPONSE'];

/** O que o agente regista depois de falar (ou tentar falar) com o cliente. PENDING = reabrir. */
export type InclusionDecision = 'ACCEPTED' | 'DECLINED' | 'NO_RESPONSE' | 'PENDING';
export const INCLUSION_DECISIONS: readonly InclusionDecision[] = ['ACCEPTED', 'DECLINED', 'NO_RESPONSE', 'PENDING'];

export type InclusionChannel = 'PHONE' | 'IN_PERSON' | 'EMAIL' | 'SMS' | 'WHATSAPP' | 'OTHER';
export const INCLUSION_CHANNELS: readonly InclusionChannel[] = ['PHONE', 'IN_PERSON', 'EMAIL', 'SMS', 'WHATSAPP', 'OTHER'];

export type InclusionNoticeStatus = 'QUEUED' | 'NO_EMAIL' | 'BLOCKED';

/**
 * Transições que o agente pode fazer. Enquanto o acordo estiver activo, qualquer decisão pode ser corrigida
 * (ex.: "Sem resposta" → o cliente liga a aceitar → "Aceita"). INCLUDED e RELEASED são finais e só o sistema lá chega.
 */
export const assertInclusionDecision = (from: InclusionStatus, to: InclusionDecision): void => {
  if (!OPEN_INCLUSION_STATUSES.includes(from)) {
    throw new BusinessRuleError(from === 'INCLUDED' ? 'A factura já foi incluída no acordo' : 'Esta pendência já não está aberta (o acordo terminou)');
  }
  if (from === to) throw new BusinessRuleError('A pendência já está nesse estado');
};

export interface InclusionRequestView {
  id: number;
  invoiceId: number;
  invoiceReference: string;
  amount: string;
  currency: string;
  dueDate: string;
  processId: number;
  negotiationId: number;
  status: InclusionStatus;
  noticeStatus: InclusionNoticeStatus | null;
  pendingSince: Date;
  escalatedAt: Date | null;
  decidedAt: Date | null;
  decidedById: number | null;
  decidedByName: string | null;
  decisionChannel: InclusionChannel | null;
  decisionNotes: string | null;
  includedInNegotiationId: number | null;
  createdAt: Date;
}

/** Linha bloqueada para decidir ou incluir (FOR UPDATE). */
export interface LockedInclusionRequest {
  id: number;
  invoiceId: number;
  processId: number;
  debtorId: number;
  status: InclusionStatus;
}

/** Factura de uma pendência aceite, bloqueada para a validação final. */
export interface InclusionInvoiceCheck {
  invoiceId: number;
  reference: string;
  debtorId: number;
  amount: string;
  stateCode: string;
  inProcess: boolean;
  linkedProcessId: number | null;
  inDispute: boolean;
}

/** Dados para o email informativo e os avisos internos, por pendência acabada de criar. */
export interface InclusionNoticeRow {
  requestId: number;
  invoiceReference: string;
  amount: string;
  currency: string;
  dueDate: string;
  processId: number;
  negotiationId: number;
  debtorId: number;
  debtorName: string;
  debtorEmail: string | null;
  agentId: number | null;
  negotiationOwnerId: number | null;
  tenantName: string;
}

/** Pendência sem decisão há demasiado tempo, com quem a deve receber. */
export interface InclusionEscalationRow {
  requestId: number;
  invoiceReference: string;
  debtorName: string;
  processId: number;
  negotiationId: number;
  agentId: number | null;
  agentName: string | null;
  managerId: number | null;
  negotiationOwnerId: number | null;
  pendingSince: Date;
}

export abstract class InclusionRequestRepository {
  /** pendências da negociação: as dos processos do acordo (as abertas e o histórico) */
  abstract listForNegotiation(negotiationId: number): Promise<InclusionRequestView[]>;
  /** bloqueia as pendências pedidas que pertencem aos processos do acordo (ordenadas por id) */
  abstract lockForNegotiation(negotiationId: number, ids: number[]): Promise<LockedInclusionRequest[]>;
  abstract decide(ids: number[], decision: InclusionDecision, by: { userId: number; channel: InclusionChannel; notes: string }): Promise<void>;
  /** bloqueia e devolve o estado actual das facturas, para a validação final da inclusão */
  abstract lockInvoices(invoiceIds: number[]): Promise<InclusionInvoiceCheck[]>;
  /** liga as facturas ao processo (com a guarda da base desligada só nesta transacção) e marca-as em processo */
  abstract linkToProcess(rows: Array<{ invoiceId: number; processId: number }>): Promise<void>;
  abstract markIncluded(ids: number[], negotiationId: number): Promise<void>;
  /** pendências abertas cujo processo já não tem acordo activo → RELEASED (voltam ao fluxo normal) */
  abstract releaseWithoutActiveNegotiation(): Promise<number>;
  abstract noticeRows(ids: number[]): Promise<InclusionNoticeRow[]>;
  abstract setNoticeStatus(ids: number[], status: InclusionNoticeStatus): Promise<void>;
  /** PENDING sem decisão desde antes de `before` e ainda não escaladas (bloqueadas, SKIP LOCKED) */
  abstract claimToEscalate(before: Date, limit: number): Promise<InclusionEscalationRow[]>;
  abstract markEscalated(ids: number[]): Promise<void>;
}
