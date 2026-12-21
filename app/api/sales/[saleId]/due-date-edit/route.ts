import { NextResponse } from 'next/server';
import {
  assertApiTenantScope,
  resolveApiTenantId,
} from '@/lib/apiTenantContext';
import {
  applySaleDueDateEdit,
  SaleDueDateEditError,
} from '@/lib/saleDueDateEditService';
import {
  createAdminSupabase,
  getRequestAuthUser,
  resolveCallerProfile,
} from '@/lib/supabase/server';

export const runtime = 'nodejs';

type Body = {
  activeTenantId?: string | null;
  form?: Record<string, unknown>;
  confirmCrossScheduleDueEdit?: boolean;
  confirm_cross_schedule_due_edit?: boolean;
};

export async function POST(
  request: Request,
  { params }: { params: Promise<{ saleId: string }> },
) {
  const resolvedParams = await params;
  const saleId = String(resolvedParams.saleId || '').trim();
  if (!saleId) {
    return NextResponse.json({ error: 'saleId obrigatório' }, { status: 400 });
  }

  const { user, configError } = await getRequestAuthUser(request);
  if (configError || !user) {
    return NextResponse.json(
      { error: configError || 'Não autenticado' },
      { status: 401 },
    );
  }

  const { client: admin, configError: adminError } = createAdminSupabase();
  if (!admin || adminError) {
    return NextResponse.json(
      { error: adminError || 'Supabase não configurado' },
      { status: 503 },
    );
  }

  let body: Body = {};
  try {
    body = (await request.json()) as Body;
  } catch {
    body = {};
  }

  if (!body.form || typeof body.form !== 'object') {
    return NextResponse.json({ error: 'form obrigatório' }, { status: 400 });
  }

  const profile = await resolveCallerProfile(admin, user.id);
  const callerRole =
    profile?.role
    || (user as { user_metadata?: { role?: string } }).user_metadata?.role
    || (user as { app_metadata?: { role?: string } }).app_metadata?.role
    || null;

  const queryTenantId = new URL(request.url).searchParams.get('activeTenantId');
  const tenantId = await resolveApiTenantId({
    admin,
    authUser: user,
    profile,
    bodyTenantId: body.activeTenantId,
    queryTenantId,
    saleId,
  });

  if (!tenantId) {
    return NextResponse.json(
      { error: 'Empresa não identificada para o usuário' },
      { status: 403 },
    );
  }

  try {
    assertApiTenantScope({
      tenantId,
      callerRole: String(callerRole || ''),
      callerTenantId:
        profile?.tenant_id
        || (profile as { company_id?: string | null } | null)?.company_id
        || null,
      metadataTenantId:
        ((user.user_metadata?.tenant_id as string | undefined) || null),
    });
  } catch (scopeErr) {
    return NextResponse.json(
      {
        error:
          scopeErr instanceof Error
            ? scopeErr.message
            : 'Escopo de empresa inválido',
      },
      { status: 403 },
    );
  }

  try {
    const result = await applySaleDueDateEdit(admin, {
      saleId,
      tenantId,
      userId: user.id,
      callerRole,
      form: body.form,
      confirmCrossSchedule:
        body.confirmCrossScheduleDueEdit === true
        || body.confirm_cross_schedule_due_edit === true
        || body.form.confirm_cross_schedule_due_edit === true,
    });
    return NextResponse.json(result);
  } catch (err) {
    if (err instanceof SaleDueDateEditError) {
      return NextResponse.json(
        {
          error: err.message,
          code: err.code,
          ...(err.revisionPreview ? { revisionPreview: err.revisionPreview } : {}),
        },
        { status: err.status },
      );
    }
    return NextResponse.json(
      {
        error:
          err instanceof Error
            ? err.message
            : 'Falha na alteração de vencimentos',
      },
      { status: 500 },
    );
  }
}
