import { NextResponse } from 'next/server';
import { createAdminSupabase, getRequestAuthUser } from '@/lib/supabase/server';
import {
  canIssueDocumentValidation,
  DocumentValidationIssueError,
  issueDocumentValidation,
} from '@/lib/documentValidation/service';
import {
  recordMemoryRateLimitHit,
  type MemoryRateLimitStore,
} from '@/lib/security/memoryRateLimit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const RATE_LIMIT = { windowMs: 60_000, max: 60 };
const rateLimitStore: MemoryRateLimitStore = new Map();

export async function POST(request: Request) {
  const { user } = await getRequestAuthUser(request);
  if (!user) {
    return NextResponse.json({ error: 'Sessão inválida.' }, { status: 401 });
  }

  const { client: admin } = createAdminSupabase();
  if (!admin) {
    return NextResponse.json({ error: 'Validação indisponível.' }, { status: 503 });
  }

  const { data: profile, error: profileError } = await admin
    .from('users')
    .select('id, tenant_id, status, role')
    .eq('id', user.id)
    .maybeSingle();
  if (profileError) {
    return NextResponse.json({ error: 'Validação indisponível.' }, { status: 503 });
  }
  const companyId = String(profile?.tenant_id || '').trim();
  if (!profile || !companyId || !canIssueDocumentValidation(profile)) {
    return NextResponse.json({ error: 'Usuário sem permissão para emitir documentos da empresa.' }, { status: 403 });
  }

  if (!recordMemoryRateLimitHit(rateLimitStore, `issue:${user.id}`, RATE_LIMIT).allowed) {
    return NextResponse.json({ error: 'Muitas solicitações.' }, { status: 429 });
  }

  const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;

  try {
    const issued = await issueDocumentValidation(admin, {
      companyId,
      issuedBy: user.id,
      documentType: body.documentType,
      referenceType: body.referenceType,
      referenceId: body.referenceId,
    });
    return NextResponse.json(issued, { status: 201 });
  } catch (err) {
    if (err instanceof DocumentValidationIssueError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    console.error('[document-validations POST]', err);
    return NextResponse.json({ error: 'Validação indisponível.' }, { status: 503 });
  }
}
