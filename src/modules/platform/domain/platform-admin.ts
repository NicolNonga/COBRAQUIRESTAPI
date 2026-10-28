/**
 * Equipa Cobraqui. Contas separadas dos utilizadores das empresas: um utilizador de uma empresa nunca ganha acesso à
 * plataforma, e uma conta da plataforma não entra nos dados de cobrança de nenhuma empresa.
 *
 *  OWNER  : tudo, incluindo gerir a equipa da plataforma;
 *  ADMIN  : criar e gerir empresas (teste, assinatura, suspensão, reactivação, desactivação);
 *  VIEWER : só consultar (suporte, finanças).
 */
export const PLATFORM_ROLES = ['OWNER', 'ADMIN', 'VIEWER'] as const;
export type PlatformRole = (typeof PLATFORM_ROLES)[number];

export interface PlatformPrincipal {
  id: number;
  email: string;
  fullName: string;
  role: PlatformRole;
  /** verificação em dois passos activa */
  twoFactor: boolean;
}

/** Quem pode o quê. `manage` = alterar empresas; `team` = gerir contas da plataforma. */
export const PLATFORM_ABILITIES = {
  view: ['OWNER', 'ADMIN', 'VIEWER'],
  manage: ['OWNER', 'ADMIN'],
  team: ['OWNER'],
} as const satisfies Record<string, readonly PlatformRole[]>;
export type PlatformAbility = keyof typeof PLATFORM_ABILITIES;

export const can = (role: PlatformRole, ability: PlatformAbility): boolean => (PLATFORM_ABILITIES[ability] as readonly string[]).includes(role);

export interface PlatformTokenPayload {
  sub: number;
  tv: number;
  scope: 'platform';
}
