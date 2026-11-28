/**
 * Papel de plataforma aceito pelo servidor.
 * Aliases históricos de menu não autorizam estas rotas.
 */
export const SERVER_PLATFORM_ADMIN_ROLE = 'SUPER_ADMIN';

export function isServerPlatformAdminRole(role?: string | null): boolean {
  return String(role || '').trim().toUpperCase() === SERVER_PLATFORM_ADMIN_ROLE;
}
