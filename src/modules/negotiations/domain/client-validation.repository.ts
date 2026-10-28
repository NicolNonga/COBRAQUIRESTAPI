import { ClientTerms, SecondFactorKind } from './client-validation';

export type ClientLinkStatus = 'ACTIVE' | 'USED' | 'SUPERSEDED' | 'EXPIRED' | 'LOCKED';
export type ClientDelivery = 'QUEUED' | 'NO_EMAIL' | 'BLOCKED';
export type ClientDecision = 'CONFIRMED' | 'DECLINED' | 'NOT_RECOGNIZED';

export interface ClientLink {
  id: number;
  negotiationId: number;
  negotiationVersion: number;
  termsHash: string;
  status: ClientLinkStatus;
  failedAttempts: number;
  expiresAt: Date;
  sentTo: string | null;
  delivery: ClientDelivery;
  /** hash do código de 6 dígitos do email (null nos links anteriores ao código) — nunca sai da API */
  pinHash: string | null;
}

export interface ClientLinkView extends ClientLink {
  createdAt: Date;
  createdByName: string | null;
  usedAt: Date | null;
  decision: ClientDecision | null;
  /** estado do email na fila de envio (PENDING, PROCESSING, SENT, DEAD) */
  outboxStatus: string | null;
  outboxError: string | null;
  outboxAttempts: number | null;
}

export abstract class ClientValidationRepository {
  /** condições do acordo como o cliente as vê (devedor, valores, prestações, facturas) */
  abstract termsOf(negotiationId: number): Promise<ClientTerms | null>;
  abstract setExpiry(negotiationId: number, expiresAt: Date): Promise<void>;
  /** invalida o link activo (reenviar, cancelar, recusar, expirar) */
  abstract supersedeActive(negotiationId: number, status?: Extract<ClientLinkStatus, 'SUPERSEDED' | 'EXPIRED'>): Promise<void>;
  abstract createLink(l: {
    negotiationId: number; negotiationVersion: number; codeHash: string; termsHash: string; sentTo: string | null; delivery: ClientDelivery;
    expiresAt: Date; createdById: number | null; pinHash: string;
  }): Promise<number>;
  abstract setOutboxKey(linkId: number, key: string): Promise<void>;
  abstract linksCreatedSince(negotiationId: number, since: Date): Promise<number>;
  abstract linksOf(negotiationId: number): Promise<ClientLinkView[]>;

  /** página pública: empresa do código (sem RLS, só o id); depois tudo corre com a empresa no contexto */
  abstract tenantOfCode(codeHash: string): Promise<number | null>;
  abstract lockByCode(codeHash: string): Promise<ClientLink | null>;
  /** tentativa errada do 2.º factor; devolve o total (o link bloqueia ao chegar ao limite) */
  abstract failAttempt(linkId: number, lockAt: number): Promise<{ attempts: number; locked: boolean }>;
  abstract markUsed(linkId: number, e: { decision: ClientDecision; ip: string | null; userAgent: string | null; secondFactor: SecondFactorKind }): Promise<void>;

  /** proposta confirmada: em vigor, com a prova de como o cliente aceitou */
  abstract markActive(negotiationId: number, via: 'LINK' | 'PAYMENT' | 'MANUAL'): Promise<void>;
  abstract markRejectedByClient(negotiationId: number, reason: 'DECLINED' | 'NOT_RECOGNIZED', notes: string | null): Promise<void>;
  abstract markExpired(negotiationId: number): Promise<void>;
  /** acordos à espera do cliente cujo prazo acabou (bloqueados, SKIP LOCKED) */
  abstract claimExpired(now: Date, limit: number): Promise<Array<{ id: number; createdById: number | null; previousNegotiationId: number | null }>>;
  /** pagamentos registados no acordo anterior depois de a proposta ser criada (o saldo proposto já não é o actual) */
  abstract paymentsSince(negotiationId: number, since: Date): Promise<number>;
  /** pendências de inclusão aceites reservadas para esta proposta */
  abstract reserveInclusion(requestIds: number[], negotiationId: number): Promise<void>;
  abstract reservedInclusion(negotiationId: number): Promise<number[]>;
  abstract releaseInclusion(negotiationId: number): Promise<void>;
}
