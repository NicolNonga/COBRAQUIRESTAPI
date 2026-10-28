import { Injectable } from '@nestjs/common';
import { isUniqueViolation } from '@/infrastructure/database/pg-errors';
import { PasswordHasher } from '@/shared/application/password-hasher.port';
import { BusinessRuleError, ConflictError, NotFoundError, ValidationError } from '@/shared/domain/errors';
import { PLATFORM_ROLES, PlatformPrincipal, PlatformRole } from '../domain/platform-admin';
import { PlatformDb } from '../infrastructure/platform-db';
import { validatePlatformPassword } from './platform-auth.service';

const COLUMNS = `id, email, full_name AS "fullName", role, is_active AS "isActive", last_login_at AS "lastLoginAt", created_at AS "createdAt",
  totp_secret IS NOT NULL AS "twoFactor"`;

/** Contas da equipa Cobraqui (só OWNER). Nunca fica sem nenhum OWNER activo. */
@Injectable()
export class PlatformTeamService {
  constructor(private readonly db: PlatformDb, private readonly hasher: PasswordHasher) {}

  list() {
    return this.db.query(`SELECT ${COLUMNS} FROM platform_admins ORDER BY is_active DESC, full_name`);
  }

  async create(input: { fullName: string; email: string; role: PlatformRole; password: string }, me: PlatformPrincipal) {
    const email = input.email?.trim().toLowerCase();
    const fullName = input.fullName?.trim();
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new ValidationError('Indique um email válido.');
    if (!fullName) throw new ValidationError('Indique o nome.');
    if (!PLATFORM_ROLES.includes(input.role)) throw new ValidationError('Papel inválido.');
    const hash = await this.hasher.hash(validatePlatformPassword(input.password));
    try {
      return await this.db.tx(async (m) => {
        const [a] = await m.query(
          `INSERT INTO platform_admins (email, full_name, password_hash, role) VALUES ($1, $2, $3, $4) RETURNING ${COLUMNS}`,
          [email, fullName, hash, input.role],
        );
        await this.db.audit(m, { adminId: me.id, action: 'PLATFORM_ADMIN_CREATED', details: { id: a.id, email, role: input.role } });
        return a;
      });
    } catch (e) {
      if (isUniqueViolation(e, 'ux_platform_admins_email')) throw new ConflictError('Já existe uma conta da plataforma com este email.');
      throw e;
    }
  }

  async update(id: number, input: { role?: PlatformRole; isActive?: boolean; password?: string; resetTwoFactor?: boolean }, me: PlatformPrincipal) {
    if (input.role !== undefined && !PLATFORM_ROLES.includes(input.role)) throw new ValidationError('Papel inválido.');
    const hash = input.password ? await this.hasher.hash(validatePlatformPassword(input.password)) : null;
    return this.db.tx(async (m) => {
      const [before] = await m.query(`SELECT ${COLUMNS} FROM platform_admins WHERE id = $1 FOR UPDATE`, [id]);
      if (!before) throw new NotFoundError('Conta não encontrada');
      if (id === me.id && (input.isActive === false || (input.role && input.role !== 'OWNER'))) {
        throw new BusinessRuleError('Não pode desactivar nem retirar o papel de OWNER à sua própria conta.');
      }
      const losesOwner = before.role === 'OWNER' && before.isActive && (input.isActive === false || (input.role && input.role !== 'OWNER'));
      if (losesOwner) {
        const [{ n }] = await m.query(`SELECT count(*)::int AS n FROM platform_admins WHERE role = 'OWNER' AND is_active AND id <> $1`, [id]);
        if (n === 0) throw new BusinessRuleError('Tem de existir pelo menos um OWNER activo.');
      }
      // mudar papel, estado ou palavra-passe termina as sessões abertas dessa conta
      const [a] = PlatformDb.rows<Record<string, unknown>>(await m.query(
        `UPDATE platform_admins SET role = COALESCE($2, role), is_active = COALESCE($3, is_active), password_hash = COALESCE($4, password_hash),
                totp_secret = CASE WHEN $5 THEN NULL ELSE totp_secret END,
                totp_pending_secret = CASE WHEN $5 THEN NULL ELSE totp_pending_secret END,
                totp_enabled_at = CASE WHEN $5 THEN NULL ELSE totp_enabled_at END,
                totp_last_step = CASE WHEN $5 THEN NULL ELSE totp_last_step END,
                recovery_code_hashes = CASE WHEN $5 THEN '{}'::text[] ELSE recovery_code_hashes END,
                token_version = token_version + 1, updated_at = now()
          WHERE id = $1 RETURNING ${COLUMNS}`,
        [id, input.role ?? null, input.isActive ?? null, hash, input.resetTwoFactor === true],
      ));
      await this.db.audit(m, {
        adminId: me.id,
        action: 'PLATFORM_ADMIN_UPDATED',
        details: { id, role: input.role, isActive: input.isActive, passwordReset: !!hash, twoFactorReset: input.resetTwoFactor === true },
      });
      return a;
    });
  }
}
