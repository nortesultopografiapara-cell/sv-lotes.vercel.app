/**
 * Gate Master SaaS: identidade só da sessão (cookies / Bearer), nunca do body.userId.
 * Alinha rotas /api/master/saas-* ao padrão SEC06C (sessão + SUPER_ADMIN).
 */

import { NextResponse } from 'next/server';
import type { SupabaseClient, User } from '@supabase/supabase-js';
import { assertSuperAdmin } from '@/lib/apiSuperAdmin';
import { formatApiErrorMessage } from '@/lib/formatApiErrorMessage';
import { getRequestAuthUser } from '@/lib/supabase/server';

export {
  isVercelFirewallForbiddenPayload,
  vercelFirewallForbiddenUserMessage,
} from '@/lib/vercelFirewallError';

export type MasterSaasSessionDenied = {
  ok: false;
  response: NextResponse;
};

export type MasterSaasSessionAllowed = {
  ok: true;
  user: User;
  userId: string;
};

export type MasterSaasSessionResult = MasterSaasSessionDenied | MasterSaasSessionAllowed;

const IMPERSONATION_KEYS = [
  'impersonatingTenantId',
  'impersonating_tenant_id',
  'impersonationTenantId',
  'impersonation_tenant_id',
] as const;

/** Detecta tentativa de operar Master SaaS sob impersonation (query/body/header). */
export function extractImpersonationTenantId(request: Request, body?: unknown): string | null {
  const { searchParams } = new URL(request.url);
  for (const key of IMPERSONATION_KEYS) {
    const fromQuery = String(searchParams.get(key) || '').trim();
    if (fromQuery) return fromQuery;
  }

  const header =
    String(request.headers.get('x-impersonating-tenant-id') || '').trim() ||
    String(request.headers.get('x-impersonation-tenant-id') || '').trim();
  if (header) return header;

  if (body && typeof body === 'object' && !Array.isArray(body)) {
    const record = body as Record<string, unknown>;
    for (const key of IMPERSONATION_KEYS) {
      const value = String(record[key] ?? '').trim();
      if (value) return value;
    }
  }

  return null;
}

/**
 * Exige sessão autenticada + role SUPER_ADMIN no banco.
 * Não consulta nem confia em userId enviado pelo navegador.
 * Bloqueia operações financeiras Master durante impersonation.
 */
export async function requireMasterSuperAdminSession(
  request: Request,
  supabaseAdmin: SupabaseClient,
  options?: { body?: unknown },
): Promise<MasterSaasSessionResult> {
  const { user, configError } = await getRequestAuthUser(request);
  if (!user) {
    return {
      ok: false,
      response: NextResponse.json(
        {
          error: formatApiErrorMessage(
            configError,
            'Sessão Master obrigatória.',
          ),
        },
        { status: 401 },
      ),
    };
  }

  const impersonating = extractImpersonationTenantId(request, options?.body);
  if (impersonating) {
    return {
      ok: false,
      response: NextResponse.json(
        {
          error:
            'Operações financeiras Master indisponíveis durante impersonation. Saia do modo empresa.',
        },
        { status: 403 },
      ),
    };
  }

  const auth = await assertSuperAdmin(supabaseAdmin, user.id);
  if (!auth.ok) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: formatApiErrorMessage(auth.error, 'Permissão negada.') },
        { status: 403 },
      ),
    };
  }

  return { ok: true, user, userId: user.id };
}
