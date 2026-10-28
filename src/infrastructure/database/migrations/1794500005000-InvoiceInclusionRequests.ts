import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Facturas vencidas de devedores com acordo activo: não entram sozinhas no processo (nem no montante do acordo).
 * Ficam como "pendência de inclusão" até o agente registar a resposta do cliente:
 *   PENDING → ACCEPTED → INCLUDED (renegociação que as inclui)
 *   PENDING → DECLINED | NO_RESPONSE (ficam fora do acordo; o agente pode reabrir)
 *   qualquer estado aberto → RELEASED (o acordo terminou: a factura volta ao fluxo normal e entra no processo)
 *
 * Guarda na base: uma factura não pode ser ligada a um processo com acordo activo, salvo na inclusão
 * (que liga `app.allow_negotiated_link` só na sua transacção). Fecha a corrida entre o job e a criação de um acordo:
 * se o acordo for gravado entre a leitura do job e a ligação, a ligação falha com 40001 e o lote é repetido
 * (aí já vê o acordo e cria a pendência).
 */
export class InvoiceInclusionRequests1794500005000 implements MigrationInterface {
  name = 'InvoiceInclusionRequests1794500005000';

  async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE invoice_inclusion_requests (
        id                         serial PRIMARY KEY,
        tenant_id                  int NOT NULL DEFAULT app_tenant_id() REFERENCES tenants(id),
        invoice_id                 int NOT NULL,
        process_id                 int NOT NULL,
        -- acordo activo quando a pendência nasceu (histórico; a pendência vale para o processo)
        negotiation_id             int NOT NULL,
        debtor_id                  int NOT NULL,
        status                     varchar(20) NOT NULL DEFAULT 'PENDING'
                                   CHECK (status IN ('PENDING','ACCEPTED','DECLINED','NO_RESPONSE','INCLUDED','RELEASED')),
        -- email informativo ao cliente: QUEUED (na fila), NO_EMAIL (devedor sem email), BLOCKED (opôs-se ao contacto)
        notice_status              varchar(20) CHECK (notice_status IN ('QUEUED','NO_EMAIL','BLOCKED')),
        -- desde quando espera decisão (volta a contar se for reaberta); base da escalada ao gestor
        pending_since              timestamptz NOT NULL DEFAULT now(),
        escalated_at               timestamptz,
        decided_at                 timestamptz,
        decided_by_id              int,
        decision_channel           varchar(20) CHECK (decision_channel IN ('PHONE','IN_PERSON','EMAIL','SMS','WHATSAPP','OTHER')),
        decision_notes             text,
        included_in_negotiation_id int,
        released_at                timestamptz,
        created_at                 timestamptz NOT NULL DEFAULT now(),
        updated_at                 timestamptz NOT NULL DEFAULT now(),
        FOREIGN KEY (tenant_id, invoice_id)     REFERENCES invoices(tenant_id, id) ON DELETE RESTRICT,
        FOREIGN KEY (tenant_id, process_id)     REFERENCES processes(tenant_id, id) ON DELETE CASCADE,
        FOREIGN KEY (tenant_id, negotiation_id) REFERENCES negotiations(tenant_id, id) ON DELETE CASCADE,
        FOREIGN KEY (tenant_id, debtor_id)      REFERENCES debtors(tenant_id, id) ON DELETE RESTRICT,
        FOREIGN KEY (tenant_id, decided_by_id)  REFERENCES users(tenant_id, id),
        FOREIGN KEY (tenant_id, included_in_negotiation_id) REFERENCES negotiations(tenant_id, id),
        CONSTRAINT ck_inclusion_decision CHECK (
          (status IN ('PENDING','RELEASED') OR decided_at IS NOT NULL) AND
          (status <> 'INCLUDED' OR included_in_negotiation_id IS NOT NULL)
        )
      );
      CREATE UNIQUE INDEX ux_inclusion_requests_tenant_id ON invoice_inclusion_requests (tenant_id, id);
      -- no máximo uma pendência aberta por factura (o job usa-o no ON CONFLICT)
      CREATE UNIQUE INDEX ux_inclusion_requests_open_invoice ON invoice_inclusion_requests (tenant_id, invoice_id)
        WHERE status IN ('PENDING','ACCEPTED','DECLINED','NO_RESPONSE');
      CREATE INDEX ix_inclusion_requests_process ON invoice_inclusion_requests (tenant_id, process_id, status);
      CREATE INDEX ix_inclusion_requests_to_escalate ON invoice_inclusion_requests (tenant_id, pending_since)
        WHERE status = 'PENDING' AND escalated_at IS NULL;

      ALTER TABLE invoice_inclusion_requests ENABLE ROW LEVEL SECURITY;
      ALTER TABLE invoice_inclusion_requests FORCE ROW LEVEL SECURITY;
      CREATE POLICY tenant_isolation ON invoice_inclusion_requests USING (tenant_id = app_tenant_id()) WITH CHECK (tenant_id = app_tenant_id());

      CREATE FUNCTION process_invoice_negotiation_guard() RETURNS trigger LANGUAGE plpgsql AS $fn$
      BEGIN
        IF current_setting('app.allow_negotiated_link', true) = 'on' THEN
          RETURN NEW;
        END IF;
        IF EXISTS (SELECT 1 FROM negotiation_processes np WHERE np.process_id = NEW.process_id AND np.is_active) THEN
          RAISE EXCEPTION 'O processo % tem um acordo activo: a factura % fica pendente de inclusão', NEW.process_id, NEW.invoice_id
            USING ERRCODE = '40001', HINT = 'Repetir: a próxima tentativa cria a pendência em vez de ligar a factura.';
        END IF;
        RETURN NEW;
      END
      $fn$;
      CREATE TRIGGER trg_process_invoices_negotiation_guard
        BEFORE INSERT ON process_invoices
        FOR EACH ROW EXECUTE FUNCTION process_invoice_negotiation_guard();
    `);
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(`
      DROP TRIGGER IF EXISTS trg_process_invoices_negotiation_guard ON process_invoices;
      DROP FUNCTION IF EXISTS process_invoice_negotiation_guard();
      DROP TABLE IF EXISTS invoice_inclusion_requests;
    `);
  }
}
