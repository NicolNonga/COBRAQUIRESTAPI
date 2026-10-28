import { Injectable } from '@nestjs/common';
import { NotificationPublisher } from '@/modules/notifications/domain/notification-publisher.port';
import { Clock } from '@/shared/application/clock.port';
import { RequestContext } from '@/shared/application/request-context';
import { UnitOfWork } from '@/shared/application/unit-of-work.port';
import { BusinessRuleError, NotFoundError } from '@/shared/domain/errors';
import {
  agreementCode,
  ClientTerms,
  hashClientCode,
  isWellFormedCode,
  pinMatches,
  secondFactorMatches,
  secondFactorOf,
  SecondFactorKind,
  termsHash,
} from '../domain/client-validation';
import { ClientLink, ClientValidationRepository } from '../domain/client-validation.repository';
import { Negotiation, NegotiationRepository } from '../domain/negotiation.repository';
import { ClientValidationService } from './client-validation.service';

/** tentativas erradas do 2.º factor até o link ficar bloqueado (o agente é avisado e reenvia) */
export const MAX_FACTOR_ATTEMPTS = 5;
const INVALID = 'Link inválido ou expirado. Se recebeu um email nosso, contacte-nos pelo número que consta da sua factura.';

/** OPEN: pode decidir · USED: já decidiu · CLOSED: expirou ou o acordo mudou · LOCKED: tentativas a mais · REPLACED: há um link mais recente */
export type PublicLinkState = 'OPEN' | 'USED' | 'CLOSED' | 'LOCKED' | 'REPLACED';
export type PublicDecision = 'CONFIRM' | 'DECLINE' | 'NOT_RECOGNIZED';

export interface PublicAgreementSummary {
  state: PublicLinkState;
  tenantName: string;
  agreementCode: string;
  kind: 'NEW' | 'RENEGOTIATION';
  previousAgreementCode: string | null;
  /** o que a página pede: primeiros 4 dígitos do NIF/BI ou, sem NIF, últimos 4 do telefone */
  factor: SecondFactorKind | null;
  /** a página pede também o código de 6 dígitos do email (links anteriores a este código: false) */
  requiresPin: boolean;
  expiresAt: Date;
  /** já decidido (state USED): o quê */
  decision: string | null;
}

export interface PublicAgreementDetails extends PublicAgreementSummary {
  debtorName: string;
  agentName: string | null;
  currency: string;
  debtAmount: string;
  discountAmount: string;
  finalAmount: string;
  isInstallment: boolean;
  startDate: string;
  endDate: string;
  installments: ClientTerms['installments'];
  invoices: ClientTerms['invoices'];
}

type Outcome<T> = { ok: true; value: T } | { ok: false; error: Error };

/**
 * Página pública do cliente (sem login). O código identifica o link; a empresa sai dele (função da base) e o resto
 * corre com a empresa no contexto (RLS normal). Antes do 2.º factor só se mostra o mínimo (sem valores nem nome).
 */
@Injectable()
export class PublicAgreementUseCase {
  constructor(
    private readonly repo: ClientValidationRepository,
    private readonly negotiations: NegotiationRepository,
    private readonly service: ClientValidationService,
    private readonly notifications: NotificationPublisher,
    private readonly uow: UnitOfWork,
    private readonly clock: Clock,
  ) {}

  summary(code: string): Promise<PublicAgreementSummary> {
    return this.inTenant(code, (hash) =>
      this.uow.run(async () => {
        const { link, neg, terms } = await this.load(hash);
        return this.summaryOf(link, neg, terms);
      }),
    );
  }

  /** detalhes do acordo, depois do 2.º factor */
  view(code: string, factor: string, pin?: string | null): Promise<PublicAgreementDetails> {
    return this.inTenant(code, async (hash) => {
      const outcome = await this.uow.run<Outcome<PublicAgreementDetails>>(async () => {
        const { link, neg, terms } = await this.load(hash);
        const summary = this.summaryOf(link, neg, terms);
        if (summary.state !== 'OPEN' && summary.state !== 'USED') return { ok: false, error: new BusinessRuleError(this.stateMessage(summary.state)) };
        const check = await this.checkFactor(hash, link, neg, terms, factor, pin);
        if (!check.ok) return check;
        return { ok: true, value: { ...summary, ...this.detailsOf(terms) } };
      });
      if (!outcome.ok) throw outcome.error;
      return outcome.value;
    });
  }

