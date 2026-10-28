export interface AccessTokenPayload {
  sub: number;
  tv: number; // token version
  /** empresa do utilizador; o backend nunca a aceita do pedido */
  tid: number;
}

export abstract class TokenIssuer {
  abstract issue(payload: AccessTokenPayload): Promise<{ token: string; expiresIn: string }>;
}
