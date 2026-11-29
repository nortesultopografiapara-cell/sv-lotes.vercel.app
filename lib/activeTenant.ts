import { isServerPlatformAdminRole } from '@/lib/security/platformAdminRole';

export type TenantUser = {
  id: string;
  tenant_id?: string | null;
  company_id?: string | null;
  role: string;
};

const TENANT_LOOKUP_SKIP_IDS = new Set(['dev-preview-user', 'demo-user-id']);

/**
 * Perfil já traz a empresa, ou o super administrador só pode usar a
 * impersonação. A consulta ao banco fica para os demais usuários sem
 * tenant no objeto da sessão.
 */
export function activeTenantLookupPlan(
  user: TenantUser | null,
): 'none' | 'profile' | 'impersonation' | 'database' {
  if (!user) return 'none';
  if (user.tenant_id || user.company_id) return 'profile';
  if (isServerPlatformAdminRole(user.role)) return 'impersonation';
  if (user.id && !TENANT_LOOKUP_SKIP_IDS.has(user.id)) return 'database';
  return 'none';
}

/** Resolve o tenant/empresa ativo: perfil → impersonação → consulta do próprio usuário. */
export async function resolveActiveTenantId(user: TenantUser | null): Promise<string | null> {
  const plan = activeTenantLookupPlan(user);
  if (!user || plan === 'none') return null;

  if (plan === 'profile') return user.tenant_id || user.company_id || null;

  if (plan === 'impersonation') {
    if (typeof window === 'undefined') return null;
    const impersonating = localStorage.getItem('impersonating_tenant_id');
    return impersonating || null;
  }

  if (typeof window === 'undefined') return null;
  const { supabase } = await import('@/lib/supabase');
  const { data, error } = await supabase
    .from('users')
    .select('tenant_id')
    .eq('id', user.id)
    .maybeSingle();
  if (error) return null;
  const tenantId = data?.tenant_id ? String(data.tenant_id).trim() : '';
  return tenantId || null;
}
