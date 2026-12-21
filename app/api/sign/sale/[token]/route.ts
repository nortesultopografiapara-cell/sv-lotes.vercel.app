import { NextResponse } from 'next/server';
import { createServiceSupabase } from '@/lib/apiSuperAdmin';
import { CALLER_PROFILE_SELECT, getRequestAuthUser } from '@/lib/supabase/server';
import {
  PUBLIC_SIGN_TOKEN_ADMIN_BLOCKED_MESSAGE,
  decidePublicSignAccess,
  resolvePublicSignSessionLookup,
} from '@/lib/saleContractPublicVendorSignGuard';
import { persistPublicVendorAdminBlockedAudit } from '@/lib/saleContractVendorSignAuthServer';
import { formatCpfCnpj } from '@/lib/inputMasks';
import {
  createSaleContractHtmlPreviewResponse,
  createSaleContractPdfResponse,
} from '@/lib/saleContractPdfHttp';
import {
  logSaleSignPdfError,
  SALE_SIGN_PDF_DOWNLOAD_ERROR,
  shouldExposeSaleSignPdfError,
} from '@/lib/saleContractPdfErrors';
import {
  canPublicSaleSign,
  isSaleSignatureBlocked,
  processStatusBlocksIndividualParty,
  saleSignatureStatusLabel,
} from '@/lib/saleContractSignatureStatus';
import {
  isDueDateAmendmentSaleSignature,
  isTerminationSaleSignature,
} from '@/lib/saleContractSignatureDocumentType';
import {
  getSaleSignatureByToken,
  isSignatureExpired,
  loadSaleSignPageContext,
  loadSaleContractHtmlForSign,
  loadSaleContractPdfForSign,
  markSaleSignatureViewed,
  resolveClientIp,
  SaleContractSignatureError,
  signSaleContractElectronically,
} from '@/lib/saleContractSignatureService';
import {
  getPartyByPublicToken,
  listSignatureParties,
} from '@/lib/saleContractSignatureParties';
import { markPartyOrLegacyViewed } from '@/lib/saleContractSignaturePartyFlow';
import { saleSignaturePartyRoleLabel } from '@/lib/saleContractSignaturePartyTypes';
import { isEstrelaInternalCompanyVendorParty } from '@/lib/estrelaDoSulContractEsign';
import {
  computeAggregateSaleSignatureStatus,
  toPartyStatusSnapshots,
} from '@/lib/saleContractSignaturePartyStatus';
import {
  findAraguaiaEsignVendorByCpf,
  resolveSalePublicSignPrefillEmail,
} from '@/lib/araguaiaContractEsign';

export const runtime = 'nodejs';
export const maxDuration = 60;

function resolveQuadra(block: Record<string, unknown> | null): string {
  if (!block) return '—';
  return String(block.quadra || block.block_name || block.name || '—');
}

