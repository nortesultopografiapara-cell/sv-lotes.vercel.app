import { randomUUID } from 'node:crypto';
import { NextResponse } from 'next/server';
import { copyLegacyPublicDocuments } from '@/lib/legacyDocuments/legacyPublicDocuments';
import {
  createAdminSupabase,
  getRequestAuthUser,
  resolveCallerProfile,
} from '@/lib/supabase/server';

export const runtime = 'nodejs';
export const maxDuration = 300;

const MAX_BATCH = 60;

/**
 * Cópia privada, idempotente e conferida dos PDFs contratuais legados do bucket público.
 * Somente SUPER_ADMIN; simulação por padrão. Não exclui nem altera os originais.
 */
export async function POST(request: Request) {
  const { user, configError } = await getRequestAuthUser(request);
  if (configError || !user) {
    return NextResponse.json({ error: configError || 'Não autenticado' }, { status: 401 });
  }
  const { client: admin, configError: adminError } = createAdminSupabase();
  if (!admin || adminError) {
    return NextResponse.json({ error: adminError || 'Supabase não configurado' }, { status: 503 });
  }
  const profile = await resolveCallerProfile(admin, user.id);
  if (String(profile?.role || '').toUpperCase() !== 'SUPER_ADMIN') {
    return NextResponse.json({ error: 'Sem permissão.' }, { status: 403 });
  }

  const body = (await request.json().catch(() => ({}))) as {
    execute?: boolean;
    limit?: number;
    paths?: unknown;
  };
  const paths = Array.isArray(body.paths)
    ? body.paths.filter((p): p is string => typeof p === 'string').slice(0, MAX_BATCH)
    : undefined;
  const limit = Math.min(Math.max(Number(body.limit) || MAX_BATCH, 1), MAX_BATCH);

  try {
    const result = await copyLegacyPublicDocuments(admin, {
      runId: randomUUID(),
      actor: user.id,
      dryRun: body.execute !== true,
      limit: paths?.length ? undefined : limit,
      paths,
    });
    console.info('[LEGACY_COPY]', {
      runId: result.runId,
      actor: user.id,
      dryRun: body.execute !== true,
      summary: result.summary,
    });
    return NextResponse.json({ ...result, dryRun: body.execute !== true });
  } catch (err) {
    console.error('[LEGACY_COPY] falha', err);
    return NextResponse.json({ error: 'Falha na cópia dos documentos legados.' }, { status: 500 });
  }
}
