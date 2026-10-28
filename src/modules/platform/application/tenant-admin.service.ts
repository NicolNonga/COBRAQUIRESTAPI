import { randomBytes } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EntityManager } from 'typeorm';
import { isUniqueViolation, pgError } from '@/infrastructure/database/pg-errors';
import { grantDefaultPermissions } from '@/modules/access-control/infrastructure/permission-catalog.sync';
import { PasswordHasher } from '@/shared/application/password-hasher.port';
import { RealTimeNotifier } from '@/shared/application/real-time-notifier.port';
import { ConflictError, NotFoundError, ValidationError } from '@/shared/domain/errors';
import { effectiveStatus, tenantBlockMessage, TenantStatus } from '@/shared/domain/tenant';
import {
  assertAllowed,
  availableActions,
  LifecycleTenant,
  planSubscription,
  planTrial,
  requireReason,
  resolveReactivation,
  statusLabel,
  trialEndFrom,
} from '../domain/tenant-lifecycle';
import { PlatformPrincipal } from '../domain/platform-admin';
import { PlatformDb } from '../infrastructure/platform-db';
import { TENANT_DEFAULTS_SQL } from '../infrastructure/tenant-defaults.sql';
import { TenantMessagesService } from './tenant-messages.service';

const DAY = 86_400_000;

export interface TenantRow {
  id: number;
  publicId: string;
  name: string;
  legalName: string | null;
  nif: string | null;
  contactEmail: string | null;
  contactPhone: string | null;
  address: string | null;
  notes: string | null;
  plan: string | null;
  status: TenantStatus;
  statusReason: string | null;
  statusChangedAt: Date | null;
  trialStartAt: Date | null;
  trialEndAt: Date | null;
  paidUntil: Date | null;
  activatedAt: Date | null;
  ownerUserId: number | null;
  settings: Record<string, unknown>;
  createdAt: Date;
}

const TENANT_COLUMNS = `
  t.id, t.public_id AS "publicId", t.name, t.legal_name AS "legalName", t.nif, t.contact_email AS "contactEmail",
  t.contact_phone AS "contactPhone", t.address, t.notes, t.plan, t.status, t.status_reason AS "statusReason",
  t.status_changed_at AS "statusChangedAt", t.trial_start_at AS "trialStartAt", t.trial_end_at AS "trialEndAt",
  t.paid_until AS "paidUntil", t.activated_at AS "activatedAt", t.owner_user_id AS "ownerUserId", t.settings,
  t.created_at AS "createdAt"`;

export interface CreateTenantInput {
  name: string;
  legalName?: string | null;
  nif?: string | null;
  contactEmail?: string | null;
  contactPhone?: string | null;
  address?: string | null;
  notes?: string | null;
  plan?: string | null;
  baseCurrency?: string | null;
  /** como começa: período de teste (por omissão), já paga, ou por activar */
  start?: 'TRIAL' | 'ACTIVE' | 'PENDING';
  trialDays?: number | null;
  paidUntil?: string | Date | null;
  amount?: number | null;
  reference?: string | null;
  admin: { fullName: string; email: string };
}

export type UpdateTenantInput = Partial<Pick<CreateTenantInput, 'name' | 'legalName' | 'nif' | 'contactEmail' | 'contactPhone' | 'address' | 'notes' | 'plan'>>;

export interface SubscriptionInput {
  plan: string;
  paidUntil: string | Date;
  amount?: number | null;
  currencyCode?: string | null;
  reference?: string | null;
  notes?: string | null;
}

const clean = (v: string | null | undefined) => (typeof v === 'string' && v.trim() ? v.trim() : null);
const asDate = (v: string | Date | null | undefined, what: string): Date => {
  const d = v instanceof Date ? v : v ? new Date(v) : null;
  if (!d || Number.isNaN(d.getTime())) throw new ValidationError(`Indique ${what}.`);
  return d;
};

/**
 * Gestão das empresas pela equipa Cobraqui. Tudo com a ligação da plataforma; cada alteração de estado fica no histórico
 * da empresa (com motivo e responsável) e no registo da plataforma.
 */
@Injectable()
export class TenantAdminService {
  private readonly logger = new Logger('Plataforma');

