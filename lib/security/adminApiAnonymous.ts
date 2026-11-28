/** APIs administrativas que respondem 401 JSON para sessão ausente. */
export const ADMIN_API_ANONYMOUS_JSON_PATHS = [
  '/api/setup',
  '/api/users/create',
  '/api/companies/dependency-report',
  '/api/super-admin/change-password',
] as const;

export function isAdminApiAnonymousJsonPath(pathname: string): boolean {
  return ADMIN_API_ANONYMOUS_JSON_PATHS.some(
    (path) => pathname === path || pathname.startsWith(`${path}/`),
  );
}

export function adminApiAnonymousJson() {
  return { error: 'Não autenticado.', code: 'UNAUTHORIZED' as const };
}
