export abstract class RealTimeNotifier {
  abstract emitToUser(userId: number, event: string, data: unknown): void;
  /**
   * Fecha já as ligações em tempo real de uma empresa que ficou sem acesso (suspensa, desactivada, expirada),
   * avisando o ecrã com a razão. Por omissão não faz nada (implementações sem tempo real).
   */
  disconnectTenant(_tenantId: number, _message: string): void {
    /* nada */
  }
}