  constructor(
    private readonly db: PlatformDb,
    private readonly hasher: PasswordHasher,
    private readonly messages: TenantMessagesService,
    private readonly cfg: ConfigService,
    private readonly realtime: RealTimeNotifier,
  ) {}

  /** Depois de uma mudança de estado: se a empresa ficou sem acesso, fecha já as ligações em tempo real dela. */
  private async closeIfBlocked(id: number): Promise<void> {
    const t = await this.row(id);
    const msg = tenantBlockMessage({ id: t.id, name: t.name, status: t.status, statusReason: t.statusReason, trialEndAt: t.trialEndAt, paidUntil: t.paidUntil });
    if (msg) this.realtime.disconnectTenant(id, msg);
  }

  private get showInviteLink(): boolean {
    // em produção o link só segue por email: ninguém na plataforma deve poder entrar como o cliente
    return this.cfg.get('NODE_ENV') !== 'production';
  }

  defaultTrialDays(): number {
    return Number(this.cfg.get('PLATFORM_DEFAULT_TRIAL_DAYS') ?? 30);
  }

  // ───────────────────────────── leitura ─────────────────────────────

  private decorate(t: TenantRow, usage?: Record<string, unknown>, now = new Date()) {
    const effective = effectiveStatus(t, now);
    const end = t.status === 'TRIAL' ? t.trialEndAt : t.status === 'ACTIVE' ? t.paidUntil : null;
    const daysLeft = end && effective === t.status ? Math.ceil((new Date(end).getTime() - now.getTime()) / DAY) : null;
    return {
      ...t,
      effectiveStatus: effective,
      periodEnd: end,
      daysLeft,
      actions: availableActions(t, now),
      usage: usage ?? null,
    };
  }

  async list(filters: { status?: string; q?: string; expiringDays?: number; page?: number; perPage?: number }) {
    const page = Math.max(1, filters.page ?? 1);
    const perPage = Math.min(100, Math.max(1, filters.perPage ?? 20));
    const where: string[] = ["t.status <> 'DELETED'"];
    const params: unknown[] = [];
    const p = (v: unknown) => (params.push(v), `$${params.length}`);
    if (filters.q?.trim()) {
      const like = p(`%${filters.q.trim()}%`);
      where.push(`(t.name ILIKE ${like} OR t.legal_name ILIKE ${like} OR t.nif ILIKE ${like} OR t.contact_email ILIKE ${like})`);
    }
    if (filters.status === 'EXPIRED') {
      where.push(`(t.status = 'EXPIRED' OR (t.status = 'TRIAL' AND t.trial_end_at <= now()) OR (t.status = 'ACTIVE' AND t.paid_until <= now()))`);
    } else if (filters.status === 'TRIAL') {
      where.push(`t.status = 'TRIAL' AND (t.trial_end_at IS NULL OR t.trial_end_at > now())`);
    } else if (filters.status === 'ACTIVE') {
      where.push(`t.status = 'ACTIVE' AND (t.paid_until IS NULL OR t.paid_until > now())`);
    } else if (filters.status) {
      where.push(`t.status = ${p(filters.status)}`);
    }
    if (filters.expiringDays) {
      const d = p(Math.min(90, Math.max(1, filters.expiringDays)));
      where.push(`((t.status = 'TRIAL' AND t.trial_end_at > now() AND t.trial_end_at <= now() + make_interval(days => ${d}))
                OR (t.status = 'ACTIVE' AND t.paid_until > now() AND t.paid_until <= now() + make_interval(days => ${d})))`);
    }
    const sqlWhere = where.join(' AND ');
    const [{ total }] = await this.db.query(`SELECT count(*)::int AS total FROM tenants t WHERE ${sqlWhere}`, params);
    const rows: Array<TenantRow & { usage: Record<string, unknown> }> = await this.db.query(
      `SELECT ${TENANT_COLUMNS},
              json_build_object('usersTotal', u.users_total, 'usersActive', u.users_active, 'debtors', u.debtors,
                                'openProcesses', u.open_processes, 'lastLoginAt', u.last_login_at) AS usage
         FROM tenants t LEFT JOIN platform_tenant_usage() u ON u.tenant_id = t.id
        WHERE ${sqlWhere}
        ORDER BY COALESCE(CASE t.status WHEN 'TRIAL' THEN t.trial_end_at WHEN 'ACTIVE' THEN t.paid_until END, 'infinity') ASC, t.name ASC
        LIMIT ${perPage} OFFSET ${(page - 1) * perPage}`,
      params,
    );
    const now = new Date();
    return { data: rows.map(({ usage, ...t }) => this.decorate(t, usage, now)), meta: { total, page, perPage, lastPage: Math.max(1, Math.ceil(total / perPage)) } };
  }

