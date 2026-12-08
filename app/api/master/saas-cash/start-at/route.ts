import { NextResponse } from 'next/server';
import { createServiceSupabase } from '@/lib/apiSuperAdmin';
import {
  getSaasCashStartAt,
  parseSaasCashStartAtInput,
  setSaasCashStartAt,
} from '@/lib/saasFinanceSettings';
import { loadSaasCashView, reprocessSaasCashForPaidCharges } from '@/lib/saasCashMovements';
import { createMasterApiPerfTracker } from '@/lib/masterApiPerfLog';
import {
  formatApiErrorLogPayload,
  formatApiErrorMessage,
} from '@/lib/formatApiErrorMessage';
import { requireMasterSuperAdminSession } from '@/lib/masterSaasSessionAuth';

export const runtime = 'nodejs';
export const maxDuration = 300;

/** Confirmação explícita exigida no servidor (UI: digitar a mesma frase). */
export const SAAS_CASH_START_AT_CONFIRMATION = 'ZERAR CAIXA';

export async function POST(request: Request) {
  const { client: supabaseAdmin, error: configError } = createServiceSupabase();
  if (!supabaseAdmin) {
    return NextResponse.json(
      { error: formatApiErrorMessage(configError, 'Service role não configurada.') },
      { status: 500 },
    );
  }

  try {
    const body = await request.json();
    const session = await requireMasterSuperAdminSession(request, supabaseAdmin, { body });
    if (!session.ok) {
      return session.response;
    }
    const actorUserId = session.userId;

    const confirmation = String(
      body.confirmation ?? body.confirmText ?? body.startAtConfirmText ?? '',
    ).trim();
    if (confirmation !== SAAS_CASH_START_AT_CONFIRMATION) {
      return NextResponse.json(
        {
          error:
            'Confirmação explícita obrigatória para alterar o marco financeiro. Digite ZERAR CAIXA.',
        },
        { status: 400 },
      );
    }

    const startAtIso = body.startAt
      ? parseSaasCashStartAtInput(String(body.startAt))
      : new Date().toISOString();

    const cashStartAt = await setSaasCashStartAt(supabaseAdmin, {
      at: startAtIso,
      userId: actorUserId,
    });

    const shouldReprocess = body.reprocess === true;
    const shouldSyncAsaas = body.syncAsaas === true;

    if (!shouldReprocess && !shouldSyncAsaas) {
      return NextResponse.json({
        success: true,
        cashStartAt,
      });
    }

    const fromDate = String(body.fromDate || '').split('T')[0] || undefined;
    const toDate = String(body.toDate || '').split('T')[0] || undefined;

    const reprocess = await reprocessSaasCashForPaidCharges(supabaseAdmin, {
      fromDate,
      toDate,
      companyId: body.companyId || undefined,
      createdBy: actorUserId,
      cashStartAt,
      syncAsaas: shouldSyncAsaas,
    });

    const view = await loadSaasCashView(
      supabaseAdmin,
      {
        companyId: body.companyId || undefined,
        type: body.type || 'all',
        fromDate,
        toDate,
      },
      cashStartAt,
      { enabled: false },
    );

    return NextResponse.json({
      success: true,
      cashStartAt,
      reprocess,
      movements: view.movements,
      summary: view.summary,
      hiddenByMarco: view.hiddenByMarco,
      backfill: reprocess.backfill,
    });
  } catch (e: unknown) {
    const message = formatApiErrorMessage(e, 'Erro ao definir marco inicial');
    console.error(
      '[saas-cash-start-at]',
      JSON.stringify(
        formatApiErrorLogPayload(e, {
          status: 500,
          route: '/api/master/saas-cash/start-at',
        }),
      ),
    );
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export async function GET(request: Request) {
  const perf = createMasterApiPerfTracker('/api/master/saas-cash/start-at', 'GET');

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

  const cashStartAt = await perf.timeSupabase('lib.getSaasCashStartAt', () =>
    getSaasCashStartAt(supabaseAdmin),
  );
  perf.finish();
  return NextResponse.json({ cashStartAt });
}
