import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Multi-empresa (fase 1–2 de docs/MULTI-TENANT.md): tabela de empresas, tenant_id em todas as tabelas de empresa,
 * chaves estrangeiras compostas (tenant_id, x_id), índices únicos e secundários por empresa, régua master e integração
 * por empresa. Os dados que já existem passam para a empresa 1.
 *
 * O SQL é GERADO a partir do catálogo (scripts/tenancy/gen-tenancy-sql.py) para não falhar nenhuma chave nem índice.
 * Depois desta migração, o tenant_id de uma linha nova vem SEMPRE de app_tenant_id(), isto é, do tenant que a API
 * define em cada transacção — sem contexto, a inserção é recusada.
 */
export class TenancyFoundation1794500000000 implements MigrationInterface {
  name = 'TenancyFoundation1794500000000';

  async up(q: QueryRunner): Promise<void> {
    await q.query(readFileSync(join(__dirname, 'tenancy-foundation.sql'), 'utf8'));
    const name = (process.env.DEFAULT_TENANT_NAME ?? '').trim() || 'Empresa principal';
    const currency = String(process.env.BASE_CURRENCY_CODE ?? 'AOA').trim().toUpperCase();
    await q.query(`UPDATE tenants SET name = $1, settings = settings || jsonb_build_object('baseCurrency', $2::text) WHERE id = 1`, [name, currency]);
  }

  async down(): Promise<void> {
    // Desfazer isto apagaria a separação entre empresas já com dados de mais de uma: não há reversão segura.
    throw new Error('TenancyFoundation não é reversível. Restaure o backup feito antes da migração.');
  }
}