  /** Números do topo: quantas em cada estado e quantas acabam nos próximos 7 dias. */
  async summary() {
    const [r] = await this.db.query(`
      SELECT count(*) FILTER (WHERE status <> 'DELETED')::int AS total,
             count(*) FILTER (WHERE status = 'TRIAL' AND (trial_end_at IS NULL OR trial_end_at > now()))::int AS trial,
             count(*) FILTER (WHERE status = 'ACTIVE' AND (paid_until IS NULL OR paid_until > now()))::int AS active,
             count(*) FILTER (WHERE status = 'EXPIRED' OR (status = 'TRIAL' AND trial_end_at <= now()) OR (status = 'ACTIVE' AND paid_until <= now()))::int AS expired,
             count(*) FILTER (WHERE status = 'SUSPENDED')::int AS suspended,
             count(*) FILTER (WHERE status = 'PENDING')::int AS pending,
             count(*) FILTER (WHERE status = 'DEACTIVATED')::int AS deactivated,
             count(*) FILTER (WHERE (status = 'TRIAL' AND trial_end_at > now() AND trial_end_at <= now() + interval '7 days')
                                 OR (status = 'ACTIVE' AND paid_until > now() AND paid_until <= now() + interval '7 days'))::int AS "expiringSoon"
        FROM tenants`);
    return r;
  }

  private async row(id: number, m?: EntityManager, lock = false): Promise<TenantRow> {
    const q = (sql: string, params: unknown[]) => (m ? m.query(sql, params) : this.db.query(sql, params));
    const [t]: TenantRow[] = await q(`SELECT ${TENANT_COLUMNS} FROM tenants t WHERE t.id = $1 AND t.status <> 'DELETED'${lock ? ' FOR UPDATE' : ''}`, [id]);
    if (!t) throw new NotFoundError('Empresa não encontrada');
    return t;
  }

  async get(id: number) {
    const t = await this.row(id);
    const [usage] = await this.db.query(
      `SELECT users_total AS "usersTotal", users_active AS "usersActive", debtors, open_processes AS "openProcesses", last_login_at AS "lastLoginAt"
         FROM platform_tenant_usage() WHERE tenant_id = $1`,
      [id],
    );
    const admins = await this.db.query(
      `SELECT id, full_name AS "fullName", email, is_active AS "isActive", first_access AS "firstAccess", last_login_at AS "lastLoginAt"
         FROM platform_tenant_admins($1)`,
      [id],
    );
    const subscriptions = await this.db.query(
      `SELECT s.id, s.plan, s.starts_at AS "startsAt", s.ends_at AS "endsAt", s.amount, s.currency_code AS "currencyCode", s.reference, s.notes,
              s.created_at AS "createdAt", a.full_name AS "recordedBy"
         FROM tenant_subscription_periods s LEFT JOIN platform_admins a ON a.id = s.recorded_by_admin_id
        WHERE s.tenant_id = $1 ORDER BY s.created_at DESC LIMIT 50`,
      [id],
    );
    return { ...this.decorate(t, usage), admins, subscriptions, defaultTrialDays: this.defaultTrialDays() };
  }

