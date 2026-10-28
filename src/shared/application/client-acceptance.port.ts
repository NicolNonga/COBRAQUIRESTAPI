/**
 * Aceitação do acordo pelo cliente vinda de fora do módulo das negociações (ex.: um pagamento confirmado).
 * Implementada pelas negociações; corre na transacção de quem chama.
 */
export abstract class ClientAcceptance {
  /** acordo à espera do cliente + pagamento confirmado = aceitação: entra em vigor (na renegociação, faz a troca) */
  abstract acceptByPayment(negotiationId: number, byUserId: number): Promise<void>;
}