  /** o cliente confirma, recusa ou diz que não reconhece o acordo */
  decide(code: string, input: { factor: string; pin?: string | null; decision: PublicDecision; notes?: string | null }, evidence: { ip: string | null; userAgent: string | null }) {
    return this.inTenant(code, async (hash) => {
      const outcome = await this.uow.run<Outcome<{ state: PublicLinkState; decision: PublicDecision }>>(async () => {
        const { link, neg, terms } = await this.load(hash);
        const summary = this.summaryOf(link, neg, terms);
        if (summary.state !== 'OPEN') return { ok: false, error: new BusinessRuleError(this.stateMessage(summary.state)) };
        const check = await this.checkFactor(hash, link, neg, terms, input.factor, input.pin);
        if (!check.ok) return check;
        // o que o cliente aceita tem de ser exactamente o que lhe foi mostrado quando o link foi criado
        if (termsHash(terms) !== link.termsHash) return { ok: false, error: new BusinessRuleError('As condições deste acordo mudaram depois do envio. Vai receber uma proposta actualizada.') };

        const secondFactor = secondFactorOf({ nif: terms.debtorNif, phone: terms.debtorPhone })?.kind ?? 'PHONE';
        const notes = input.notes?.trim().slice(0, 1000) || null;
        if (input.decision === 'CONFIRM') {
          await this.repo.markUsed(link.id, { decision: 'CONFIRMED', ...evidence, secondFactor });
          await this.service.activate(neg.id, 'LINK', null);
        } else {
          await this.repo.markUsed(link.id, { decision: input.decision === 'DECLINE' ? 'DECLINED' : 'NOT_RECOGNIZED', ...evidence, secondFactor });
          await this.service.reject(neg.id, input.decision === 'DECLINE' ? 'DECLINED' : 'NOT_RECOGNIZED', notes);
        }
        return { ok: true, value: { state: 'USED' as const, decision: input.decision } };
      });
      if (!outcome.ok) throw outcome.error;
      return outcome.value;
    });
  }

  // ───────────────────────── internos ─────────────────────────

  private async inTenant<T>(code: string, fn: (hash: string) => Promise<T>): Promise<T> {
    if (!isWellFormedCode(code)) throw new NotFoundError(INVALID);
    const hash = hashClientCode(code);
    const tenantId = await this.repo.tenantOfCode(hash);
    if (!tenantId) throw new NotFoundError(INVALID);
    // cada operação abre a sua transacção: uma tentativa errada do 2.º factor fica gravada antes de o erro ser lançado
    if (!RequestContext.get()) return RequestContext.run({ requestId: `public-agreement:${hash.slice(0, 8)}`, tenantId }, () => fn(hash));
    RequestContext.setTenant(tenantId);
    return fn(hash);
  }

  private async load(hash: string): Promise<{ link: ClientLink; neg: Negotiation; terms: ClientTerms }> {
    const link = await this.repo.lockByCode(hash);
    if (!link) throw new NotFoundError(INVALID);
    const neg = await this.negotiations.findForUpdate(link.negotiationId);
    const terms = await this.repo.termsOf(link.negotiationId);
    if (!neg || !terms) throw new NotFoundError(INVALID);
    return { link, neg, terms };
  }