function resolveLote(
  block: Record<string, unknown> | null,
  contract: Record<string, unknown>,
): string {
  if (block) {
    return String(block.lot_number || block.lote || block.number || '—');
  }
  return String(contract.lot_number_snapshot || '—');
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ token: string }> },
) {
  const { client: supabaseAdmin, error: configError } = createServiceSupabase();
  if (!supabaseAdmin) {
    return NextResponse.json({ error: configError }, { status: 500 });
  }

  const { token } = await params;
  const url = new URL(request.url);
  const download = url.searchParams.get('download') === '1';
  const pdf = url.searchParams.get('pdf') === '1';

  let signature = await getSaleSignatureByToken(supabaseAdmin, token);
  if (!signature) {
    return NextResponse.json({ error: 'Link inválido ou expirado.' }, { status: 404 });
  }

  const tokenParty = await getPartyByPublicToken(supabaseAdmin, token);
  const tokenIsThisParty =
    Boolean(tokenParty) && tokenParty?.contract_signature_id === signature.id;

  if (
    !tokenIsThisParty &&
    isSignatureExpired(signature.expires_at) &&
    !isSaleSignatureBlocked(signature.signature_status)
  ) {
    if (signature.signature_status !== 'EXPIRED') {
      const { data } = await supabaseAdmin
        .from('contract_signatures')
        .update({
          signature_status: 'EXPIRED',
          updated_at: new Date().toISOString(),
        })
        .eq('id', signature.id)
        .select('*')
        .single();
      if (data) signature = data as typeof signature;
    }
  }

  const ctx = await loadSaleSignPageContext(supabaseAdmin, signature);
  const { contract, customer, block, project, company } = ctx;

  const publicParty = await getPartyByPublicToken(supabaseAdmin, token);
  if (publicParty && publicParty.contract_signature_id === signature.id) {
    const partiesForGuard = await listSignatureParties(
      supabaseAdmin,
      signature.id,
    );
    const contractModel = String(
      contract.sale_contract_model ||
        contract.contract_model ||
        project?.contract_model ||
        (company as Record<string, unknown> | null)?.contract_model ||
        '',
    );
    if (
      isEstrelaInternalCompanyVendorParty(publicParty, partiesForGuard, {
        contractModel,
        company: (company as Record<string, unknown>) || null,
      })
    ) {
      return NextResponse.json(
        { error: 'Link inválido ou expirado.' },
        { status: 404 },
      );
    }
  }

  if (pdf) {
    const contractNumber = String(contract.contract_number || '');
    try {
      if (isDueDateAmendmentSaleSignature(signature)) {
        const { loadDueDateAmendmentPdfForSign } = await import(
          '@/lib/saleDueDateAmendment/service'
        );
        const { pdf: pdfBytes, documentNumber } = await loadDueDateAmendmentPdfForSign(
          supabaseAdmin,
          signature,
        );
        return createSaleContractPdfResponse(
          pdfBytes,
          download ? 'attachment' : 'inline',
          documentNumber || contractNumber,
        );
      }
      if (isTerminationSaleSignature(signature)) {
        const { loadTerminationPdfForSign } = await import(
          '@/lib/termination-documents/signature'
        );
        const { pdf: pdfBytes, documentNumber } = await loadTerminationPdfForSign(
          supabaseAdmin,
          signature,
        );
        return createSaleContractPdfResponse(
          pdfBytes,
          download ? 'attachment' : 'inline',
          documentNumber || contractNumber,
        );
      }
      const { pdf: pdfBytes, contractNumber: resolvedNumber } =
        await loadSaleContractPdfForSign(
          supabaseAdmin,
          signature.contract_id,
          {
            signature,
            signContext: ctx,
          },
        );
      return createSaleContractPdfResponse(
        pdfBytes,
        download ? 'attachment' : 'inline',
        resolvedNumber || contractNumber,
      );
    } catch (err) {
      const detail = logSaleSignPdfError(
        {
          token: token.slice(0, 8),
          contract_id: signature.contract_id,
          contract_number: contractNumber,
          download,
        },
        err,
      );

      if (!download) {
        try {
          if (isDueDateAmendmentSaleSignature(signature)) {
            const { loadFrozenDueDateAmendmentHtmlForSignature } = await import(
              '@/lib/saleDueDateAmendment/service'
            );
            const frozen = await loadFrozenDueDateAmendmentHtmlForSignature(
              supabaseAdmin,
              signature,
            );
            return createSaleContractHtmlPreviewResponse(frozen.html, frozen.documentNumber);
          }
          if (isTerminationSaleSignature(signature)) {
            const { loadFrozenTerminationHtmlForSignature } = await import(
              '@/lib/termination-documents/signature'
            );
            const frozen = await loadFrozenTerminationHtmlForSignature(
              supabaseAdmin,
              signature,
            );
            return createSaleContractHtmlPreviewResponse(frozen.html, frozen.documentNumber);
          }
          const html = await loadSaleContractHtmlForSign(
            supabaseAdmin,
            signature.contract_id,
          );
          console.warn('[sale-sign-pdf] using HTML preview fallback', {
            token: token.slice(0, 8),
            contract_id: signature.contract_id,
          });
          return createSaleContractHtmlPreviewResponse(html, contractNumber);
        } catch (htmlErr) {
          logSaleSignPdfError(
            {
              token: token.slice(0, 8),
              contract_id: signature.contract_id,
              stage: 'html-preview-fallback',
            },
            htmlErr,
          );
        }
      }

      const message =
        err instanceof SaleContractSignatureError
          ? err.message
          : download
            ? SALE_SIGN_PDF_DOWNLOAD_ERROR
            : 'Falha ao gerar PDF do contrato.';

      return NextResponse.json(
        {
          error: message,
          ...(shouldExposeSaleSignPdfError() ? { detail: detail.message } : {}),
        },
        { status: download ? 503 : 502 },
      );
    }
  }

  const party = await getPartyByPublicToken(supabaseAdmin, token);
  let partyRole: string | null = null;
  let partyCanSign = false;
  let partyStatus: string = signature.signature_status;
  let signerDisplayName: string | null = null;
  let awaitingOtherBuyers = false;

  if (party && party.contract_signature_id === signature.id) {
    partyRole = party.role;
    signerDisplayName = party.signer_name;
    partyStatus = party.status;
    partyCanSign = canPublicSaleSign(party.status);

    if (String(party.status).toUpperCase() === 'PENDING') {
      const viewed = await markPartyOrLegacyViewed(supabaseAdmin, token, signature, {
        ipAddress: resolveClientIp(request),
        userAgent: request.headers.get('user-agent'),
      });
      signature = viewed.signature as typeof signature;
      if (viewed.party) {
        partyStatus = viewed.party.status;
        partyCanSign = canPublicSaleSign(viewed.party.status);
      }
    }

    const parties = await listSignatureParties(supabaseAdmin, signature.id);
    const aggregate = computeAggregateSaleSignatureStatus(
      toPartyStatusSnapshots(parties),
    );
    // Só quem JÁ assinou vê "aguardando demais". Abrir o link ≠ assinado.
    const thisPartySigned = String(partyStatus).toUpperCase() === 'SIGNED';
    awaitingOtherBuyers =
      thisPartySigned && aggregate === 'PARTIALLY_SIGNED';
  } else if (signature.signature_status === 'PENDING') {
    signature = await markSaleSignatureViewed(supabaseAdmin, signature, {
      ipAddress: resolveClientIp(request),
      userAgent: request.headers.get('user-agent'),
    });
  }

  const processBlocked = isSaleSignatureBlocked(signature.signature_status);
  const blocked = party
    ? ['SIGNED', 'CANCELLED', 'EXPIRED', 'ERROR'].includes(
        String(partyStatus).toUpperCase(),
      ) ||
      processStatusBlocksIndividualParty(signature.signature_status, {
        status: partyStatus,
        expires_at: party.expires_at,
      })
    : processBlocked;
  const buyerName =
    String(
      signerDisplayName ||
        customer?.name ||
        contract.signed_by_name ||
        '',
    ).trim() || null;

  const isTermination = isTerminationSaleSignature(signature);
  const isAmendment = isDueDateAmendmentSaleSignature(signature);
  let amendmentNumber: string | null = null;
  if (isAmendment) {
    const { data: amendmentRow } = await supabaseAdmin
      .from('sale_due_date_amendments')
      .select('document_number')
      .eq('signature_id', signature.id)
      .maybeSingle();
    amendmentNumber =
      String((amendmentRow as { document_number?: string } | null)?.document_number || '') ||
      null;
  }
  const roleLabel = partyRole
    ? partyRole === 'VENDOR' && isTermination
      ? 'Representante autorizado da vendedora'
      : partyRole === 'BUYER' && isTermination
        ? 'Comprador/desistente'
        : saleSignaturePartyRoleLabel(partyRole)
    : isTermination
      ? 'Comprador/desistente'
      : 'Comprador';

  const customerEmail =
    String(customer?.email || customer?.contact_email || '').trim() || null;
  const partyEmailRaw = String(party?.signer_email || '').trim() || null;
  const knownAraguaiaVendor = party
    ? findAraguaiaEsignVendorByCpf(party.signer_cpf)
    : null;
  // Aldenise (e demais VENDOR com e-mail NULL no cadastro): nunca expor e-mail alheio.
  const partyEmailForPrefill =
    knownAraguaiaVendor && knownAraguaiaVendor.email === null
      ? null
      : partyEmailRaw;
  const prefillEmail = resolveSalePublicSignPrefillEmail({
    partyRole,
    partyEmail: partyEmailForPrefill,
    customerEmail,
  });
  const partyPhone = String(party?.signer_phone || '').trim() || null;
  const emailOptional =
    partyRole === 'VENDOR' && Boolean(partyPhone) && !prefillEmail;
  const isWitnessParty =
    partyRole === 'WITNESS_1' || partyRole === 'WITNESS_2';

  return NextResponse.json({
    success: true,
    documentKind: isAmendment
      ? 'ADITIVO_VENCIMENTOS'
      : isTermination
        ? 'TERMO'
        : 'CONTRATO_VENDA',
    documentTitle: isAmendment
      ? 'Termo Aditivo de Alteração de Vencimentos'
      : isTermination
        ? 'Termo de Desistência, Rescisão Contratual e Acerto Financeiro'
        : 'Contrato de Compra e Venda',
    documentNumber: amendmentNumber,
    contract: {
      id: contract.id,
      number: contract.contract_number,
      status: contract.status,
    },
    company: company
      ? {
          id: company.id,
          name: company.fantasy_name || company.name,
          cnpj: company.cnpj,
        }
      : null,
    lot: {
      quadra: resolveQuadra(block),
      lote: resolveLote(block, contract),
      project:
        String(
          project?.name ||
            contract.project_name_snapshot ||
            '—',
        ),
    },
    buyer: {
      name: isWitnessParty ? null : buyerName,
      document: isWitnessParty
        ? null
        : party?.signer_cpf ||
          customer?.document ||
          customer?.cpf ||
          null,
      email: isWitnessParty ? null : prefillEmail,
    },
    party: partyRole
      ? {
          role: partyRole,
          roleLabel,
          status: partyStatus,
          statusLabel: saleSignatureStatusLabel(
            partyRole === 'SPOUSE' || partyRole === 'BUYER'
              ? partyStatus === 'SIGNED'
                ? 'CLIENT_SIGNED'
                : partyStatus
              : partyStatus,
          ),
          phone: partyPhone,
          email: isWitnessParty ? null : partyEmailForPrefill,
          emailOptional: isWitnessParty ? false : emailOptional,
          identityBlank: isWitnessParty && !party?.signer_name,
          requiresPhone: isWitnessParty,
        }
      : null,
    signature: {
      status: signature.signature_status,
      statusLabel: saleSignatureStatusLabel(signature.signature_status),
      expiresAt: party?.expires_at || signature.expires_at,
      // Multi-party: nunca herdar signed_at/signer do processo (outro participante).
      signedAt: party
        ? party.signed_at
        : signature.signed_at || null,
      signerName: party
        ? party.signer_name
        : signature.signer_name || null,
      signerDocument: party
        ? party.signer_cpf
          ? formatCpfCnpj(String(party.signer_cpf))
          : null
        : signature.signer_document
          ? formatCpfCnpj(String(signature.signer_document))
          : null,
      blocked,
      canSign: party
        ? partyCanSign && !blocked
        : canPublicSaleSign(signature.signature_status),
      awaitingVendor: signature.signature_status === 'CLIENT_SIGNED',
      awaitingOtherBuyers,
      partyStatus: party ? partyStatus : null,
      partyRole: partyRole,
      title:
        partyRole === 'SPOUSE'
          ? 'Assinatura do cônjuge anuente'
          : partyRole === 'WITNESS_1'
            ? 'Assinatura da Testemunha 1'
            : partyRole === 'WITNESS_2'
              ? 'Assinatura da Testemunha 2'
              : partyRole === 'VENDOR'
                ? isTermination
                  ? 'Assinatura do representante autorizado da vendedora'
                  : 'Assinatura do promitente vendedor'
                : isTermination
                  ? 'Assinatura do comprador/desistente'
                  : 'Assinatura do comprador',
    },
    pdfUrl: `/api/sign/sale/${encodeURIComponent(token)}?pdf=1`,
    pdfDownloadUrl: `/api/sign/sale/${encodeURIComponent(token)}?pdf=1&download=1`,
  });
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ token: string }> },
) {
  const { client: supabaseAdmin, error: configError } = createServiceSupabase();
  if (!supabaseAdmin) {
    return NextResponse.json({ error: configError }, { status: 500 });
  }

  const { token } = await params;
  const party = await getPartyByPublicToken(supabaseAdmin, token);
  const signatureForGuard = await getSaleSignatureByToken(supabaseAdmin, token);
  const tenantId = String(
    signatureForGuard?.tenant_id || party?.company_id || '',
  ).trim();
  const session = await resolvePublicSignSessionLookup({
    getAuthUser: () => getRequestAuthUser(request),
    resolveProfile: async (userId) => {
      const { data, error } = await supabaseAdmin
        .from('users')
        .select(CALLER_PROFILE_SELECT)
        .eq('id', userId)
        .maybeSingle();
      if (error) {
        throw new Error(error.message);
      }
      return data;
    },
  });
  const decision = decidePublicSignAccess({
    partyRole: party?.role || null,
    contractTenantId: tenantId,
    session,
  });
  if (decision.block) {
    if (decision.reason === 'evaluation_error') {
      console.warn('[public-sign] sessão administrativa não avaliada');
    }
    await persistPublicVendorAdminBlockedAudit(supabaseAdmin, {
      tenantId,
      contractId: String(party?.contract_id || signatureForGuard?.contract_id || ''),
      partyId: String(party?.id || signatureForGuard?.id || ''),
      requestedBy: decision.requestedBy,
    });
    return NextResponse.json(
      { ok: false, error: PUBLIC_SIGN_TOKEN_ADMIN_BLOCKED_MESSAGE },
      { status: 403 },
    );
  }

  const body = await request.json().catch(() => ({}));

  try {
    const result = await signSaleContractElectronically(supabaseAdmin, token, {
      signerName: String(body.signerName || ''),
      signerDocument: String(body.signerDocument || ''),
      signerEmail: String(body.signerEmail || ''),
      signerPhone: body.signerPhone != null ? String(body.signerPhone) : null,
      ipAddress: resolveClientIp(request),
      userAgent: request.headers.get('user-agent'),
    });

    return NextResponse.json({
      success: true,
      signature: result.signature,
      awaitingVendor:
        result.awaitingVendor ??
        result.signature.signature_status === 'CLIENT_SIGNED',
      awaitingOtherBuyers: result.awaitingOtherBuyers ?? false,
      partyRole: result.partyRole || null,
    });
  } catch (err) {
    const message =
      err instanceof SaleContractSignatureError
        ? err.message
        : err instanceof Error
          ? err.message
          : 'Falha ao assinar contrato.';
    const status =
      err instanceof SaleContractSignatureError && err.step === 'validation' ? 400 : 500;
    console.error('SALE_CONTRACT_SIGN_ERROR', { token: token.slice(0, 8), message });
    return NextResponse.json({ error: message }, { status });
  }
}
