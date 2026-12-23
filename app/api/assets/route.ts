import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { isServerPlatformAdminRole } from '@/lib/security/platformAdminRole';
import { privilegedProfileStatusDecision } from '@/lib/security/privilegedCallerStatus';
import { serviceClientGate } from '@/lib/security/supabaseProjectGuard';
import { isPublicCompanyImagePath } from '@/lib/storage/publicAssetPath';
import { COMPANY_ASSETS_BUCKET, COMPANY_PUBLIC_ASSETS_BUCKET } from '@/lib/storage/companyStorageBuckets';
import { getRequestAuthUser } from '@/lib/supabase/server';

// Serves private Supabase Storage files
export async function GET(req: NextRequest) {
  const url = new URL(req.url);
  const path = url.searchParams.get('path'); // e.g. tenant-id/fileName.png

  if (!path || path.includes('..')) {
    return new NextResponse('Missing path parameter', { status: 400 });
  }

  // Só imagens de identidade visual. Contratos e demais documentos do bucket nunca saem por aqui.
  if (!isPublicCompanyImagePath(path)) {
    return new NextResponse('File not found', { status: 404 });
  }

  const { user, configError } = await getRequestAuthUser(req);
  if (!user?.id) {
    const status = configError && !/token inválido|sessão inválida/i.test(configError) ? 503 : 401;
    return new NextResponse(status === 401 ? 'Sessão expirada.' : 'Serviço de autenticação indisponível.', { status });
  }

  const serviceGate = serviceClientGate(process.env);
  if (!serviceGate.ok) return new NextResponse(serviceGate.error, { status: 503 });
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !supabaseServiceKey) {
    return new NextResponse('Serviço indisponível.', { status: 503 });
  }
  const supabaseAdmin = createClient(supabaseUrl, supabaseServiceKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  const { data: caller, error: callerError } = await supabaseAdmin
    .from('users')
    .select('role, status, tenant_id, company_id')
    .eq('id', user.id)
    .maybeSingle();
  if (callerError) return new NextResponse('Não foi possível confirmar a autorização.', { status: 503 });
  if (!caller || !privilegedProfileStatusDecision(caller.status).allow) {
    return new NextResponse('Permissão negada.', { status: 403 });
  }
  const tenantId = String(caller.tenant_id || caller.company_id || '');
  const sameTenant = tenantId.length > 0 && (path === tenantId || path.startsWith(`${tenantId}/`));
  if (!isServerPlatformAdminRole(caller.role) && !sameTenant) {
    return new NextResponse('Permissão negada.', { status: 403 });
  }

  let { data, error } = await supabaseAdmin.storage
    .from(COMPANY_PUBLIC_ASSETS_BUCKET)
    .download(path);
  if (error || !data) {
    ({ data, error } = await supabaseAdmin.storage.from(COMPANY_ASSETS_BUCKET).download(path));
  }

  if (error || !data) {
    return new NextResponse('File not found', { status: 404 });
  }

  return new NextResponse(data, {
    headers: {
      'Content-Type': data.type,
      'Cache-Control': 'private, max-age=3600',
    },
  });
}
