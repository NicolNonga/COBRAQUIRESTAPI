import { MigrationInterface, QueryRunner } from 'typeorm';
import { PLATFORM_GRANTS_SQL } from '../platform-grants.sql';

/**
 * Contas da plataforma: verificação em dois passos (TOTP) e recuperação da palavra-passe por email.
 * A chave TOTP fica cifrada (AES-256-GCM); dos códigos de recuperação e dos links só se guarda o hash.
 */
export class PlatformSecurity1794500004000 implements MigrationInterface {
  name = 'PlatformSecurity1794500004000';

  async up(q: QueryRunner): Promise<void> {
    await q.query(`
      ALTER TABLE platform_admins
        ADD COLUMN totp_secret          text,
        ADD COLUMN totp_pending_secret  text,
        ADD COLUMN totp_enabled_at      timestamptz,
        ADD COLUMN totp_last_step       bigint,
        ADD COLUMN recovery_code_hashes text[] NOT NULL DEFAULT '{}';

      CREATE TABLE platform_password_resets (
        id          bigserial PRIMARY KEY,
        admin_id    int NOT NULL REFERENCES platform_admins(id),
        token_hash  varchar(64) NOT NULL UNIQUE,
        expires_at  timestamptz NOT NULL,
        used_at     timestamptz,
        created_at  timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX ix_platform_password_resets_admin ON platform_password_resets (admin_id, created_at DESC);

      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cobraqui_app') THEN
          REVOKE ALL ON platform_password_resets FROM cobraqui_app;
        END IF;
      END $$;
    `);
    await q.query(PLATFORM_GRANTS_SQL);
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(`
      DROP TABLE IF EXISTS platform_password_resets;
      ALTER TABLE platform_admins DROP COLUMN IF EXISTS totp_secret, DROP COLUMN IF EXISTS totp_pending_secret,
        DROP COLUMN IF EXISTS totp_enabled_at, DROP COLUMN IF EXISTS totp_last_step, DROP COLUMN IF EXISTS recovery_code_hashes;
    `);
  }
}
