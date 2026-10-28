import { randomUUID } from 'node:crypto';
import { mkdir, unlink, writeFile, access } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { FileStorage, UploadedBinary } from '@/shared/application/file-storage.port';
import { RequestContext } from '@/shared/application/request-context';
import { NotFoundError, ValidationError } from '@/shared/domain/errors';

/** Ficheiros anteriores ao multi-empresa (sem prefixo) pertencem à instalação original, a empresa 1. */
export const LEGACY_TENANT = 1;
const TENANT_PREFIX = /^t(\d+)\//;

/** Empresa a que pertence um caminho guardado (`t7/…` → 7; sem prefixo → empresa 1). */
export const fileTenant = (path: string): number => {
  const m = TENANT_PREFIX.exec(path.replace(/\\/g, '/'));
  return m ? Number(m[1]) : LEGACY_TENANT;
};

@Injectable()
export class LocalFileStorage extends FileStorage {
  private readonly logger = new Logger(LocalFileStorage.name);
  private readonly root: string;

  constructor(cfg: ConfigService) {
    super();
    this.root = resolve(cfg.get<string>('UPLOAD_DIR', 'uploads'));
  }

  private tenantFolder(): string {
    const t = RequestContext.get()?.tenantId;
    // gravar sem empresa no contexto seria pôr o ficheiro "de ninguém": melhor falhar
    if (!t) throw new Error('Ficheiros só se gravam no contexto de uma empresa');
    return `t${t}`;
  }

  async save(file: UploadedBinary, folder = ''): Promise<string> {
    const ext = extname(file.originalName).toLowerCase().replace(/[^.a-z0-9]/g, '');
    const relative = join(this.tenantFolder(), folder, `${randomUUID()}${ext}`);
    const abs = this.absolutePath(relative);
    await mkdir(join(this.root, this.tenantFolder(), folder), { recursive: true });
    await writeFile(abs, file.buffer, { flag: 'wx' });
    return relative.split(sep).join('/');
  }

  async remove(path: string): Promise<void> {
    try {
      await unlink(this.absolutePath(path));
    } catch (e) {
      this.logger.warn({ path, err: e }, 'Não foi possível remover ficheiro');
    }
  }

  async exists(path: string): Promise<boolean> {
    try {
      await access(this.absolutePath(path));
      return true;
    } catch {
      return false;
    }
  }

  async ownPath(relative: string): Promise<string> {
    const own = `${this.tenantFolder()}/${relative.replace(/^\/+/, '')}`;
    // relatórios antigos (antes das pastas por empresa) ainda sem migrar: só a empresa 1 os pode abrir
    if (RequestContext.get()?.tenantId === LEGACY_TENANT && !(await this.exists(own)) && (await this.exists(relative))) return relative;
    return own;
  }

  /**
   * Impede path traversal (../../etc/passwd) e leituras entre empresas: com uma empresa no contexto, só os caminhos
   * dela (`t<empresa>/…`) são aceites; os antigos sem prefixo contam como da empresa 1. Sem contexto (scripts) não filtra.
   */
  absolutePath(path: string): string {
    const abs = resolve(this.root, normalize(path));
    if (!abs.startsWith(this.root + sep)) throw new ValidationError('Caminho de ficheiro inválido');
    const t = RequestContext.get()?.tenantId;
    if (t !== undefined && fileTenant(abs.slice(this.root.length + 1)) !== t) {
      this.logger.warn({ path, tenantId: t }, 'Pedido de ficheiro de outra empresa recusado');
      throw new NotFoundError('Ficheiro não encontrado');
    }
    return abs;
  }
}
