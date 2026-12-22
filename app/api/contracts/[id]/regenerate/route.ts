import { NextResponse } from 'next/server';
import { logContractHtmlGlobal } from '@/lib/contractHtmlGlobal';
import {
  ContractNotFoundError,
  loadSaleContractContext,
  regenerateSaleContract,
  resolveRegenerationSession,
} from '@/lib/contractRegeneration';
import { CustomerContractValidationError } from '@/lib/validateCustomerForContract';
import {
  createAdminSupabase,
  getRequestAuthUser,
  resolveCallerProfile,
} from '@/lib/supabase/server';

export const runtime = 'nodejs';
export const maxDuration = 60;

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const startedAt = Date.now();
  const mark = (step: string, extra?: Record<string, unknown>) => {
    logContractHtmlGlobal('global-regenerate', step, {
      ms: Date.now() - startedAt,
      ...extra,
    });
  };

  try {
    const { user, configError } = await getRequestAuthUser(request);
    if (configError || !user) {
      return NextResponse.json(
        { error: configError || 'Não autenticado' },
        { status: 401 },
      );
    }

    const { client: supabase, configError: adminError } = createAdminSupabase();
    if (!supabase || adminError) {
      return NextResponse.json(
        { error: adminError || 'Supabase não configurado' },
        { status: 503 },
      );
    }

    const profile = await resolveCallerProfile(supabase, user.id);
    const callerRole = String(profile?.role || '').toUpperCase();
    if (callerRole === 'OWNER') {
      return NextResponse.json(
        { error: 'Perfil OWNER possui acesso somente leitura.', code: 'OWNER_READ_ONLY' },
        { status: 403 },
      );
    }
    const callerTenant = profile?.tenant_id || profile?.company_id || null;

    const { id: contractId } = await params;
    mark('load_contract', { contractId });
    console.log('REGENERATE_ID_RECEIVED', contractId);
    console.log('REGENERATE_CONTRACT_START', contractId);
    console.log('CONTRACT_REGENERATE_CONFIRM', { contractId, userId: user.id });

    let contract: Record<string, unknown>;
    try {
      contract = await loadSaleContractContext(supabase, contractId);
    } catch (lookupErr) {
      if (lookupErr instanceof ContractNotFoundError) {
        console.error('CONTRACT_REGENERATE_NOT_FOUND', {
          receivedId: lookupErr.receivedId,
          lookup: lookupErr.lookup,
          supabaseCode: lookupErr.supabaseCode,
          supabaseMessage: lookupErr.supabaseMessage,
        });
        return NextResponse.json(
          {
            success: false,
            error: 'Contrato não encontrado',
            receivedId: lookupErr.receivedId || contractId,
            lookup: lookupErr.lookup,
            supabaseCode: lookupErr.supabaseCode,
            supabaseMessage: lookupErr.supabaseMessage,
          },
          { status: 404 },
        );
      }
      throw lookupErr;
    }

    let body: { impersonatingTenantId?: string; activeTenantId?: string } = {};
    try {
      body = await request.json();
    } catch {
      body = {};
    }

    const session = resolveRegenerationSession(contract, {
      callerTenantId:
        body.activeTenantId ||
        callerTenant ||
        (profile?.tenant_id as string) ||
        (profile?.company_id as string) ||
        null,
      callerRole,
      impersonatingTenantId: body.impersonatingTenantId || null,
    });

    const resolvedContractId = String(contract.id || contractId);
    const revisionService = await import('@/lib/saleContractRevision/service');
    const revisionOfThis = await revisionService.loadRevisionByNewContractId(supabase, resolvedContractId);
    if (revisionOfThis) {
      mark('response', { status: 409, reason: 'revision_version' });
      return NextResponse.json(
        {
          success: false,
          error:
            'Esta é uma nova versão gerada por alteração de vencimentos de contrato assinado. Ela não é regenerada isoladamente; para mudar o conteúdo, cancele a alteração e edite a venda novamente.',
          code: 'CONTRACT_REVISION_VERSION',
        },
        { status: 409 },
      );
    }
    const { assessContractProtection, CONTRACT_PROTECTION_MESSAGES } = await import(
      '@/lib/bulkContractRegenerateGuard'
    );
    const protection = await assessContractProtection(supabase, resolvedContractId);
    if (!protection.eligible && protection.reason !== 'signed') {
      const blocked = CONTRACT_PROTECTION_MESSAGES[protection.reason];
      mark('response', { status: 409, reason: blocked.code });
      return NextResponse.json(
        { success: false, error: blocked.message, code: blocked.code },
        { status: 409 },
      );
    }
    if (!protection.eligible) {
      const pendingRevision = await revisionService.loadPendingRevisionForSourceContract(
        supabase,
        resolvedContractId,
      );
      if (pendingRevision && pendingRevision.company_id === session.contractTenantId) {
        try {
          const generated = await revisionService.generateContractRevisionVersion(supabase, {
            revisionId: pendingRevision.id,
            companyId: session.contractTenantId,
            actorUserId: user.id,
            session,
          });
          const { listSaleContractVersions } = await import('@/lib/contractRegeneration');
          const versions = await listSaleContractVersions(supabase, String(contract.sale_id || ''));
          const { data: newRowData } = await supabase
            .from('contracts')
            .select('*')
            .eq('id', generated.newContractId)
            .maybeSingle();
          const newRow = (newRowData as Record<string, unknown> | null) || null;
          mark('response', { status: 200, reason: 'revision_version_generated', newId: generated.newContractId });
          return NextResponse.json({
            success: true,
            contractRevision: true,
            revisionId: pendingRevision.id,
            newContractId: generated.newContractId,
            contract: newRow,
            versions,
            oldVersion: contract.version ?? null,
            newVersion: newRow?.version ?? generated.version,
            message:
              'Nova versão integral do contrato gerada com os novos vencimentos. Ela precisa ser assinada por todas as partes; até lá, o contrato assinado continua vigente e o financeiro não muda.',
          });
        } catch (revisionErr) {
          if (revisionErr instanceof revisionService.ContractRevisionError) {
            mark('response', { status: revisionErr.status, reason: revisionErr.code });
            return NextResponse.json(
              {
                success: false,
                error: revisionErr.message,
                code: revisionErr.code,
                ...(revisionErr.detail ? { detail: revisionErr.detail } : {}),
              },
              { status: revisionErr.status },
            );
          }
          throw revisionErr;
        }
      }
      mark('response', { status: 409, reason: 'signed_preserved' });
      return NextResponse.json(
        {
          success: false,
          error:
            'Contrato assinado não pode ser substituído. O documento original, as assinaturas e o PDF assinado permanecem intactos.',
          code: 'SIGNED_CONTRACT_PRESERVED',
        },
        { status: 409 },
      );
    }
    mark('generate_html', { resolvedContractId });

    const result = await regenerateSaleContract(supabase, {
      contractId: resolvedContractId,
      regeneratedByUserId: user.id,
      session,
    });

    mark('response', {
      status: 200,
      newId: result.newContract.id,
      version: result.newContract.version,
    });

    return NextResponse.json({
      success: true,
      contract: result.newContract,
      versions: result.versions,
      oldVersion: result.oldContract.version,
      newVersion: result.newContract.version,
    });
  } catch (e: unknown) {
    const { id: receivedId } = await params;
    if (e instanceof ContractNotFoundError) {
      return NextResponse.json(
        {
          success: false,
          error: 'Contrato não encontrado',
          receivedId: e.receivedId || receivedId,
        },
        { status: 404 },
      );
    }

    if (e instanceof CustomerContractValidationError) {
      return NextResponse.json(
        {
          success: false,
          error: e.message,
          missingFields: e.validation.missingRequired,
          customerId: e.validation.customerId,
        },
        { status: 400 },
      );
    }

    const error = e instanceof Error ? e : new Error('Erro ao regenerar contrato');
    if (error.message?.includes('html_content')) {
      console.warn('REGENERATE_HTML_COLUMN_MISSING', {
        message: error.message,
        receivedId,
      });
    }
    console.error('[contracts/regenerate] error', error.message);
    console.error('CONTRACT_REGENERATE_ERROR', {
      receivedId,
      message: error.message,
      stack: error.stack,
    });
    return NextResponse.json(
      {
        success: false,
        error: error.message,
        receivedId,
        // Temporário: facilita diagnóstico no Preview sem depender de vercel logs.
        diagnosticHint:
          'Abra GET /api/contracts/{id}/balloon-diagnose (autenticado) para ver balloon_config, sale_balloon_installments e selectedSource.',
        stack: error.stack,
      },
      { status: 500 },
    );
  }
}
