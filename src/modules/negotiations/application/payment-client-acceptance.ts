import { Injectable } from '@nestjs/common';
import { ClientAcceptance } from '@/shared/application/client-acceptance.port';
import { ClientValidationService } from './client-validation.service';

@Injectable()
export class PaymentClientAcceptance extends ClientAcceptance {
  constructor(private readonly clientValidation: ClientValidationService) {
    super();
  }

  acceptByPayment(negotiationId: number, byUserId: number): Promise<void> {
    return this.clientValidation.activate(negotiationId, 'PAYMENT', byUserId);
  }
}
