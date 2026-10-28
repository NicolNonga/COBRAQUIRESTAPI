import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { RealTimeNotifier } from '@/shared/application/real-time-notifier.port';
import { tenantBlockMessage, TenantStatus } from '@/shared/domain/tenant';
import { noticeDue, parseNoticeDays } from '../domain/tenant-lifecycle';
import { PlatformDb } from '../infrastructure/platform-db';
import { TenantMessagesService } from './tenant-messages.service';

const fmt = (d: Date) => new Intl.DateTimeFormat('pt-PT', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: 'Africa/Luanda' }).format(d);

/**
 * Job `tenants.lifecycle` (de hora a hora, idempotente):
 *  1. passa a EXPIRED os testes e as assinaturas que terminaram (o acesso já estava bloqueado desde o fim; isto deixa
 *     o estado e o histórico certos e pára os jobs dessa empresa);
 *  2. avisa os administradores da empresa a 7, 3 e 1 dia(s) do fim (TENANT_NOTICE_DAYS). Cada aviso é reservado em
 *     `tenant_lifecycle_notices` antes de sair; se o envio falhar a reserva é desfeita e tenta-se na hora seguinte.
 */
@Injectable()
export class TenantLifecycleJob {
  private readonly logger = new Logger('Empresas');

  constructor(
    private readonly db: PlatformDb,
    private readonly messages: TenantMessagesService,
    private readonly cfg: ConfigService,
    private readonly realtime: RealTimeNotifier,
  ) {}

  async run(now = new Date()): Promise<{ expired: number; notices: number }> {
    const expired = await this.expire();
    const notices = await this.notify(now);
    return { expired, notices };
  }

  private async expire(): Promise<number> {
    return this.db.tx(async (m) => {
      const rows = PlatformDb.rows<{ id: number; name: string; from: TenantStatus; reason: string }>(await m.query(`
        WITH due AS (
          SELECT id, status,
                 CASE WHEN status = 'TRIAL' THEN 'Fim do período de teste' ELSE 'Fim da assinatura' END AS reason
            FROM tenants
           WHERE (status = 'TRIAL' AND trial_end_at <= now()) OR (status = 'ACTIVE' AND paid_until <= now())
           FOR UPDATE SKIP LOCKED
        )
        UPDATE tenants t SET status = 'EXPIRED', status_reason = due.reason, status_changed_at = now(),
                             status_changed_by_admin_id = NULL, updated_at = now()
          FROM due WHERE t.id = due.id
        RETURNING t.id, t.name, due.status AS "from", due.reason`));
      for (const r of rows) {
        await m.query(`INSERT INTO tenant_status_history (tenant_id, from_status, to_status, reason) VALUES ($1, $2, 'EXPIRED', $3)`, [r.id, r.from, r.reason]);
        await this.db.audit(m, { adminId: null, action: 'TENANT_EXPIRED', tenantId: r.id, details: { from: r.from, reason: r.reason } });
        this.logger.log({ tenantId: r.id, from: r.from }, 'Empresa expirada');
      }
      return rows;
    }).then((rows) => {
      // depois do COMMIT: quem ainda tem o ecrã aberto vê logo a razão
      for (const r of rows) {
        this.realtime.disconnectTenant(r.id, tenantBlockMessage({ id: r.id, name: r.name, status: 'EXPIRED', statusReason: r.reason, trialEndAt: null, paidUntil: null }) ?? '');
      }
      return rows.length;
    });
  }

  private async notify(now: Date): Promise<number> {
    const thresholds = parseNoticeDays(this.cfg.get<string>('TENANT_NOTICE_DAYS'));
    if (!thresholds.length) return 0;
    const horizon = Math.max(...thresholds);
    const tenants: Array<{ id: number; name: string; status: TenantStatus; trialStartAt: Date | null; trialEndAt: Date | null; paidUntil: Date | null }> =
      await this.db.query(
        `SELECT id, name, status, trial_start_at AS "trialStartAt", trial_end_at AS "trialEndAt", paid_until AS "paidUntil"
           FROM tenants
          WHERE (status = 'TRIAL' AND trial_end_at > now() AND trial_end_at <= now() + make_interval(days => $1))
             OR (status = 'ACTIVE' AND paid_until > now() AND paid_until <= now() + make_interval(days => $1))`,
        [horizon],
      );
    let sent = 0;
    for (const t of tenants) {
      const due = noticeDue(t, thresholds, now);
      if (!due) continue;
      const [claim] = await this.db.query(
        `INSERT INTO tenant_lifecycle_notices (tenant_id, kind, period_end, days_before) VALUES ($1, $2, $3, $4)
         ON CONFLICT ON CONSTRAINT ux_tenant_lifecycle_notice DO NOTHING RETURNING id`,
        [t.id, due.kind, due.periodEnd, due.daysBefore],
      );
      if (!claim) continue; // já avisado
      const what = due.kind === 'TRIAL' ? 'O período de teste' : 'A assinatura';
      const when = due.daysLeft <= 1 ? 'termina amanhã' : `termina dentro de ${due.daysLeft} dias`;
      try {
        const recipients = await this.messages.notifyAdmins(t.id, {
          key: `tenant-notice:${t.id}:${due.kind}:${due.periodEnd.toISOString()}:${due.daysBefore}`,
          title: `${what} do Cobraqui ${when}`,
          message:
            `${what} da empresa ${t.name} termina a ${fmt(due.periodEnd)}. ` +
            `Depois dessa data o acesso de toda a equipa fica bloqueado até à renovação. Para continuar sem interrupções, contacte a equipa Cobraqui.`,
          priority: due.daysBefore <= 3 ? 'high' : 'medium',
        });
        await this.db.query('UPDATE tenant_lifecycle_notices SET recipients = $2 WHERE id = $1', [claim.id, recipients]);
        sent++;
      } catch (err) {
        await this.db.query('DELETE FROM tenant_lifecycle_notices WHERE id = $1', [claim.id]).catch(() => undefined);
        this.logger.error({ tenantId: t.id, err }, 'Aviso de fim não enviado; nova tentativa na próxima execução');
      }
    }
    return sent;
  }
}