  /** Linha do tempo: mudanças de estado, acções da plataforma e avisos enviados. */
  async history(id: number) {
    await this.row(id);
    const rows = await this.db.query(
      `SELECT * FROM (
         SELECT h.created_at AS at, 'STATUS' AS kind, h.from_status AS "fromStatus", h.to_status AS "toStatus", h.reason,
                NULL::text AS action, NULL::jsonb AS details, a.full_name AS actor
           FROM tenant_status_history h LEFT JOIN platform_admins a ON a.id = h.changed_by_admin_id
          WHERE h.tenant_id = $1
         UNION ALL
         SELECT l.created_at, 'ACTION', NULL, NULL, NULL, l.action, l.details, a.full_name
           FROM platform_audit_logs l LEFT JOIN platform_admins a ON a.id = l.admin_id
          WHERE l.tenant_id = $1
            -- as mudanças de estado já aparecem pelo histórico de estados: aqui só o resto (convites, dados, prolongamentos, renovações)
            AND l.action NOT IN ('TENANT_STATUS_CHANGED', 'TENANT_CREATED', 'TENANT_EXPIRED')
            AND NOT (l.details ? 'to' AND l.details->>'from' IS DISTINCT FROM l.details->>'to')
         UNION ALL
         SELECT n.sent_at, 'NOTICE', NULL, NULL, NULL, n.kind,
                jsonb_build_object('daysBefore', n.days_before, 'periodEnd', n.period_end, 'recipients', n.recipients), NULL
           FROM tenant_lifecycle_notices n WHERE n.tenant_id = $1
       ) x ORDER BY at DESC LIMIT 200`,
      [id],
    );
    return rows;
  }

  // ───────────────────────────── criação ─────────────────────────────

  /**
   * Cria a empresa numa só transacção: linha da empresa, histórico, perfis com as permissões do catálogo, catálogos,
   * régua master, integração em rascunho e o primeiro administrador. Se algum passo falhar não fica nada a meio.
   * O convite (link para definir a palavra-passe) segue depois do COMMIT pela fila de envio.
   */
  async create(input: CreateTenantInput, admin: PlatformPrincipal) {
    const name = clean(input.name);
    if (!name || name.length < 2) throw new ValidationError('Indique o nome da empresa.');
    const adminEmail = clean(input.admin?.email)?.toLowerCase();
    const adminName = clean(input.admin?.fullName);
    if (!adminEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(adminEmail)) throw new ValidationError('Indique um email válido para o administrador da empresa.');
    if (!adminName) throw new ValidationError('Indique o nome do administrador da empresa.');
    const start = input.start ?? 'TRIAL';
    const now = new Date();
    const plan = clean(input.plan);
    let trialEndAt: Date | null = null;
    let paidUntil: Date | null = null;
    if (start === 'TRIAL') trialEndAt = trialEndFrom(input.trialDays ?? this.defaultTrialDays(), now);
    if (start === 'ACTIVE') {
      if (!plan) throw new ValidationError('Indique o plano da assinatura.');
      paidUntil = asDate(input.paidUntil, 'até quando está paga a assinatura');
      if (paidUntil.getTime() <= now.getTime()) throw new ValidationError('A data "pago até" tem de ser futura.');
    }
    const currency = (clean(input.baseCurrency) ?? this.cfg.get<string>('BASE_CURRENCY_CODE') ?? 'AOA').toUpperCase();
    // conta ainda sem palavra-passe utilizável: o administrador define a sua pelo convite
    const unusableHash = await this.hasher.hash(randomBytes(32).toString('base64url'));

    let created: { id: number; userId: number };
    try {
      created = await this.db.tx(async (m) => {
        const [t] = await m.query(
          `INSERT INTO tenants (name, legal_name, nif, contact_email, contact_phone, address, notes, plan, status, status_reason,
                               status_changed_at, status_changed_by_admin_id, trial_start_at, trial_end_at, paid_until, activated_at,
                               created_by_admin_id, settings)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NULL, now(), $10, $11, $12, $13, $14, $10, $15::jsonb)
           RETURNING id`,
          [
            name, clean(input.legalName), clean(input.nif), clean(input.contactEmail)?.toLowerCase() ?? null, clean(input.contactPhone),
            clean(input.address), clean(input.notes), plan, start, admin.id,
            trialEndAt ? now : null, trialEndAt, paidUntil, start === 'ACTIVE' ? now : null, JSON.stringify({ baseCurrency: currency }),
          ],
        );
        const tenantId: number = t.id;
        await m.query(
          `INSERT INTO tenant_status_history (tenant_id, from_status, to_status, reason, changed_by_admin_id) VALUES ($1, NULL, $2, $3, $4)`,
          [tenantId, start, start === 'TRIAL' ? `Empresa criada com ${input.trialDays ?? this.defaultTrialDays()} dias de teste` : start === 'ACTIVE' ? 'Empresa criada com assinatura paga' : 'Empresa criada por activar', admin.id],
        );
        if (start === 'ACTIVE') {
          await m.query(
            `INSERT INTO tenant_subscription_periods (tenant_id, plan, starts_at, ends_at, amount, currency_code, reference, recorded_by_admin_id)
             VALUES ($1, $2, now(), $3, $4, $5, $6, $7)`,
            [tenantId, plan, paidUntil, input.amount ?? null, currency, clean(input.reference), admin.id],
          );
        }

        // daqui em diante: dados da empresa nova, sob RLS (só a desta empresa)
        await this.db.enterTenant(m, tenantId);
        await m.query(TENANT_DEFAULTS_SQL);
        await grantDefaultPermissions((sql, p) => m.query(sql, p));
        const [u] = await m.query(
          `INSERT INTO users (full_name, email, password_hash, role_id, first_access)
           SELECT $1, $2, $3, r.id, true FROM roles r WHERE r.slug = 'super-admin'
           RETURNING id`,
          [adminName, adminEmail, unusableHash],
        );
        await m.query('UPDATE tenants SET owner_user_id = $2, updated_at = now() WHERE id = $1', [tenantId, u.id]);
        await this.db.audit(m, {
          adminId: admin.id,
          action: 'TENANT_CREATED',
          tenantId,
          details: { name, start, plan, trialEndAt, paidUntil, adminEmail },
        });
        return { id: tenantId, userId: u.id };
      });
    } catch (e) {
      throw this.friendlyConflict(e);
    }
    this.logger.log({ tenantId: created.id, adminId: admin.id, start }, 'Empresa criada');
    const invite = await this.invite(created.id, name, { id: created.userId, email: adminEmail, fullName: adminName }, admin);
    return { id: created.id, adminUserId: created.userId, invite };
  }

