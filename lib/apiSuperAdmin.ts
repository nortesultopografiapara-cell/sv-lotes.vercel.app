import type { SupabaseClient } from '@supabase/supabase-js';
import { isServerPlatformAdminRole } from '@/lib/security/platformAdminRole';
import { privilegedProfileStatusDecision } from '@/lib/security/privilegedCallerStatus';
import { createRevalidatingServiceClient } from '@/lib/security/revalidatingServiceClient';
import { assessSupabaseProject } from '@/lib/security/supabaseProjectGuard';

export function createServiceSupabase(): { client: SupabaseClient | null; error?: string } {
  const url = String(process.env.NEXT_PUBLIC_SUPABASE_URL || '').trim();
  const serviceKey = String(process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  if (!url || !serviceKey) return { client: null, error: 'Service role não configurada.' };
  const assessment = assessSupabaseProject(process.env, { requireAnon: false });
  if (!assessment.ok) return { client: null, error: assessment.message };
  return { client: createRevalidatingServiceClient(url, serviceKey) };
}

/**
 * Confere o papel de um id que já veio da sessão validada.
 * Não aceita, sozinho, o userId enviado pelo navegador.
 * Rotas novas usam authorizePlatformAdminRequest.
 */
export async function assertSuperAdmin(
  supabaseAdmin: SupabaseClient,
  userId?: string | null,
): Promise<{ ok: boolean; error?: string; status?: 403 | 503 }> {
  if (!userId) return { ok: false, error: 'userId é obrigatório.', status: 403 };
  const { data, error } = await supabaseAdmin
    .from('users')
    .select('role, status')
    .eq('id', userId)
    .maybeSingle();
  if (error) {
    return { ok: false, error: 'Não foi possível confirmar a autorização.', status: 503 };
  }
  if (!data || !isServerPlatformAdminRole(data.role) || !privilegedProfileStatusDecision(data.status).allow) {
    return { ok: false, error: 'Permissão negada.', status: 403 };
  }
  return { ok: true };
}
