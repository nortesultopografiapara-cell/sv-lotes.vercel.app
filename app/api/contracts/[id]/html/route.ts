import { NextResponse } from 'next/server';
import {
  ContractNotFoundError,
  loadContractHtmlPreviewRow,
  persistGeneratedContractHtml,
  readStoredContractHtml,
  resolveRegenerationSession,
  resolveStoredContractHtmlMeta,
} from '@/lib/contractRegeneration';
import {
  contractHtmlLooksLikeFullBody,
  logContractHtmlGlobal,
} from '@/lib/contractHtmlGlobal';
import { buildContractViewHtmlForContractId } from '@/lib/buildContractViewHtml';
import { CustomerContractValidationError } from '@/lib/validateCustomerForContract';
import { isContractDocumentSigned } from '@/lib/saleEditContractIntegrity';
import {
  createAdminSupabase,
  getRequestAuthUser,
  resolveCallerProfile,
} from '@/lib/supabase/server';

export const runtime = 'nodejs';
export const maxDuration = 60;

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const startedAt = Date.now();
  const mark = (step: string, extra?: Record<string, unknown>) => {
    logContractHtmlGlobal('global-preview', step, {
      ms: Date.now() - startedAt,
      ...extra,
    });
  };

  try {
    const { user, configError } = await getRequestAuthUser(request);
    if (configError || !user) {
      return NextResponse.json(
        { success: false, error: configError || 'Não autenticado' },
        { status: 401 },
      );
    }

    const { client: supabase, configError: adminError } = createAdminSupabase();
    if (!supabase || adminError) {
      return NextResponse.json(
        { success: false, error: adminError || 'Supabase não configurado' },
        { status: 503 },
      );
    }

    const profile = await resolveCallerProfile(supabase, user.id);
    const callerRole = String(profile?.role || '').toUpperCase();
    const { id: contractId } = await params;

    mark('load_contract', { contractId });
    let contract: Record<string, unknown>;
    try {
      contract = await loadContractHtmlPreviewRow(supabase, contractId);
    } catch (lookupErr) {
      if (lookupErr instanceof ContractNotFoundError) {
        mark('response', { status: 404 });
        return NextResponse.json(
          {
            success: false,
            error: 'Contrato não encontrado',
            receivedId: lookupErr.receivedId,
          },
          { status: 404 },
        );
      }
      throw lookupErr;
    }

    const url = new URL(request.url);
    const forceRefresh = url.searchParams.get('refresh') === '1';

    resolveRegenerationSession(contract, {
      callerTenantId:
        url.searchParams.get('activeTenantId') ||
        profile?.tenant_id ||
        profile?.company_id ||
        null,
      callerRole,
      impersonatingTenantId: url.searchParams.get('impersonatingTenantId'),
    });

    const htmlMeta = resolveStoredContractHtmlMeta(contract);
    const savedHtml = htmlMeta.html ?? readStoredContractHtml(contract);
    const needsRegenerar = contract.needs_regenerar === true;
    const signedDocument = isContractDocumentSigned(contract);

    mark('html_read', {
      contractId: contract.id,
      tenant_id: contract.tenant_id || contract.company_id,
      htmlColumn: htmlMeta.column,
      htmlLength: htmlMeta.length,
      hasBody: savedHtml ? contractHtmlLooksLikeFullBody(savedHtml) : false,
      forceRefresh,
      signedDocument,
      needsRegenerar,
    });

    // Contratos assinados: nunca rebuild/persist silenciosos. PDF/HTML originais intactos.
    if (signedDocument && savedHtml) {
      mark('response', { source: 'saved_signed', bytes: savedHtml.length });
      return NextResponse.json({
        success: true,
        source: 'saved',
        html: savedHtml,
        htmlColumn: htmlMeta.column,
        needs_regenerar: false,
        signed_preserved: true,
      });
    }

    // needs_regenerar / refresh=1: devolve HTML salvo sem sobrescrever.
    // Regeneração documental só via POST /api/contracts/[id]/regenerate.
    if (savedHtml && (needsRegenerar || forceRefresh)) {
      mark('response', {
        source: 'saved_stale_flag',
        bytes: savedHtml.length,
        needsRegenerar,
        forceRefresh,
      });
      return NextResponse.json({
        success: true,
        source: 'saved',
        html: savedHtml,
        htmlColumn: htmlMeta.column,
        needs_regenerar: needsRegenerar,
        warning:
          'Documento preservado. Use Regenerar contrato para criar nova versão com os dados atuais.',
      });
    }

    if (savedHtml) {
      mark('response', { source: 'saved', bytes: savedHtml.length });
      return NextResponse.json({
        success: true,
        source: 'saved',
        html: savedHtml,
        htmlColumn: htmlMeta.column,
        needs_regenerar: needsRegenerar,
      });
    }

    mark('generate_html_start', {
      hasSaved: false,
      forceRefresh,
      needsRegenerar,
    });
    const html = await buildContractViewHtmlForContractId(
      supabase,
      String(contract.id || contractId),
    );

    const { assessGeneratedContractViability } = await import(
      '@/lib/contractGenerationGuard'
    );
    const viability = assessGeneratedContractViability({
      html,
      sale: {
        total_value: contract.sale_value,
        agreed_price: contract.sale_value,
      },
      block: {},
    });

    // Somente primeiro HTML ausente (criação) pode persistir por esta rota.
    if (html.trim() && !signedDocument) {
      mark('save_html_initial');
      await persistGeneratedContractHtml(
        supabase,
        String(contract.id || contractId),
        html,
        contract,
      );
    }

    mark('response', {
      source: 'generated',
      bytes: html.length,
      hasBody: contractHtmlLooksLikeFullBody(html),
      viabilityOk: viability.ok,
    });
    return NextResponse.json({
      success: true,
      source: 'generated',
      html,
      needs_regenerar: false,
    });
  } catch (err) {
    if (err instanceof CustomerContractValidationError) {
      mark('response', { status: 400, message: err.message });
      return NextResponse.json(
        {
          success: false,
          error: err.message,
          missingFields: err.validation.missingRequired,
          customerId: err.validation.customerId,
        },
        { status: 400 },
      );
    }

    const message =
      err instanceof Error ? err.message : 'Falha ao gerar HTML do contrato.';
    logContractHtmlGlobal('global-preview', 'error', {
      ms: Date.now() - startedAt,
      message,
    });
    mark('response', { status: 500, message });
    return NextResponse.json({ success: false, error: message }, { status: 500 });
  }
}
