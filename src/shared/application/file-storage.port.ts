export interface UploadedBinary {
  originalName: string;
  mimeType: string;
  size: number;
  buffer: Buffer;
}

/**
 * Ficheiros (comprovativos, facturas, logótipos, importações). Cada empresa tem a sua pasta (`t<empresa>/…`):
 * gravar usa sempre a empresa do pedido e ler um caminho de outra empresa dá "não encontrado".
 */
export abstract class FileStorage {
  /** guarda na pasta da empresa do contexto e devolve o caminho relativo persistível (`t7/payments/<uuid>.pdf`) */
  abstract save(file: UploadedBinary, folder?: string): Promise<string>;
  abstract remove(path: string): Promise<void>;
  /** caminho absoluto de um ficheiro guardado; recusa caminhos fora da raiz ou de outra empresa */
  abstract absolutePath(path: string): string;
  abstract exists(path: string): Promise<boolean>;
  /**
   * Caminho persistível de um ficheiro da empresa do contexto a partir do caminho dentro da pasta dela
   * (`import-errors/<uuid>.xlsx` → `t7/import-errors/<uuid>.xlsx`), para rotas que recebem só o nome.
   */
  abstract ownPath(relative: string): Promise<string>;
}
