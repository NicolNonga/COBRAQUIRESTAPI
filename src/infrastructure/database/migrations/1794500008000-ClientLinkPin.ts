import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Validação do acordo pelo cliente: código de confirmação de 6 dígitos, enviado no email separado do link.
 * A página pede o código e os primeiros 4 dígitos do NIF/BI (sem NIF, os últimos 4 do telefone).
 * Na base só fica o hash, preso ao link. Links criados antes desta migração não têm código (pin_hash NULL):
 * continuam a funcionar só com os 4 dígitos até expirarem ou serem reenviados.
 */
export class ClientLinkPin1794500008000 implements MigrationInterface {
  name = 'ClientLinkPin1794500008000';

  async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE negotiation_client_links ADD COLUMN IF NOT EXISTS pin_hash varchar(64)`);
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE negotiation_client_links DROP COLUMN IF EXISTS pin_hash`);
  }
}
