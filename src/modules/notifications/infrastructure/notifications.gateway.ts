import { Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { InjectDataSource } from '@nestjs/typeorm';
import {
  OnGatewayConnection,
  OnGatewayDisconnect,
  OnGatewayInit,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import type { Server, Socket } from 'socket.io';
import { DataSource } from 'typeorm';
import { inTenantTx } from '@/infrastructure/database/transaction-context';
import { assertTenantOperational, loadTenantState } from '@/infrastructure/database/tenant-access';
import { AccessTokenPayload } from '@/modules/auth/application/token-issuer.port';
import { allowedOrigins, tokenFromCookie } from '@/modules/auth/presentation/session-cookie';
import { RealTimeNotifier } from '@/shared/application/real-time-notifier.port';
import { RequestContext } from '@/shared/application/request-context';
import { TenantBlockedError } from '@/shared/domain/errors';
import { tenantBlockMessage } from '@/shared/domain/tenant';

/** Evento enviado ao ecrã antes de fechar a ligação de uma empresa sem acesso. */
export const SESSION_BLOCKED_EVENT = 'session.blocked';
const SWEEP_MS = 60_000;

/**
 * Gateway Socket.IO autenticado, com as mesmas regras das rotas HTTP:
 *  - o utilizador vem do JWT no handshake e só entra na sua sala (nunca escolhe o userId);
 *  - o token tem de trazer a empresa, o utilizador tem de estar activo com a mesma versão de token
 *    (terminar sessão / desactivar corta também o tempo real) e a empresa tem de estar operacional;
 *  - cada ligação fica também na sala da empresa, para a plataforma a poder fechar logo ao suspender;
 *  - de minuto a minuto revê as empresas com ligações abertas (fim do teste/assinatura, outra instância da API).
 */
@WebSocketGateway({ cors: { origin: true, credentials: true }, transports: ['websocket', 'polling'] })
export class NotificationsGateway extends RealTimeNotifier implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect, OnModuleDestroy {
  private readonly logger = new Logger(NotificationsGateway.name);
  @WebSocketServer() private server?: Server;
  private sweep?: ReturnType<typeof setInterval>;

  constructor(private readonly jwt: JwtService, private readonly cfg: ConfigService, @InjectDataSource() private readonly ds: DataSource) {
    super();
  }

  /**
   * A autenticação corre no handshake (middleware do Socket.IO), antes de a ligação ser aceite: uma sessão
   * inválida ou de uma empresa sem acesso nunca chega a ficar ligada. A recusa leva a razão (connect_error).
   */
  afterInit(server: Server): void {
    server.use((client, next) => {
      this.authenticate(client)
        .then(() => next())
        .catch((e: Error) => {
          const err = new Error(e instanceof TenantBlockedError ? e.message : 'Sessão inválida') as Error & { data?: unknown };
          if (e instanceof TenantBlockedError) err.data = { code: 'TENANT_BLOCKED', message: e.message };
          this.logger.warn({ socketId: client.id, reason: e.message }, 'Ligação socket recusada');
          next(err);
        });
    });
    if (this.cfg.get('NODE_ENV') === 'test') return;
    this.sweep = setInterval(() => void this.recheckTenants(), SWEEP_MS);
    this.sweep.unref?.();
  }

  onModuleDestroy(): void {
    clearInterval(this.sweep);
  }

  private async authenticate(client: Socket): Promise<void> {
    const raw = (client.handshake.auth?.token as string | undefined) ?? client.handshake.headers.authorization;
    let token = raw?.replace(/^Bearer\s+/i, '');
    if (!token) {
      // sessão por cookie HttpOnly: só aceita de origens autorizadas (evita sequestro de ligação entre sites)
      token = tokenFromCookie(client.handshake) ?? undefined;
      const allowed = allowedOrigins(this.cfg);
      if (token && allowed && !allowed.includes(String(client.handshake.headers.origin))) throw new Error('origin not allowed');
    }
    if (!token) throw new Error('missing token');
    const payload = await this.jwt.verifyAsync<AccessTokenPayload>(token);
    if (!Number.isInteger(payload.tid) || payload.tid <= 0) throw new Error('token sem empresa');
    await this.assertAllowed(payload);
    client.data.userId = payload.sub;
    client.data.tenantId = payload.tid;
  }

  async handleConnection(client: Socket): Promise<void> {
    // já autenticado no handshake: só entra na sua sala e na da empresa
    await client.join([`user-${client.data.userId}`, `tenant-${client.data.tenantId}`]);
    this.logger.debug({ socketId: client.id, userId: client.data.userId, tenantId: client.data.tenantId }, 'Socket ligado');
  }

  /** Empresa operacional e utilizador activo com a mesma versão de token, na empresa do token (RLS). */
  private assertAllowed(payload: AccessTokenPayload): Promise<void> {
    return RequestContext.run({ requestId: `socket:${payload.sub}`, tenantId: payload.tid }, () =>
      inTenantTx(this.ds, async (m) => {
        await assertTenantOperational(m);
        const [u]: Array<{ active: boolean; tv: number }> = await m.query(
          'SELECT is_active AS active, token_version AS tv FROM users WHERE id = $1',
          [payload.sub],
        );
        if (!u || !u.active || u.tv !== payload.tv) throw new Error('sessão inválida');
      }),
    );
  }

  handleDisconnect(client: Socket): void {
    this.logger.debug({ socketId: client.id, userId: client.data?.userId }, 'Socket desligado');
  }

  emitToUser(userId: number, event: string, data: unknown): void {
    this.server?.to(`user-${userId}`).emit(event, data);
  }

  override disconnectTenant(tenantId: number, message: string): void {
    if (!this.server) return;
    const room = this.server.in(`tenant-${tenantId}`);
    room.emit(SESSION_BLOCKED_EVENT, { code: 'TENANT_BLOCKED', message });
    room.disconnectSockets(true);
    this.logger.log({ tenantId }, 'Ligações em tempo real da empresa fechadas (sem acesso)');
  }

  /** Revê as empresas com ligações abertas e fecha as que deixaram de ter acesso. */
  async recheckTenants(): Promise<void> {
    if (!this.server) return;
    const tenants = new Set<number>();
    for (const s of (await this.server.fetchSockets()) as Array<{ data: { tenantId?: number } }>) if (s.data?.tenantId) tenants.add(s.data.tenantId);
    for (const tenantId of tenants) {
      try {
        const state = await RequestContext.run({ requestId: `socket-sweep:${tenantId}`, tenantId }, () => inTenantTx(this.ds, (m) => loadTenantState(m)));
        const msg = state ? tenantBlockMessage(state) : 'A empresa já não existe.';
        if (msg) this.disconnectTenant(tenantId, msg);
      } catch (e) {
        this.logger.warn({ tenantId, err: e }, 'Não foi possível rever as ligações da empresa');
      }
    }
  }
}
