import { createHash, randomBytes } from 'node:crypto';
import { HttpException, HttpStatus, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { PayloadCipher } from '@/infrastructure/messaging/payload-cipher';
import { LoginAttemptRepository } from '@/modules/auth/domain/login-attempt.repository';
import { EmailSendPayload, MessageTypes, Outbox } from '@/shared/application/outbox.port';
import { PasswordHasher } from '@/shared/application/password-hasher.port';
import { RequestContext } from '@/shared/application/request-context';
import { UnauthorizedError, ValidationError } from '@/shared/domain/errors';
import { PlatformPrincipal, PlatformRole, PlatformTokenPayload } from '../domain/platform-admin';
import { newRecoveryCodes, newTotpSecret, normalizeRecoveryCode, otpauthUrl, verifyTotp } from '../domain/totp';
import { PlatformDb } from '../infrastructure/platform-db';
import { platformJwtAudience, platformJwtExpiresIn, platformJwtSecret } from '../infrastructure/platform-session';

// mesma resposta e mesmo tempo quando o email não existe (não revela que contas existem)
const DUMMY_HASH = '$2b$12$C6UzMDM.H6dfI/f/IKcEeO5RZ3Qj5h8ZHlZr0yW0v8tYH6rU2J6a2';
const sha256 = (v: string) => createHash('sha256').update(v).digest('hex');
/** as falhas da plataforma contam-se à parte das empresas (o mesmo email pode existir nos dois lados) */
const lockKey = (email: string) => sha256(`platform:${email.trim().toLowerCase()}`);
const mfaLockKey = (adminId: number) => sha256(`platform-mfa:${adminId}`);
/** passo intermédio do login com 2FA: token curto, com outro destinatário (não abre sessão) */
const MFA_TTL = '5m';
const RESET_TTL_MINUTES = 30;

export const validatePlatformPassword = (p: string): string => {
  if (typeof p !== 'string' || p.length < 12) throw new ValidationError('A palavra-passe deve ter pelo menos 12 caracteres.');
  if (!/[a-z]/i.test(p) || !/\d/.test(p)) throw new ValidationError('A palavra-passe deve ter letras e números.');
  return p;
};

interface AdminRow {
  id: number;
  email: string;
  fullName: string;
  role: PlatformRole;
  isActive: boolean;
  tokenVersion: number;
  passwordHash: string;
  totpSecret: string | null;
  totpPending: string | null;
  totpLastStep: string | null;
  recoveryHashes: string[];
}
const ADMIN_COLUMNS = `id, email, full_name AS "fullName", role, is_active AS "isActive", token_version AS "tokenVersion",
  password_hash AS "passwordHash", totp_secret AS "totpSecret", totp_pending_secret AS "totpPending",
  totp_last_step AS "totpLastStep", recovery_code_hashes AS "recoveryHashes"`;

export type LoginResult =
  | { mfaRequired: false; token: string; expiresIn: string; admin: PlatformPrincipal }
  | { mfaRequired: true; mfaToken: string };

@Injectable()
export class PlatformAuthService {
  private readonly logger = new Logger('Plataforma');

  constructor(
    private readonly db: PlatformDb,
    private readonly hasher: PasswordHasher,
    private readonly attempts: LoginAttemptRepository,
    private readonly jwt: JwtService,
    private readonly cfg: ConfigService,
    private readonly cipher: PayloadCipher,
    private readonly outbox: Outbox,
  ) {}

  /** 2FA obrigatória para as contas da plataforma (PLATFORM_REQUIRE_2FA). */
  get twoFactorRequired(): boolean {
    return String(this.cfg.get('PLATFORM_REQUIRE_2FA') ?? 'false') === 'true';
  }

  private async admin(where: 'id' | 'email', value: number | string): Promise<AdminRow | undefined> {
    const [a] = await this.db.query<AdminRow[]>(
      `SELECT ${ADMIN_COLUMNS} FROM platform_admins WHERE ${where === 'id' ? 'id = $1' : 'lower(email) = lower($1)'}`,
      [value],
    );
    return a;
  }

  private principal(a: AdminRow): PlatformPrincipal {
    return { id: a.id, email: a.email, fullName: a.fullName, role: a.role, twoFactor: !!a.totpSecret };
  }

  private async session(a: AdminRow, mfa: boolean) {
    await this.db.tx(async (m) => {
      await m.query('UPDATE platform_admins SET last_login_at = now() WHERE id = $1', [a.id]);
      await this.db.audit(m, { adminId: a.id, action: 'PLATFORM_LOGIN', details: { twoFactor: mfa } });
    });
    const payload: PlatformTokenPayload = { sub: a.id, tv: a.tokenVersion, scope: 'platform' };
    const token = await this.jwt.signAsync(payload, {
      secret: platformJwtSecret(this.cfg),
      audience: platformJwtAudience(this.cfg),
      expiresIn: platformJwtExpiresIn(this.cfg),
    });
    return { mfaRequired: false as const, token, expiresIn: platformJwtExpiresIn(this.cfg), admin: this.principal(a) };
  }

  /** 1.º passo: email e palavra-passe. Com 2FA activa não abre sessão: devolve um token curto para o 2.º passo. */
  async login(email: string, password: string): Promise<LoginResult> {
    const key = lockKey(email);
    const locked = await this.attempts.lock(key);
    if (locked.minutesLeft > 0) throw this.tooMany(locked.minutesLeft);
    const a = await this.admin('email', email.trim());
    const valid = await this.hasher.verify(a?.passwordHash ?? DUMMY_HASH, password);
    if (!a || !valid || !a.isActive) {
      this.logger.warn({ ip: RequestContext.get()?.ip }, 'Login da plataforma falhado');
      throw await this.failure(key, 'Email ou palavra-passe inválidos');
    }
    await this.attempts.clear(key);
    if (!a.totpSecret) return this.session(a, false);
    const mfaToken = await this.jwt.signAsync(
      { sub: a.id, tv: a.tokenVersion, scope: 'platform-mfa' },
      { secret: platformJwtSecret(this.cfg), audience: `${platformJwtAudience(this.cfg)}-mfa`, expiresIn: MFA_TTL },
    );
    return { mfaRequired: true, mfaToken };
  }

  /** 2.º passo: código da aplicação de autenticação, ou um código de recuperação (uso único). */
  async verifySecondFactor(mfaToken: string, code: string): Promise<LoginResult> {
    let p: { sub: number; tv: number; scope: string };
    try {
      p = await this.jwt.verifyAsync(mfaToken, { secret: platformJwtSecret(this.cfg), audience: `${platformJwtAudience(this.cfg)}-mfa` });
    } catch {
      throw new UnauthorizedError('O passo de verificação expirou. Entre de novo.');
    }
    if (p.scope !== 'platform-mfa') throw new UnauthorizedError('Sessão inválida ou expirada');
    const key = mfaLockKey(p.sub);
    const locked = await this.attempts.lock(key);
    if (locked.minutesLeft > 0) throw this.tooMany(locked.minutesLeft);
    const a = await this.admin('id', p.sub);
    if (!a || !a.isActive || a.tokenVersion !== p.tv || !a.totpSecret) throw new UnauthorizedError('Sessão inválida ou expirada');
    const ok = await this.consumeCode(a, code);
    if (!ok) throw await this.failure(key, 'Código inválido');
    await this.attempts.clear(key);
    return this.session(a, true);
  }

  /** Aceita um código TOTP (sem repetir o último) ou gasta um código de recuperação. */
  private async consumeCode(a: AdminRow, code: string): Promise<boolean> {
    const secret = this.cipher.decrypt<string>({ data: a.totpSecret! });
    const step = verifyTotp(secret, code, a.totpLastStep === null ? null : Number(a.totpLastStep));
    if (step !== null) {
      // condição no UPDATE: dois pedidos com o mesmo código ao mesmo tempo → só um passa
      const r = PlatformDb.rows(await this.db.query(
        'UPDATE platform_admins SET totp_last_step = $2 WHERE id = $1 AND (totp_last_step IS NULL OR totp_last_step < $2) RETURNING id',
        [a.id, step],
      ));
      return r.length === 1;
    }
    const hash = sha256(normalizeRecoveryCode(code));
    if (!a.recoveryHashes.includes(hash)) return false;
    const r = PlatformDb.rows(await this.db.query(
      'UPDATE platform_admins SET recovery_code_hashes = array_remove(recovery_code_hashes, $2) WHERE id = $1 AND $2 = ANY(recovery_code_hashes) RETURNING id',
      [a.id, hash],
    ));
    if (r.length === 1) await this.db.tx((m) => this.db.audit(m, { adminId: a.id, action: 'PLATFORM_RECOVERY_CODE_USED', details: { left: a.recoveryHashes.length - 1 } }));
    return r.length === 1;
  }

  /** Activar 2FA, passo 1: nova chave (pendente até ser confirmada com um código). */
  async startTwoFactor(adminId: number) {
    const a = await this.admin('id', adminId);
    if (!a) throw new UnauthorizedError('Sessão inválida ou expirada');
    if (a.totpSecret) throw new ValidationError('A verificação em dois passos já está activa. Desactive-a primeiro para mudar de aplicação.');
    const secret = newTotpSecret();
    await this.db.query('UPDATE platform_admins SET totp_pending_secret = $2, updated_at = now() WHERE id = $1', [adminId, this.cipher.encrypt(secret).data]);
    return { secret: secret.replace(/(.{4})/g, '$1 ').trim(), otpauthUrl: otpauthUrl(secret, a.email) };
  }

  /** Activar 2FA, passo 2: o código prova que a aplicação ficou configurada. Devolve os códigos de recuperação (uma vez). */
  async enableTwoFactor(adminId: number, code: string) {
    const a = await this.admin('id', adminId);
    if (!a?.totpPending) throw new ValidationError('Comece por gerar a chave.');
    const secret = this.cipher.decrypt<string>({ data: a.totpPending });
    const step = verifyTotp(secret, code, null);
    if (step === null) throw new ValidationError('Código inválido. Confirme a hora do telemóvel e tente o código seguinte.');
    const codes = newRecoveryCodes();
    await this.db.tx(async (m) => {
      await m.query(
        `UPDATE platform_admins SET totp_secret = totp_pending_secret, totp_pending_secret = NULL, totp_enabled_at = now(), totp_last_step = $2,
                recovery_code_hashes = $3, updated_at = now() WHERE id = $1`,
        [adminId, step, codes.map((c) => sha256(normalizeRecoveryCode(c)))],
      );
      await this.db.audit(m, { adminId, action: 'PLATFORM_2FA_ENABLED' });
    });
    return { recoveryCodes: codes };
  }

  /** Desactivar a própria 2FA: pede a palavra-passe e um código válido. */
  async disableTwoFactor(adminId: number, password: string, code: string): Promise<void> {
    if (this.twoFactorRequired) throw new ValidationError('A verificação em dois passos é obrigatória nesta instalação.');
    const a = await this.admin('id', adminId);
    if (!a?.totpSecret) return;
    if (!(await this.hasher.verify(a.passwordHash, password))) throw new ValidationError('A palavra-passe não está correcta.');
    if (!(await this.consumeCode(a, code))) throw new ValidationError('Código inválido.');
    await this.db.tx(async (m) => {
      await m.query(
        `UPDATE platform_admins SET totp_secret = NULL, totp_pending_secret = NULL, totp_enabled_at = NULL, totp_last_step = NULL,
                recovery_code_hashes = '{}', updated_at = now() WHERE id = $1`,
        [adminId],
      );
      await this.db.audit(m, { adminId, action: 'PLATFORM_2FA_DISABLED' });
    });
  }

  /** Termina todas as sessões desta conta (a versão do token muda). */
  async logout(adminId: number): Promise<void> {
    await this.db.tx(async (m) => {
      await m.query('UPDATE platform_admins SET token_version = token_version + 1, updated_at = now() WHERE id = $1', [adminId]);
      await this.db.audit(m, { adminId, action: 'PLATFORM_LOGOUT' });
    });
  }

  async changePassword(adminId: number, current: string, next: string): Promise<void> {
    validatePlatformPassword(next);
    const [a]: Array<{ passwordHash: string }> = await this.db.query('SELECT password_hash AS "passwordHash" FROM platform_admins WHERE id = $1', [adminId]);
    if (!a || !(await this.hasher.verify(a.passwordHash, current))) throw new ValidationError('A palavra-passe actual não está correcta.');
    const hash = await this.hasher.hash(next);
    await this.db.tx(async (m) => {
      // as outras sessões abertas terminam; esta recebe um token novo no próximo login
      await m.query('UPDATE platform_admins SET password_hash = $2, token_version = token_version + 1, updated_at = now() WHERE id = $1', [adminId, hash]);
      await this.db.audit(m, { adminId, action: 'PLATFORM_PASSWORD_CHANGED' });
    });
  }

  /**
   * Esqueci a palavra-passe: resposta sempre igual (não revela se a conta existe). O link vale 30 minutos e uma vez;
   * repor a palavra-passe não desliga a 2FA. Fora de produção o link volta também na resposta (testes sem email).
   */
  async forgotPassword(email: string): Promise<{ devLink?: string }> {
    const a = await this.admin('email', (email ?? '').trim());
    if (!a || !a.isActive) return {};
    const token = randomBytes(32).toString('hex');
    const link = `${this.resetBase()}${token}`;
    await this.db.tx(async (m) => {
      await m.query('UPDATE platform_password_resets SET used_at = now() WHERE admin_id = $1 AND used_at IS NULL', [a.id]);
      await m.query(`INSERT INTO platform_password_resets (admin_id, token_hash, expires_at) VALUES ($1, $2, now() + make_interval(mins => $3))`, [
        a.id,
        sha256(token),
        RESET_TTL_MINUTES,
      ]);
      await this.db.audit(m, { adminId: a.id, action: 'PLATFORM_PASSWORD_RESET_REQUESTED' });
    });
    await this.outbox.enqueue<EmailSendPayload>({
      type: MessageTypes.EMAIL_SEND,
      sensitive: true,
      maxAttempts: 10,
      payload: {
        to: a.email,
        subject: 'Cobraqui Plataforma — repor palavra-passe',
        text:
          `Olá ${a.fullName},\n\nPara definir uma palavra-passe nova na área da plataforma, abra este link (válido ${RESET_TTL_MINUTES} minutos, uma só vez):\n${link}\n\n` +
          'Se não pediu esta alteração, ignore este email e avise a equipa: a sua palavra-passe actual continua válida.',
      },
    });
    return this.cfg.get('NODE_ENV') === 'production' ? {} : { devLink: link };
  }

  async resetPassword(token: string, next: string): Promise<void> {
    validatePlatformPassword(next);
    const hash = await this.hasher.hash(next);
    const done = await this.db.tx(async (m) => {
      const [r] = PlatformDb.rows<{ adminId: number }>(await m.query(
        `UPDATE platform_password_resets SET used_at = now()
          WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now() RETURNING admin_id AS "adminId"`,
        [sha256(String(token ?? ''))],
      ));
      if (!r) return null;
      await m.query('UPDATE platform_admins SET password_hash = $2, token_version = token_version + 1, updated_at = now() WHERE id = $1 AND is_active', [r.adminId, hash]);
      await this.db.audit(m, { adminId: r.adminId, action: 'PLATFORM_PASSWORD_RESET' });
      return r.adminId;
    });
    if (!done) throw new ValidationError('O link é inválido ou expirou. Peça um novo.');
  }

  /** Base do link de reposição: PLATFORM_RESET_LINK, ou o mesmo site do LINK_FORGET_PASSWORD em /plataforma/redefinir/. */
  private resetBase(): string {
    const own = String(this.cfg.get('PLATFORM_RESET_LINK') ?? '').trim();
    if (own) return own;
    try {
      return `${new URL(String(this.cfg.get('LINK_FORGET_PASSWORD'))).origin}/plataforma/redefinir/`;
    } catch {
      return 'http://localhost:3000/plataforma/redefinir/';
    }
  }

  private async failure(key: string, message: string): Promise<HttpException | UnauthorizedError> {
    const after = await this.attempts.recordFailure(key, this.cfg.get<number>('LOGIN_MAX_FAILURES', 5), this.cfg.get<number>('LOGIN_LOCK_MINUTES', 15));
    return after.minutesLeft > 0 ? this.tooMany(after.minutesLeft) : new UnauthorizedError(message);
  }

  private tooMany(minutes: number): HttpException {
    return new HttpException(
      { code: 'TOO_MANY_ATTEMPTS', message: `Demasiadas tentativas falhadas. Tente novamente dentro de ${minutes} minuto(s).` },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
}
