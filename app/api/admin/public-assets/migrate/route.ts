import { randomUUID } from 'node:crypto';
import { NextResponse } from 'next/server';
import { migrateCompanyVisualAssets } from '@/lib/storage/publicAssetsMigration';
import {
  createAdminSupabase,
  getRequestAuthUser,
  resolveCallerProfile,
} from '@/lib/supabase/server';

export const runtime = 'nodejs';
export const maxDuration = 300;

/**
 * Copia as imagens de identidade visual para o bucket público dedicado e adapta as referências.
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
  const projectUrl = String(process.env.NEXT_PUBLIC_SUPABASE_URL || '').trim();
  if (!projectUrl) {
    return NextResponse.json({ error: 'Supabase não configurado' }, { status: 503 });
  }

  const body = (await request.json().catch(() => ({}))) as { execute?: boolean };
  const dryRun = body.execute !== true;
  try {
    const result = await migrateCompanyVisualAssets(admin, {
      runId: randomUUID(),
      actor: user.id,
      dryRun,
      projectUrl,
    });
    console.info('[PUBLIC_ASSETS_MIGRATION]', {
      runId: result.runId,
      actor: user.id,
      dryRun,
      summary: result.summary,
    });
    return NextResponse.json(result);
  } catch (err) {
    console.error('[PUBLIC_ASSETS_MIGRATION] falha', err);
    return NextResponse.json({ error: 'Falha na migração das imagens públicas.' }, { status: 500 });
  }
}