  private friendlyConflict(e: unknown): unknown {
    if (isUniqueViolation(e, 'ux_tenants_name')) return new ConflictError('Já existe uma empresa com este nome.');
    if (isUniqueViolation(e, 'ux_users_email')) {
      return new ConflictError('Este email já pertence a um utilizador de outra empresa. Cada pessoa só pode estar numa empresa: use outro email.');
    }
    if (pgError(e)?.code === '23505') return new ConflictError('Já existe um registo com estes dados.');
    return e;
  }

  private async invite(tenantId: number, tenantName: string, user: { id: number; email: string; fullName: string | null }, admin: PlatformPrincipal) {
    try {
      const r = await this.messages.sendInvite(tenantId, tenantName, user);
      await this.db.tx((m) => this.db.audit(m, { adminId: admin.id, action: 'TENANT_INVITE_SENT', tenantId, details: { userId: user.id, email: user.email, expiresAt: r.expiresAt } }));
      return { sent: true, email: user.email, expiresAt: r.expiresAt, link: this.showInviteLink ? r.link : undefined };
    } catch (err) {
      // a empresa fica criada; o convite pode reenviar-se a partir do detalhe
      this.logger.error({ tenantId, err }, 'Convite do administrador não foi enviado');
      return { sent: false, email: user.email, error: 'O convite não foi enviado. Use "Reenviar convite" no detalhe da empresa.' };
    }
  }

  async resendInvite(id: number, userId: number | undefined, admin: PlatformPrincipal) {
    const t = await this.row(id);
    const admins: Array<{ id: number; email: string; fullName: string | null; isActive: boolean }> = await this.db.query(
      `SELECT id, email, full_name AS "fullName", is_active AS "isActive" FROM platform_tenant_admins($1)`,
      [id],
    );
    const target = admins.find((a) => a.id === (userId ?? t.ownerUserId)) ?? (userId ? undefined : admins[0]);
    if (!target) throw new NotFoundError('Administrador da empresa não encontrado');
    if (!target.isActive) throw new ValidationError('Este administrador está inactivo na empresa.');
    return this.invite(id, t.name, target, admin);
  }

