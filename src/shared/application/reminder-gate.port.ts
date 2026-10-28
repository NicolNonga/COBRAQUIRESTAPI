/**
 * Última verificação antes de um lembrete sair para o devedor: a factura/parcela pode ter sido
 * liquidada (ou entrado em negociação) entre o motor e o envio.
 */
export abstract class ReminderGate {
  /** `closed` = já não deve ser cobrado (liquidado, anulado, em disputa, em negociação, negociação terminada) */
  abstract partition(executionIds: number[]): Promise<{ open: number[]; closed: number[] }>;
  abstract markSent(executionIds: number[]): Promise<void>;
  /** mensagem cancelada: os liquidados ficam como tal; os restantes voltam à fila do motor (ou à aprovação do agente) */
  abstract cancelMessage(open: number[], closed: number[]): Promise<void>;
}
