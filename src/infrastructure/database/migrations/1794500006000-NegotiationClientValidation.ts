import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Validação dos acordos pelo cliente (docs do projecto: validacao-acordos-pelo-cliente.md).
 *
 * Negociação e renegociação passam por PENDING_CLIENT ("Aguarda validação do cliente") antes de entrar em vigor:
 *   PENDING_APPROVAL → PENDING_CLIENT → ACTIVE | REJECTED_BY_CLIENT | EXPIRED (| CANCELLED)
 * O cliente confirma num link enviado por email (código de uso único, guardado só como hash, com validade e preso à
 * versão do acordo) ou pagando (pagamento confirmado = aceitação). Na renegociação o acordo anterior continua em vigor
 * até à confirmação: a troca é feita nesse momento.
 *
 * Acordos que já estão em vigor não mudam.
 */
export class NegotiationClientValidation1794500006000 implements MigrationInterface {
  name = 'NegotiationClientValidation1794500006000';

  async up(q: QueryRunner): Promise<void> {
    await q.query(`
      ALTER TABLE negotiations DROP CONSTRAINT ck_negotiations_status;
      ALTER TABLE negotiations ADD CONSTRAINT ck_negotiations_status CHECK (status IN (
        'PENDING_APPROVAL','PENDING_CLIENT','ACTIVE','REJECTED','REJECTED_BY_CLIENT','EXPIRED','CANCELLED','COMPLETED','BROKEN','RENEGOTIATED'));

      ALTER TABLE negotiations
        ADD COLUMN client_validation_expires_at timestamptz,
        ADD COLUMN client_confirmed_at          timestamptz,
        ADD COLUMN client_confirmation_via      varchar(10) CHECK (client_confirmation_via IN ('LINK','PAYMENT','MANUAL')),
        ADD COLUMN client_rejected_at           timestamptz,
        ADD COLUMN client_rejection_reason      varchar(20) CHECK (client_rejection_reason IN ('DECLINED','NOT_RECOGNIZED')),
        ADD COLUMN client_rejection_notes       text,
        ADD COLUMN expired_at                   timestamptz,
        ADD CONSTRAINT ck_negotiations_client_states CHECK (
          (status <> 'REJECTED_BY_CLIENT' OR (client_rejected_at IS NOT NULL AND client_rejection_reason IS NOT NULL)) AND
          (status <> 'EXPIRED' OR expired_at IS NOT NULL) AND
          (status <> 'PENDING_CLIENT' OR client_validation_expires_at IS NOT NULL));

      -- uma proposta recusada, expirada ou cancelada não impede nova renegociação do mesmo acordo
      DROP INDEX IF EXISTS ux_negotiations_previous;
      CREATE UNIQUE INDEX ux_negotiations_previous ON negotiations (tenant_id, previous_negotiation_id)
        WHERE previous_negotiation_id IS NOT NULL AND status NOT IN ('REJECTED','REJECTED_BY_CLIENT','EXPIRED','CANCELLED');
      CREATE INDEX ix_negotiations_pending_client ON negotiations (tenant_id, client_validation_expires_at) WHERE status = 'PENDING_CLIENT';

      CREATE TABLE negotiation_client_links (
        id                  serial PRIMARY KEY,
        tenant_id           int NOT NULL DEFAULT app_tenant_id() REFERENCES tenants(id),
        negotiation_id      int NOT NULL,
        -- o link só vale para esta versão do acordo: qualquer alteração invalida-o
        negotiation_version int NOT NULL,
        -- sha256 do código (o código em claro só existe no email)
        code_hash           varchar(64) NOT NULL,
        -- hash das condições mostradas ao cliente (prova do que foi aceite)
        terms_hash          varchar(64) NOT NULL,
        sent_to             varchar(254),
        delivery            varchar(12) NOT NULL CHECK (delivery IN ('QUEUED','NO_EMAIL','BLOCKED')),
        outbox_dedup_key    varchar(120),
        status              varchar(12) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','USED','SUPERSEDED','EXPIRED','LOCKED')),
        failed_attempts     int NOT NULL DEFAULT 0,
        expires_at          timestamptz NOT NULL,
        created_by_id       int,
        created_at          timestamptz NOT NULL DEFAULT now(),
        used_at             timestamptz,
        decision            varchar(20) CHECK (decision IN ('CONFIRMED','DECLINED','NOT_RECOGNIZED')),
        decision_ip         varchar(64),
        decision_user_agent text,
        second_factor       varchar(12) CHECK (second_factor IN ('NIF','PHONE')),
        FOREIGN KEY (tenant_id, negotiation_id) REFERENCES negotiations(tenant_id, id) ON DELETE CASCADE,
        FOREIGN KEY (tenant_id, created_by_id)  REFERENCES users(tenant_id, id),
        CONSTRAINT ck_client_links_used CHECK (status <> 'USED' OR (used_at IS NOT NULL AND decision IS NOT NULL))
      );
      CREATE UNIQUE INDEX ux_client_links_tenant_id ON negotiation_client_links (tenant_id, id);
      -- o código identifica o link sem login: único em toda a base (de qualquer empresa)
      CREATE UNIQUE INDEX ux_client_links_code ON negotiation_client_links (code_hash);
      -- no máximo um link válido por acordo (reenviar invalida o anterior)
      CREATE UNIQUE INDEX ux_client_links_active ON negotiation_client_links (tenant_id, negotiation_id) WHERE status = 'ACTIVE';
      CREATE INDEX ix_client_links_negotiation ON negotiation_client_links (tenant_id, negotiation_id, created_at DESC);

      ALTER TABLE negotiation_client_links ENABLE ROW LEVEL SECURITY;
      ALTER TABLE negotiation_client_links FORCE ROW LEVEL SECURITY;
      CREATE POLICY tenant_isolation ON negotiation_client_links USING (tenant_id = app_tenant_id()) WITH CHECK (tenant_id = app_tenant_id());

      -- página pública (sem login): descobrir a empresa a partir do hash do código, e só isso;
      -- a leitura do acordo é depois feita com a empresa no contexto (RLS normal); empresas paradas não respondem
      CREATE FUNCTION client_link_tenant(p_code_hash text) RETURNS int
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
      AS $$ SELECT l.tenant_id FROM negotiation_client_links l JOIN tenants t ON t.id = l.tenant_id
             WHERE l.code_hash = p_code_hash AND t.status IN ('TRIAL','ACTIVE') $$;
      REVOKE ALL ON FUNCTION client_link_tenant(text) FROM PUBLIC;
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cobraqui_app') THEN
          GRANT EXECUTE ON FUNCTION client_link_tenant(text) TO cobraqui_app;
        END IF;
      END $$;
    `);
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(`
      DROP FUNCTION IF EXISTS client_link_tenant(text);
      DROP TABLE IF EXISTS negotiation_client_links;
      DROP INDEX IF EXISTS ix_negotiations_pending_client;
      DROP INDEX IF EXISTS ux_negotiations_previous;
      CREATE UNIQUE INDEX ux_negotiations_previous ON negotiations (tenant_id, previous_negotiation_id) WHERE previous_negotiation_id IS NOT NULL;
      ALTER TABLE negotiations DROP CONSTRAINT IF EXISTS ck_negotiations_client_states;
      ALTER TABLE negotiations
        DROP COLUMN client_validation_expires_at, DROP COLUMN client_confirmed_at, DROP COLUMN client_confirmation_via,
        DROP COLUMN client_rejected_at, DROP COLUMN client_rejection_reason, DROP COLUMN client_rejection_notes, DROP COLUMN expired_at;
      ALTER TABLE negotiations DROP CONSTRAINT ck_negotiations_status;
      ALTER TABLE negotiations ADD CONSTRAINT ck_negotiations_status CHECK (status IN (
        'PENDING_APPROVAL','ACTIVE','REJECTED','CANCELLED','COMPLETED','BROKEN','RENEGOTIATED'));
    `);
  }
}