  async update(id: number, input: UpdateTenantInput, admin: PlatformPrincipal) {
    const fields: Array<[string, unknown]> = [];
    const set = (col: string, v: unknown) => fields.push([col, v]);
    if (input.name !== undefined) {
      const n = clean(input.name);
      if (!n || n.length < 2) throw new ValidationError('Indique o nome da empresa.');
      set('name', n);
    }
    if (input.legalName !== undefined) set('legal_name', clean(input.legalName));
    if (input.nif !== undefined) set('nif', clean(input.nif));
    if (input.contactEmail !== undefined) set('contact_email', clean(input.contactEmail)?.toLowerCase() ?? null);
    if (input.contactPhone !== undefined) set('contact_phone', clean(input.contactPhone));
    if (input.address !== undefined) set('address', clean(input.address));
    if (input.notes !== undefined) set('notes', clean(input.notes));
    if (input.plan !== undefined) set('plan', clean(input.plan));
    if (!fields.length) return this.get(id);
    try {
      await this.db.tx(async (m) => {
        const before = await this.row(id, m, true);
        await m.query(
          `UPDATE tenants SET ${fields.map(([c], i) => `${c} = $${i + 2}`).join(', ')}, updated_at = now() WHERE id = $1`,
          [id, ...fields.map(([, v]) => v)],
        );
        const changed = Object.fromEntries(fields.map(([c, v]) => [c, { from: (before as unknown as Record<string, unknown>)[toCamel(c)] ?? null, to: v }]));
        await this.db.audit(m, { adminId: admin.id, action: 'TENANT_UPDATED', tenantId: id, details: changed });
      });
    } catch (e) {
      throw this.friendlyConflict(e);
    }
    return this.get(id);
  }

  // ───────────────────────────── estados ─────────────────────────────

  private lifecycle(t: TenantRow): LifecycleTenant {
    return { status: t.status, trialStartAt: t.trialStartAt, trialEndAt: t.trialEndAt, paidUntil: t.paidUntil };
  }

  /** Muda o estado (se mudou), regista no histórico e no registo da plataforma. */
  private async setStatus(
    m: EntityManager,
    t: TenantRow,
    to: TenantStatus,
    reason: string | null,
    admin: PlatformPrincipal | null,
    extra: Record<string, unknown> = {},
    action = 'TENANT_STATUS_CHANGED',
  ): Promise<void> {
    const cols = Object.entries(extra);
    await m.query(
      `UPDATE tenants SET status = $2, status_reason = $3, status_changed_at = now(), status_changed_by_admin_id = $4, updated_at = now()
              ${cols.map(([c], i) => `, ${c} = $${i + 5}`).join('')}
        WHERE id = $1`,
      [t.id, to, reason, admin?.id ?? null, ...cols.map(([, v]) => v)],
    );
    if (to !== t.status) {
      await m.query(
        `INSERT INTO tenant_status_history (tenant_id, from_status, to_status, reason, changed_by_admin_id) VALUES ($1, $2, $3, $4, $5)`,
        [t.id, t.status, to, reason, admin?.id ?? null],
      );
    }
    await this.db.audit(m, { adminId: admin?.id ?? null, action, tenantId: t.id, details: { from: t.status, to, reason, ...extra } });
  }

  /** Iniciar ou prolongar o período de teste (dias a partir de hoje, ou uma data). */
  async trial(id: number, input: { days?: number; trialEndAt?: string | Date; reason?: string | null }, admin: PlatformPrincipal) {
    await this.db.tx(async (m) => {
      const t = await this.row(id, m, true);
      const end = input.trialEndAt ? asDate(input.trialEndAt, 'o fim do período de teste') : trialEndFrom(input.days ?? this.defaultTrialDays());
      const plan = planTrial(this.lifecycle(t), end);
      const reason = clean(input.reason) ?? (plan.extended ? `Teste prolongado até ${end.toISOString().slice(0, 10)}` : `Período de teste até ${end.toISOString().slice(0, 10)}`);
      await this.setStatus(m, t, 'TRIAL', reason, admin, { trial_start_at: plan.trialStartAt, trial_end_at: plan.trialEndAt }, plan.extended ? 'TENANT_TRIAL_EXTENDED' : 'TENANT_TRIAL_STARTED');
    });
    return this.get(id);
  }