  private summaryOf(link: ClientLink, neg: Negotiation, terms: ClientTerms): PublicAgreementSummary {
    const now = this.clock.now();
    let state: PublicLinkState;
    if (link.status === 'USED') state = 'USED';
    else if (link.status === 'LOCKED') state = 'LOCKED';
    else if (link.status === 'SUPERSEDED') state = 'REPLACED';
    else if (link.status === 'EXPIRED' || link.expiresAt <= now || neg.status !== 'PENDING_CLIENT' || neg.version !== link.negotiationVersion) state = 'CLOSED';
    else state = 'OPEN';
    return {
      state,
      tenantName: terms.tenantName,
      agreementCode: agreementCode(neg.id),
      kind: neg.previousNegotiationId ? 'RENEGOTIATION' : 'NEW',
      previousAgreementCode: neg.previousNegotiationId ? agreementCode(neg.previousNegotiationId) : null,
      factor: secondFactorOf({ nif: terms.debtorNif, phone: terms.debtorPhone })?.kind ?? null,
      requiresPin: !!link.pinHash,
      expiresAt: link.expiresAt,
      decision: state === 'USED' ? (neg.status === 'ACTIVE' || neg.status === 'COMPLETED' ? 'CONFIRMED' : neg.clientRejectionReason ?? neg.status) : null,
    };
  }

  private detailsOf(t: ClientTerms) {
    return {
      debtorName: t.debtorName, agentName: t.agentName, currency: t.currency, debtAmount: t.debtAmount, discountAmount: t.discountAmount,
      finalAmount: t.finalAmount, isInstallment: t.isInstallment, startDate: t.startDate, endDate: t.endDate, installments: t.installments, invoices: t.invoices,
    };
  }

  private stateMessage(state: PublicLinkState): string {
    switch (state) {
      case 'USED': return 'A sua resposta a este acordo já foi registada. Obrigado.';
      case 'LOCKED': return 'Este link foi bloqueado por excesso de tentativas. Contacte-nos pelo número que consta da sua factura para receber um novo.';
      case 'REPLACED': return 'Este link foi substituído por um mais recente. Use o último email que recebeu.';
      default: return 'Este link já não é válido (expirou ou o acordo mudou). Contacte-nos pelo número que consta da sua factura.';
    }
  }

  /**
   * 2.º factor (4 dígitos do NIF/BI ou do telefone) e, nos links novos, o código de 6 dígitos do email.
   * Uma tentativa errada fica gravada (a transacção faz commit e o erro só é lançado depois).
   * A mensagem não diz qual dos dois falhou.
   */
  private async checkFactor(
    codeHash: string, link: ClientLink, neg: Negotiation, terms: ClientTerms, input: string, pin?: string | null,
  ): Promise<{ ok: true } | { ok: false; error: Error }> {
    const factor = secondFactorOf({ nif: terms.debtorNif, phone: terms.debtorPhone });
    const factorOk = !!factor && secondFactorMatches(input, factor);
    const pinOk = !link.pinHash || pinMatches(codeHash, pin, link.pinHash);
    if (factorOk && pinOk) return { ok: true };
    const r = await this.repo.failAttempt(link.id, MAX_FACTOR_ATTEMPTS);
    if (r.locked && neg.createdById) {
      await this.notifications.publish({
        userId: neg.createdById,
        type: 'negotiation.client_link_locked',
        title: 'Link de validação bloqueado',
        message: `${agreementCode(neg.id)}: ${MAX_FACTOR_ATTEMPTS} tentativas erradas na página de validação. Confirme com o cliente e reenvie o link.`,
        data: { negotiationId: neg.id },
        priority: 'high',
        actionUrl: `/negotiations/${neg.id}`,
      });
    }
    const left = Math.max(0, MAX_FACTOR_ATTEMPTS - r.attempts);
    const four = factor?.kind === 'NIF' ? 'os primeiros 4 dígitos do NIF/BI' : 'os últimos 4 dígitos do telefone';
    const wrong = link.pinHash ? `O código de confirmação ou ${four} não estão correctos.` : `${four[0].toUpperCase()}${four.slice(1)} não estão correctos.`;
    return {
      ok: false,
      error: new BusinessRuleError(
        r.locked ? this.stateMessage('LOCKED') : `${wrong} Restam ${left} tentativa(s).`,
        { attemptsLeft: left },
      ),
    };
  }
}
