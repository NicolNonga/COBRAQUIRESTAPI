export interface AuthenticatedUser {
  id: number;
  email: string;
  /** empresa do utilizador (vem do token, confirmada na BD em cada pedido) */
  tenantId: number;
  roleId: number | null;
  organizationId: number | null;
  isManager: boolean;
  permissions: string[];
}
