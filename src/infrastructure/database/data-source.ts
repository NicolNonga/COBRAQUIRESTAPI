import 'reflect-metadata';
import { config } from 'dotenv';
import { DataSource } from 'typeorm';
import { buildDataSourceOptions } from './typeorm-config';

// DataSource usado pela CLI do TypeORM (migrações). `dotenv` vem com @nestjs/config.
config();
// Migrações e seeds correm com o DONO das tabelas (DB_MIGRATION_USER); a API usa DB_USER (cobraqui_app, sem BYPASSRLS).
// Sem DB_MIGRATION_USER usa DB_USER, como antes do multi-empresa.
const env = (k: string): string | undefined => {
  if (k === 'DB_USER') return process.env.DB_MIGRATION_USER || process.env.DB_USER;
  if (k === 'DB_PASSWORD') return process.env.DB_MIGRATION_USER ? process.env.DB_MIGRATION_PASSWORD ?? '' : process.env.DB_PASSWORD;
  return process.env[k];
};
export default new DataSource(buildDataSourceOptions({ get: env } as never));
