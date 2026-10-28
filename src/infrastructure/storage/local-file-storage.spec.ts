import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RequestContext } from '@/shared/application/request-context';
import { NotFoundError, ValidationError } from '@/shared/domain/errors';
import { fileTenant, LocalFileStorage } from './local-file-storage';

const asTenant = <T>(tenantId: number | undefined, fn: () => T): T => RequestContext.run({ requestId: 't', tenantId }, fn);
const file = (name = 'comprovativo.pdf') => ({ originalName: name, mimeType: 'application/pdf', size: 3, buffer: Buffer.from('abc') });

describe('Ficheiros por empresa', () => {
  let root: string;
  let storage: LocalFileStorage;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'cobraqui-files-'));
    storage = new LocalFileStorage({ get: () => root } as never);
  });
  afterEach(() => rm(root, { recursive: true, force: true }));

  it('grava na pasta da empresa do pedido', async () => {
    const p = await asTenant(7, () => storage.save(file(), 'payments'));
    expect(p).toMatch(/^t7\/payments\/[0-9a-f-]{36}\.pdf$/);
    expect(await readFile(join(root, p), 'utf8')).toBe('abc');
  });

  it('sem empresa no contexto não grava', async () => {
    await expect(asTenant(undefined, () => storage.save(file(), 'payments'))).rejects.toThrow(/contexto de uma empresa/);
  });

  it('a empresa lê os seus ficheiros e não os de outra', async () => {
    const p = await asTenant(7, () => storage.save(file(), 'invoices'));
    expect(asTenant(7, () => storage.absolutePath(p))).toBe(join(root, p));
    expect(() => asTenant(8, () => storage.absolutePath(p))).toThrow(NotFoundError);
    expect(await asTenant(8, () => storage.exists(p))).toBe(false);
  });

  it('caminhos antigos (sem prefixo) só a empresa 1 os abre', async () => {
    expect(fileTenant('logos/x.png')).toBe(1);
    expect(() => asTenant(1, () => storage.absolutePath('logos/x.png'))).not.toThrow();
    expect(() => asTenant(2, () => storage.absolutePath('logos/x.png'))).toThrow(NotFoundError);
  });

  it('não sai da pasta nem salta para outra empresa com ../', () => {
    expect(() => asTenant(7, () => storage.absolutePath('../../etc/passwd'))).toThrow(ValidationError);
    expect(() => asTenant(7, () => storage.absolutePath('t7/../t8/payments/a.pdf'))).toThrow(NotFoundError);
  });

  it('relatório de erros pelo nome: o da própria empresa; os antigos só para a empresa 1', async () => {
    await mkdir(join(root, 'import-errors'), { recursive: true });
    await writeFile(join(root, 'import-errors', 'antigo.xlsx'), 'x');
    expect(await asTenant(1, () => storage.ownPath('import-errors/antigo.xlsx'))).toBe('import-errors/antigo.xlsx');
    expect(await asTenant(2, () => storage.ownPath('import-errors/antigo.xlsx'))).toBe('t2/import-errors/antigo.xlsx');
    expect(await asTenant(2, () => storage.ownPath('import-errors/novo.xlsx'))).toBe('t2/import-errors/novo.xlsx');
  });

  it('scripts sem contexto continuam a resolver qualquer caminho dentro da pasta', () => {
    expect(storage.absolutePath('t8/payments/a.pdf')).toBe(join(root, 't8/payments/a.pdf'));
  });
});
