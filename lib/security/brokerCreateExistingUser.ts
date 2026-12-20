/**
 * Perfil público no cadastro de corretor.
 * O gatilho handle_new_user cria o perfil sem empresa ao criar a conta; esse perfil pertence à chamada.
 * Conta que já existia só é reaproveitada se tiver perfil da mesma empresa e não for administrativa.
 * Login antigo sem perfil não é capturado: nenhum fluxo do sistema apaga o perfil e mantém o login.
 */
import { isCompanyAdminAccessLevel } from '@/lib/brokerAccessLevels';

export const BROKER_CREATE_FOREIGN_USER_MESSAGE =
  'Este e-mail já está vinculado a outra empresa ou a uma conta sem empresa. Use outro e-mail ou solicite transferência.';
export const BROKER_CREATE_ADMIN_USER_MESSAGE = 'Este e-mail já é administrador desta empresa.';

export function existingBrokerProfileDecision(input: {
  existing: { tenant_id?: string | null; role?: string | null } | null;
  requestedTenantId: string;
  accountCreatedNow: boolean;
}): { allow: true; mode: 'insert' | 'update' } | { allow: false; message: string } {
  if (input.accountCreatedNow) return { allow: true, mode: input.existing ? 'update' : 'insert' };
  if (!input.existing) return { allow: false, message: BROKER_CREATE_FOREIGN_USER_MESSAGE };
  const tenant = String(input.existing.tenant_id || '').trim();
  if (!tenant || tenant !== String(input.requestedTenantId).trim()) {
    return { allow: false, message: BROKER_CREATE_FOREIGN_USER_MESSAGE };
  }
  if (isCompanyAdminAccessLevel(String(input.existing.role || ''))) {
    return { allow: false, message: BROKER_CREATE_ADMIN_USER_MESSAGE };
  }
  return { allow: true, mode: 'update' };
}
