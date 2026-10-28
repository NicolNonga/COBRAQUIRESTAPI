import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ContactRestrictions } from '@/shared/application/contact-restrictions.port';
import { ReminderGate } from '@/shared/application/reminder-gate.port';
import { maskEmail, maskPhone } from '@/shared/application/mask-pii';
import { Mailer } from '@/shared/application/mailer.port';
import { MessageHandler, OutboxEnvelope, OutboxHandler, PermanentMessageError } from '@/shared/application/message-handler';
import { DebtorMessagePayload, MessageTypes } from '@/shared/application/outbox.port';

/**
 * Mensagens ao devedor geradas pela régua de cobrança — passam SEMPRE pela outbox.
 *
 * DEBTOR_MESSAGES_MODE:
 *   - "log"  (por omissão, testes): não envia nada; escreve a mensagem completa nos logs do sistema;
 *   - "send": emails seguem pelo SMTP configurado. SMS ainda não tem fornecedor → continua só nos logs.
 */
@Injectable()
@OutboxHandler({ name: 'debtor.email-sender', types: [MessageTypes.DEBTOR_EMAIL], transactional: false, circuit: 'smtp' })
export class DebtorEmailHandler implements MessageHandler<DebtorMessagePayload> {
  private readonly logger = new Logger('MensagensDevedor');
  constructor(private readonly mailer: Mailer, private readonly cfg: ConfigService, private readonly restrictions: ContactRestrictions, private readonly gate: ReminderGate) {}

  async handle(m: OutboxEnvelope<DebtorMessagePayload>): Promise<void> {
    const p = m.payload;
    if (!p.to) throw new PermanentMessageError(`Devedor ${p.debtorName} sem email`);
    // última barreira: a oposição pode ter sido registada depois de a mensagem entrar na fila
    if ((await this.restrictions.blocked([p.debtorId])).get(p.debtorId)?.has('EMAIL')) {
      this.logger.warn({ canal: 'EMAIL', devedorId: p.debtorId, processo: p.processId }, 'Email suprimido: devedor opôs-se ao contacto');
      return;
    }
    if (!(await stillDue(this.gate, p, this.logger, 'EMAIL'))) return;
    if (this.cfg.get('DEBTOR_MESSAGES_MODE', 'log') !== 'send') {
      // modo de teste: o texto completo só aparece aqui; o destinatário vai sempre mascarado
      this.logger.log(
        { canal: 'EMAIL', modo: 'teste (não enviado)', para: maskEmail(p.to), devedorId: p.debtorId, processo: p.processId, assunto: p.subject, texto: p.text },
        `[TESTE] Email ao devedor #${p.debtorId} <${maskEmail(p.to)}>: ${p.subject ?? ''}`,
      );
      return;
    }
    await this.mailer.send({ to: p.to, subject: p.subject ?? 'Aviso de cobrança', text: p.text });
    await this.gate.markSent(p.reminderExecutionIds ?? []);
    this.logger.log({ canal: 'EMAIL', para: maskEmail(p.to), devedorId: p.debtorId, processo: p.processId }, 'Email enviado ao devedor');
  }
}

@Injectable()
@OutboxHandler({ name: 'debtor.sms-sender', types: [MessageTypes.DEBTOR_SMS], transactional: false })
export class DebtorSmsHandler implements MessageHandler<DebtorMessagePayload> {
  private readonly logger = new Logger('MensagensDevedor');
  constructor(private readonly restrictions: ContactRestrictions, private readonly gate: ReminderGate) {}

  async handle(m: OutboxEnvelope<DebtorMessagePayload>): Promise<void> {
    const p = m.payload;
    if (!p.to) throw new PermanentMessageError(`Devedor ${p.debtorName} sem telefone`);
    if ((await this.restrictions.blocked([p.debtorId])).get(p.debtorId)?.has('SMS')) {
      this.logger.warn({ canal: 'SMS', devedorId: p.debtorId, processo: p.processId }, 'SMS suprimido: devedor opôs-se ao contacto');
      return;
    }
    if (!(await stillDue(this.gate, p, this.logger, 'SMS'))) return;
    // ainda sem fornecedor de SMS: fica registado nos logs (e na fila de envios como entregue)
    this.logger.log(
      { canal: 'SMS', modo: 'sem fornecedor (não enviado)', para: maskPhone(p.to), devedorId: p.debtorId, processo: p.processId, texto: p.text },
      `[TESTE] SMS ao devedor #${p.debtorId} (${maskPhone(p.to)})`,
    );
  }
}

/**
 * Regra 8 da régua master: antes de enviar, confirma outra vez o estado. Se alguma factura/parcela da mensagem
 * já foi liquidada, a mensagem (cujo texto ficou desactualizado) não sai: as liquidadas ficam canceladas e as
 * restantes voltam ao motor, que as reagrupa com o texto certo.
 */
async function stillDue(gate: ReminderGate, p: DebtorMessagePayload, logger: Logger, canal: string): Promise<boolean> {
  if (!p.reminderExecutionIds?.length) return true;
  const { open, closed } = await gate.partition(p.reminderExecutionIds);
  if (!closed.length) return true;
  await gate.cancelMessage(open, closed);
  logger.warn({ canal, devedorId: p.debtorId, liquidadas: closed.length, reagendadas: open.length }, 'Lembrete cancelado: factura ou parcela já liquidada');
  return false;
}
