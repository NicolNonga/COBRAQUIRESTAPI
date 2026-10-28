import { createHash, randomBytes } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { tenantQuery, txStorage } from '@/infrastructure/database/transaction-context';
import { PasswordResetTokenRepository } from '@/modules/auth/domain/password-reset-token.repository';
import { EmailSendPayload, MessageTypes, NotificationRequestedPayload, Outbox } from '@/shared/application/outbox.port';
import { RequestContext } from '@/shared/application/request-context';
import { UnitOfWork } from '@/shared/application/unit-of-work.port';

const sha256 = (v: string) => createHash('sha256').update(v).digest('hex');

/**
 * LINK_FORGET_PASSWORD: ".../reset-password?token=" ou ".../reset-password/" recebem o token no fim; sem nenhum dos dois
 * usa-se o formato de caminho do frontend (/reset-password/<token>).
 */
export const resetLink = (base: string, token: string): string => (/[=/]$/.test(base) ? `${base}${token}` : `${base}/${token}`);

export interface TenantNotice {
  /** chave lógica do aviso: a mesma chave nunca gera duas mensagens */
  key: string;
  title: string;
  message: string;
  priority: 'low' | 'medium' | 'high';
}

/**
 * O que a plataforma manda para dentro de uma empresa: convite do primeiro administrador e avisos de fim.
 * Corre com a ligação e o papel das empresas, no contexto dessa empresa (RLS), pela fila de envio normal.
 */
@Injectable()
export class TenantMessagesService {
  constructor(
    private readonly resetTokens: PasswordResetTokenRepository,
    private readonly outbox: Outbox,
    private readonly uow: UnitOfWork,
    private readonly cfg: ConfigService,
    @InjectDataSource() private readonly ds: DataSource,
  ) {}

  private inTenant<T>(tenantId: number, fn: () => Promise<T>): Promise<T> {
    const parent = RequestContext.get();
    // sempre uma transacção nova desta empresa, mesmo que quem chama já esteja numa (p.ex. o lock do job)
    return txStorage.exit(() =>
      RequestContext.run({ requestId: `${parent?.requestId ?? 'platform'}:t${tenantId}`, ip: parent?.ip, tenantId }, () => this.uow.run(fn)),
    );
  }

  /**
   * Convite: link para o administrador definir a palavra-passe (o mesmo mecanismo da recuperação, com validade maior).
   * Ninguém na plataforma fica a saber a palavra-passe do cliente.
   */
  async sendInvite(tenantId: number, tenantName: string, user: { email: string; fullName: string | null }): Promise<{ link: string; expiresAt: Date }> {
    const token = randomBytes(32).toString('hex');
    const hours = Number(this.cfg.get('PLATFORM_INVITE_TTL_HOURS') ?? 72);
    const expiresAt = new Date(Date.now() + hours * 3_600_000);
    const link = resetLink(String(this.cfg.get('LINK_FORGET_PASSWORD') ?? ''), token);
    await this.inTenant(tenantId, async () => {
      await this.resetTokens.invalidateAllFor(user.email); // só o último convite vale
      await this.resetTokens.create(user.email, sha256(token), expiresAt);
      await this.outbox.enqueue<EmailSendPayload>({
        type: MessageTypes.EMAIL_SEND,
        sensitive: true, // o link dá acesso à conta
        maxAttempts: 10,
        payload: {
          to: user.email,
          subject: `Acesso ao Cobraqui — ${tenantName}`,
          text:
            `Olá${user.fullName ? ` ${user.fullName}` : ''},\n\n` +
            `A empresa ${tenantName} já tem acesso ao Cobraqui e a sua conta de administrador foi criada.\n` +
            `Defina a sua palavra-passe neste link (válido ${hours} horas):\n${link}\n\n` +
            `Depois de entrar, pode criar os gestores e agentes da sua equipa.`,
        },
      });
    });
    return { link, expiresAt };
  }

  /** Aviso no sino e por email a todos os administradores activos da empresa. Devolve quantos receberam. */
  async notifyAdmins(tenantId: number, notice: TenantNotice): Promise<number> {
    return this.inTenant(tenantId, async () => {
      const admins: Array<{ id: number; email: string }> = await tenantQuery(
        this.ds,
        `SELECT u.id, u.email FROM users u JOIN roles r ON r.id = u.role_id
          WHERE r.slug = 'super-admin' AND u.is_active ORDER BY u.id`,
      );
      if (!admins.length) return 0;
      await this.outbox.enqueue<NotificationRequestedPayload>({
        type: MessageTypes.NOTIFICATION_REQUESTED,
        dedupKey: `${notice.key}:bell`,
        maxAttempts: 10,
        payload: { items: admins.map((a) => ({ userId: a.id, type: 'tenant.lifecycle', title: notice.title, message: notice.message, priority: notice.priority })) },
      });
      await this.outbox.enqueueMany<EmailSendPayload>(
        admins.map((a) => ({
          type: MessageTypes.EMAIL_SEND,
          dedupKey: `${notice.key}:mail:${a.id}`,
          maxAttempts: 10,
          payload: { to: a.email, subject: notice.title, text: `${notice.message}\n\n— Equipa Cobraqui` },
        })),
      );
      return admins.length;
    });
  }
}
