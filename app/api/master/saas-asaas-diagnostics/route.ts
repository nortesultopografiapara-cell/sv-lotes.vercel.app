/**
 * TEMPORÁRIO (Fase 03) — diagnóstico GET-only Asaas da plataforma.
 * Remover após concluir o diagnóstico operacional.
 *
 * Allowlist de actions: config | december_charges | customer
 * Não aceita URL arbitrária. Não emite/cancela/altera cobranças.
 */

import { NextResponse } from 'next/server';
import { assertSuperAdmin, createServiceSupabase } from '@/lib/apiSuperAdmin';
import {
  formatApiErrorLogPayload,
  formatApiErrorMessage,
} from '@/lib/formatApiErrorMessage';
import {
  isAllowedSaasAsaasDiagnosticAction,
  runSaasAsaasCustomerDiagnostic,
  runSaasAsaasDecemberChargesDiagnostic,
  runSaasAsaasDiagnosticConfig,
  SAAS_ASAAS_DIAGNOSTIC_COMPANIES,
  SAAS_ASAAS_DIAGNOSTICS_TEMPORARY,
} from '@/lib/master/saasAsaasDiagnostics';
import { getRequestAuthUser } from '@/lib/supabase/server';

export const runtime = 'nodejs';
export const maxDuration = 60;

export async function GET(request: Request) {
  if (!SAAS_ASAAS_DIAGNOSTICS_TEMPORARY) {
    return NextResponse.json({ error: 'Diagnóstico desativado.' }, { status: 404 });
  }

  const { client: supabaseAdmin, error: configError } = createServiceSupabase();
  if (!supabaseAdmin) {
    return NextResponse.json(
      { error: formatApiErrorMessage(configError, 'Service role não configurada.') },
      { status: 500 },
    );
  }

  const { user, configError: sessionError } = await getRequestAuthUser(request);
  if (!user) {
    return NextResponse.json(
      {
        error: formatApiErrorMessage(
          sessionError,
          'Sessão Master obrigatória para o diagnóstico.',
        ),
      },
      { status: 401 },
    );
  }

  const auth = await assertSuperAdmin(supabaseAdmin, user.id);
  if (!auth.ok) {
    return NextResponse.json(
      { error: formatApiErrorMessage(auth.error, 'Permissão negada.') },
      { status: 403 },
    );
  }

  const { searchParams } = new URL(request.url);
  const actionRaw = String(searchParams.get('action') || 'config').trim();
  if (!isAllowedSaasAsaasDiagnosticAction(actionRaw)) {
    return NextResponse.json(
      {
        error: 'action inválida. Permitidas: config, december_charges, customer.',
      },
      { status: 400 },
    );
  }

  try {
    if (actionRaw === 'config') {
      const result = await runSaasAsaasDiagnosticConfig();
      return NextResponse.json({ success: true, action: actionRaw, result });
    }

    if (actionRaw === 'customer') {
      const companyId = String(searchParams.get('companyId') || '').trim();
      const allowed = SAAS_ASAAS_DIAGNOSTIC_COMPANIES.find((c) => c.companyId === companyId);
      if (!allowed) {
        return NextResponse.json(
          { error: 'companyId fora da allowlist do diagnóstico.' },
          { status: 400 },
        );
      }
      const { data: company } = await supabaseAdmin
        .from('companies')
        .select('id, cnpj')
        .eq('id', companyId)
        .maybeSingle();
      const result = await runSaasAsaasCustomerDiagnostic({
        companyId,
        documentDigits: String(company?.cnpj || ''),
      });
      const status = result.ok ? 200 : result.status || 400;
      return NextResponse.json(
        { success: result.ok, action: actionRaw, result },
        { status },
      );
    }

    // december_charges
    const companyDocuments: Record<string, string> = {};
    const ids = SAAS_ASAAS_DIAGNOSTIC_COMPANIES.map((c) => c.companyId);
    const { data: companies } = await supabaseAdmin
      .from('companies')
      .select('id, cnpj')
      .in('id', ids);
    for (const row of companies || []) {
      companyDocuments[String(row.id)] = String(row.cnpj || '');
    }

    const result = await runSaasAsaasDecemberChargesDiagnostic({ companyDocuments });
    return NextResponse.json({
      success: result.ok,
      action: actionRaw,
      result,
    });
  } catch (err) {
    console.error(
      '[saas-asaas-diagnostics]',
      JSON.stringify(
        formatApiErrorLogPayload(err, {
          status: 500,
          route: '/api/master/saas-asaas-diagnostics',
        }),
      ),
    );
    return NextResponse.json(
      { error: formatApiErrorMessage(err, 'Falha no diagnóstico Asaas.') },
      { status: 500 },
    );
  }
}
