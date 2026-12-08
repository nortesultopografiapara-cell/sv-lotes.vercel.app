import { NextResponse } from 'next/server';
import { createServiceSupabase } from '@/lib/apiSuperAdmin';
import { getSaasCashStartAt } from '@/lib/saasFinanceSettings';
import { loadSaasCashView } from '@/lib/saasCashMovements';
import { createMasterApiPerfTracker } from '@/lib/masterApiPerfLog';
import { requireMasterSuperAdminSession } from '@/lib/masterSaasSessionAuth';

export const runtime = 'nodejs';

export async function GET(request: Request) {
  const perf = createMasterApiPerfTracker('/api/master/saas-cash', 'GET');

  const { client: supabaseAdmin, error: configError } = createServiceSupabase();
  if (!supabaseAdmin) {
    perf.finish();
    return NextResponse.json({ error: configError }, { status: 500 });
  }

  const session = await perf.timeSupabase('auth.requireMasterSuperAdminSession', () =>
    requireMasterSuperAdminSession(request, supabaseAdmin),
  );
  if (!session.ok) {
    perf.finish();
    return session.response;
  }

  const { searchParams } = new URL(request.url);

  try {
    const companyId = searchParams.get('companyId') || undefined;
    const type = (searchParams.get('type') || 'all') as
      | 'income'
      | 'expense'
      | 'transfer'
      | 'all';
    const fromDate = searchParams.get('fromDate') || undefined;
    const toDate = searchParams.get('toDate') || undefined;
    const cashStartAt = await perf.timeSupabase('lib.getSaasCashStartAt', () =>
      getSaasCashStartAt(supabaseAdmin),
    );

    const view = await perf.timeSupabase(
      'lib.loadSaasCashView',
      () =>
        loadSaasCashView(
          supabaseAdmin,
          { companyId, type, fromDate, toDate },
          cashStartAt,
          { enabled: false, createdBy: session.userId },
        ),
      (result) => result.movements.length,
    );

    perf.finish(view.movements.length);
    return NextResponse.json(view);
  } catch (e: unknown) {
    perf.finish();
    const message = e instanceof Error ? e.message : 'Erro ao carregar caixa SaaS';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