  /** Registar pagamento: converte um teste, activa uma pendente/expirada ou renova (sem cobrança automática). */
  async subscription(id: number, input: SubscriptionInput, admin: PlatformPrincipal) {
    const plan = clean(input.plan);
    if (!plan) throw new ValidationError('Indique o plano da assinatura.');
    const paidUntil = asDate(input.paidUntil, 'até quando está paga a assinatura');
    await this.db.tx(async (m) => {
      const t = await this.row(id, m, true);
      const p = planSubscription(this.lifecycle(t), paidUntil);
      const currency = (clean(input.currencyCode) ?? String((t.settings as { baseCurrency?: string })?.baseCurrency ?? 'AOA')).toUpperCase();
      await m.query(
        `INSERT INTO tenant_subscription_periods (tenant_id, plan, starts_at, ends_at, amount, currency_code, reference, notes, recorded_by_admin_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [id, plan, p.startsAt, p.paidUntil, input.amount ?? null, currency, clean(input.reference), clean(input.notes), admin.id],
      );
      const reason = p.renewal ? `Assinatura renovada até ${paidUntil.toISOString().slice(0, 10)}` : `Assinatura ${plan} paga até ${paidUntil.toISOString().slice(0, 10)}`;
      await this.setStatus(m, t, 'ACTIVE', reason, admin, { plan, paid_until: p.paidUntil, activated_at: t.activatedAt ?? new Date() }, p.renewal ? 'TENANT_SUBSCRIPTION_RENEWED' : 'TENANT_SUBSCRIPTION_STARTED');
    });
    return this.get(id);
  }

  /** Suspensão manual (falta de pagamento, abuso…): bloqueia já, no pedido seguinte, sem tocar nos dados. */
  async suspend(id: number, reasonIn: string, admin: PlatformPrincipal) {
    const reason = requireReason(reasonIn, 'suspender');
    await this.db.tx(async (m) => {
      const t = await this.row(id, m, true);
      assertAllowed('SUSPEND', this.lifecycle(t));
      await this.setStatus(m, t, 'SUSPENDED', reason, admin, {}, 'TENANT_SUSPENDED');
    });
    await this.closeIfBlocked(id);
    return this.get(id);
  }

  /** Desactivar: fim da relação com o cliente. Os dados ficam (a eliminação definitiva é outra decisão). */
  async deactivate(id: number, reasonIn: string, admin: PlatformPrincipal) {
    const reason = requireReason(reasonIn, 'desactivar');
    await this.db.tx(async (m) => {
      const t = await this.row(id, m, true);
      assertAllowed('DEACTIVATE', this.lifecycle(t));
      await this.setStatus(m, t, 'DEACTIVATED', reason, admin, {}, 'TENANT_DEACTIVATED');
    });
    await this.closeIfBlocked(id);
    return this.get(id);
  }

  /** Reactivar: volta ao estado anterior, recalculado pelas datas (teste ou assinatura terminados → expirada). */
  async reactivate(id: number, reasonIn: string | null | undefined, admin: PlatformPrincipal) {
    let result: TenantStatus = 'PENDING';
    await this.db.tx(async (m) => {
      const t = await this.row(id, m, true);
      const [prev] = await m.query(
        `SELECT from_status AS "fromStatus" FROM tenant_status_history WHERE tenant_id = $1 AND to_status = $2 ORDER BY created_at DESC, id DESC LIMIT 1`,
        [id, t.status],
      );
      result = resolveReactivation((prev?.fromStatus as TenantStatus) ?? null, this.lifecycle(t));
      const note = result === 'EXPIRED' ? ' — o teste ou a assinatura terminou entretanto' : '';
      const reason = (clean(reasonIn) ?? `Reactivada (${statusLabel(result)})`) + note;
      await this.setStatus(m, t, result, reason, admin, {}, 'TENANT_REACTIVATED');
    });
    await this.closeIfBlocked(id);
    return this.get(id);
  }
}

const toCamel = (c: string) => c.replace(/_([a-z])/g, (_, x: string) => x.toUpperCase());
