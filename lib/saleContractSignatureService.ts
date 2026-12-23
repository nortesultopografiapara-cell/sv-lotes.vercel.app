/**
 * Assinatura eletrônica de contratos de compra e venda — token, envio, visualização e registro.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { buildContractViewHtml } from '@/lib/buildContractViewHtml';
import {
  readStoredContractHtml,
  resolveStoredContractHtmlMeta,
  parseMissingContractColumn,
} from '@/lib/contractRegeneration';
import {
  contractHtmlLooksLikeFullBody,
  logContractHtmlGlobal,
} from '@/lib/contractHtmlGlobal';
import { onlyDigits } from '@/lib/inputMasks';
import { readBuyerRepresentatives } from '@/lib/buyerLegalEntity';
import {
  isValidSignerEmail,
  normalizeSignerEmail,
} from '@/lib/saleContractEmailValidation';
import {
  buildSignatureHashPayload,
  computeSignatureHash,
} from '@/lib/saasContractSignaturePdf';
import {
  canceledOriginalContractBlocksSignature,
  excludeTerminationSignatures,
  isTerminationSaleSignature,
} from '@/lib/saleContractSignatureDocumentType';
import {
  assertOriginalContractAllowsElectronicSignature,
  assertTerminationInstrumentReadyToSign,
} from '@/lib/termination-documents/signatureGate';
import {
  generateSignatureToken,
  isSignatureExpired,
  resolveClientIp,
  signatureExpiresAt,
} from '@/lib/saasContractSignatureService';
import { buildSignatureVerifyUrl } from '@/lib/signatureVerifyUrls';
import {
  canVendorSignSaleContract,
  isSaleLegacyAutoSigned,
  shouldIssueSaleCertificate,
} from '@/lib/saleContractBilateralSignature';
import {
  enrichClientEvidenceForSign,
  enrichVendorEvidenceForSign,
  readClientEvidenceFromRow,
  readVendorEvidenceFromRow,
} from '@/lib/signatureEvidence';
import { logSignatureEvent } from '@/lib/signatureEventService';
import { buildSaleSignUrl } from '@/lib/saleContractUrls';
import type { SaleSignatureStatus } from '@/lib/saleContractSignatureStatus';
import {
  canPublicSaleSign,
  isSaleSignatureBlocked,
  processStatusBlocksIndividualParty,
} from '@/lib/saleContractSignatureStatus';
import {
  assertSaleSignaturePartiesReadyBeforeSend,
  createSignaturePartiesAfterSend,
  assertVendorCanSignWithParties,
  ensureLegalEntityBuyerProcessEvidence,
  markVendorPartySigned,
  signPartyElectronically,
  markPartyOrLegacyViewed,
  syncAggregateSignatureStatus,
} from '@/lib/saleContractSignaturePartyFlow';
import {
  getPartyByPublicToken,
  listSignatureParties,
  toPublicPartyViews,
} from '@/lib/saleContractSignatureParties';
import {
  applyElectronicSignatureStampsToContractHtml,
  buildElectronicStampsFromSignatureParties,
} from '@/lib/saleContractSignaturePartySlots';
import {
  SALE_SIGNATURE_COMPLETION_IN_PROGRESS_MESSAGE,
  SaleContractSignatureError,
} from '@/lib/saleContractSignatureErrors';
import {
  assertContractVersionAcceptsSignature,
  assertSignatureContentUnchanged,
  claimSignatureCompletion,
  CONTENT_CHANGED_AFTER_SEND_MESSAGE,
  freezeSignatureDocument,
  loadSignatureDocument,
  loadSignedArtifactBySignature,
  releaseSignatureCompletionWithError,
  sha256Hex,
  SIGNED_DOCUMENTS_BUCKET,
  storeFinalSignedPdf,
  type SignedArtifactRow,
} from '@/lib/saleContractSignedDocument';

export { SaleContractSignatureError } from '@/lib/saleContractSignatureErrors';
export { resolveClientIp, isSignatureExpired };

/** Select enxuto — evita transferir HTML gigante mais de uma vez no envio para assinatura. */
export const CONTRACT_SIGNATURE_ACCESS_SELECT = [
  'id',
  'contract_number',
  'tenant_id',
  'company_id',
  'customer_id',
  'sale_id',
  'status',
  'signature_status',
  'needs_regenerar',
  'version',
  // contracts só possui estas colunas de HTML; listar outras derruba o select.
  'generated_html',
  'html_content',
].join(', ');

export function logSignatureFinal(
  step: string,
  extra?: Record<string, unknown>,
): void {
  console.log('[contracts/signature-final]', step, extra ?? {});
}

async function loadContractRowForSignatureSend(
  supabaseAdmin: SupabaseClient,
  contractId: string,
): Promise<Record<string, unknown>> {
  const { data, error } = await supabaseAdmin
    .from('contracts')
    .select(CONTRACT_SIGNATURE_ACCESS_SELECT)
    .eq('id', contractId)
    .single();

  if (error || !data) {
    throw new SaleContractSignatureError('Contrato não encontrado.');
  }

  const row = data as Record<string, unknown>;
  if (!row.tenant_id && row.company_id) {
    row.tenant_id = row.company_id;
  }
  return row;
}

async function insertSaleSignatureRowWithFallback(
  supabaseAdmin: SupabaseClient,
  payload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  let cleaned: Record<string, unknown> = { ...payload };

  for (let attempt = 0; attempt < 15; attempt++) {
    const { data, error } = await supabaseAdmin
      .from('contract_signatures')
      .insert(cleaned)
      .select('*')
      .single();

    if (!error && data) {
      return data as Record<string, unknown>;
    }

    const missingCol = parseMissingContractColumn(error?.message);
    if (missingCol && missingCol in cleaned) {
      const { [missingCol]: _removed, ...rest } = cleaned;
      cleaned = rest;
      logSignatureFinal('insert_retry_without_column', { column: missingCol });
      continue;
    }

    throw new SaleContractSignatureError(
      `Falha ao registrar envio para assinatura: ${error?.message || 'sem retorno'}`,
      'db_save',
    );
  }

  throw new SaleContractSignatureError(
    'Falha ao registrar envio para assinatura após tentativas de compatibilidade.',
    'db_save',
  );
}

function scheduleSignaturePostInsertWork(
  supabaseAdmin: SupabaseClient,
  contractId: string,
  signature: ContractSignatureRow,
  token: string,
  now: string,
): void {
  void (async () => {
    try {
      await logSignatureEvent(supabaseAdmin, {
        signatureToken: token,
        signatureSource: 'SALE',
        signatureRecordId: String(signature.id),
        eventType: 'LINK_CREATED',
        eventDescription: 'Link de assinatura criado para contrato de venda.',
        occurredAt: now,
      });
      await mirrorSignatureToContract(supabaseAdmin, contractId, signature, {
        signature_sent_at: now,
        signature_viewed_at: null,
        signed_at: null,
        signed_by_name: null,
        signed_by_cpf: null,
        signed_ip: null,
        signed_user_agent: null,
      });
    } catch (err) {
      logSignatureFinal('post_insert_async_error', {
        contractId,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  })();
}

async function recordSaleContractSignatureAudit(
  supabaseAdmin: SupabaseClient,
  params: {
    tenantId: string;
    contractId: string;
    contractNumber: string;
    signerName: string;
    signerDocument: string;
    signerEmail: string;
    ipAddress?: string | null;
    userAgent?: string | null;
    signedAt: string;
    token: string;
  },
): Promise<void> {
  const description = [
    `Contrato ${params.contractNumber}`,
    params.signerName,
    params.signerEmail,
    params.signerDocument ? `CPF ${params.signerDocument}` : null,
    params.ipAddress ? `IP ${params.ipAddress}` : null,
    params.userAgent ? `UA ${params.userAgent.slice(0, 120)}` : null,
    `token ${params.token.slice(0, 8)}…`,
    params.signedAt,
  ]
    .filter(Boolean)
    .join(' | ');

  const { error } = await supabaseAdmin.from('audit_logs').insert({
    tenant_id: params.tenantId,
    company_id: params.tenantId,
    user_id: null,
    action: 'CONTRACT_SIGNED_ELECTRONICALLY',
    module: 'CONTRACTS',
    reference_id: params.contractId,
    description,
  });

  if (error) {
    console.warn('[SALE_CONTRACT_SIGN] audit log', error.message);
  }
}

export type ContractSignatureRow = {
  id: string;
  contract_id: string;
  tenant_id: string;
  customer_id: string | null;
  signer_name: string | null;
  signer_email: string | null;
  signer_document: string | null;
  signature_status: SaleSignatureStatus;
  signature_token: string;
  signature_url: string;
  ip_address: string | null;
  user_agent: string | null;
  viewed_at: string | null;
  signed_at: string | null;
  expires_at: string;
  signature_hash: string | null;
  signer_phone?: string | null;
  signer_browser?: string | null;
  signer_os?: string | null;
  signer_device?: string | null;
  signer_ip_city?: string | null;
  signer_ip_region?: string | null;
  signer_ip_country?: string | null;
  signed_at_iso?: string | null;
  signature_event_id?: string | null;
  signed_document_type?: string | null;
  validation_public_url?: string | null;
  certificate_status?: string | null;
  vendor_signer_name?: string | null;
  vendor_signer_email?: string | null;
  vendor_signer_document?: string | null;
  vendor_signer_role?: string | null;
  vendor_signed_at?: string | null;
  vendor_signature_hash?: string | null;
  vendor_ip_address?: string | null;
  vendor_user_agent?: string | null;
  vendor_phone?: string | null;
  vendor_browser?: string | null;
  vendor_os?: string | null;
  vendor_device?: string | null;
  vendor_ip_city?: string | null;
  vendor_ip_region?: string | null;
  vendor_ip_country?: string | null;
  vendor_signed_at_iso?: string | null;
  vendor_signature_event_id?: string | null;
  /** Conteúdo congelado no envio (contract_signature_documents). */
  document_id?: string | null;
  document_html_sha256?: string | null;
  created_at: string;
  updated_at: string;
};

export type SignatureHistoryEvent = {
  at: string;
  event: string;
  user: string;
  ip: string | null;
  details?: string | null;
};

export async function getSaleSignatureByToken(
  supabaseAdmin: SupabaseClient,
  token: string,
): Promise<ContractSignatureRow | null> {
  const { data, error } = await supabaseAdmin
    .from('contract_signatures')
    .select('*')
    .eq('signature_token', token)
    .maybeSingle();

  if (!error && data) {
    return data as ContractSignatureRow;
  }

  // Token de participante (cônjuge) — lookup por hash em parties.
  const party = await getPartyByPublicToken(supabaseAdmin, token);
  if (!party) return null;

  const { data: byParty, error: partyErr } = await supabaseAdmin
    .from('contract_signatures')
    .select('*')
    .eq('id', party.contract_signature_id)
    .maybeSingle();

  if (partyErr || !byParty) return null;
  return byParty as ContractSignatureRow;
}

export async function listSaleContractSignatures(
  supabaseAdmin: SupabaseClient,
  contractId: string,
): Promise<ContractSignatureRow[]> {
  const { data, error } = await supabaseAdmin
    .from('contract_signatures')
    .select('*')
    .eq('contract_id', contractId)
    .order('created_at', { ascending: false });

  if (error) {
    console.warn('[SALE_CONTRACT_SIGN] list', error.message);
    return [];
  }
  return excludeTerminationSignatures((data || []) as ContractSignatureRow[]);
}

export function buildSaleSignatureHistory(
  signature: ContractSignatureRow,
): SignatureHistoryEvent[] {
  const events: SignatureHistoryEvent[] = [];

  events.push({
    at: signature.created_at,
    event: 'Link enviado',
    user: 'Sistema',
    ip: null,
  });

  if (signature.viewed_at) {
    events.push({
      at: signature.viewed_at,
      event: 'Comprador visualizou',
      user: signature.signer_name || 'Comprador',
      ip: signature.ip_address,
    });
  }

  if (signature.signed_at) {
    events.push({
      at: signature.signed_at,
      event: 'Comprador assinou',
      user: signature.signer_name || 'Comprador',
      ip: signature.ip_address,
      details: [
        signature.signer_document ? `CPF ${signature.signer_document}` : null,
        signature.signer_email ? `E-mail ${signature.signer_email}` : null,
        signature.signature_token ? `Token ${signature.signature_token.slice(0, 8)}…` : null,
      ]
        .filter(Boolean)
        .join(' · '),
    });
  }

  if (signature.vendor_signed_at) {
    events.push({
      at: signature.vendor_signed_at,
      event: 'Vendedor assinou',
      user: signature.vendor_signer_name || 'PROMITENTE VENDEDOR',
      ip: signature.vendor_ip_address,
      details: [
        signature.vendor_signer_document
          ? `Doc. ${signature.vendor_signer_document}`
          : null,
        signature.vendor_signer_email ? `E-mail ${signature.vendor_signer_email}` : null,
      ]
        .filter(Boolean)
        .join(' · '),
    });
  }

  if (
    signature.signature_status === 'SIGNED' &&
    shouldIssueSaleCertificate(signature.signature_status, signature.vendor_signed_at)
  ) {
    events.push({
      at: signature.vendor_signed_at || signature.signed_at || signature.updated_at,
      event: 'Certificado emitido',
      user: 'Sistema',
      ip: null,
      details: 'Certificado digital bilateral anexado ao PDF',
    });
  }

  if (signature.signature_status === 'EXPIRED') {
    events.push({
      at: signature.expires_at,
      event: 'Expirado',
      user: 'Sistema',
      ip: null,
      details: 'Link de assinatura expirado',
    });
  }

  if (signature.signature_status === 'CANCELLED') {
    events.push({
      at: signature.updated_at,
      event: 'Cancelado',
      user: 'Sistema',
      ip: null,
    });
  }

  return events.sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime());
}

async function mirrorSignatureToContract(
  supabaseAdmin: SupabaseClient,
  contractId: string,
  signature: ContractSignatureRow,
  extra?: Partial<Record<string, unknown>>,
): Promise<void> {
  if (isTerminationSaleSignature(signature)) return;
  const patch: Record<string, unknown> = {
    signature_token: signature.signature_token,
    signature_status: signature.signature_status,
    signature_expires_at: signature.expires_at,
    ...extra,
  };

  if (signature.created_at) patch.signature_sent_at = signature.created_at;
  if (signature.viewed_at) patch.signature_viewed_at = signature.viewed_at;
  if (signature.signed_at) {
    patch.signed_at = signature.signed_at;
    patch.signed_by_name = signature.signer_name;
    patch.signed_by_cpf = signature.signer_document;
    patch.signed_ip = signature.ip_address;
    patch.signed_user_agent = signature.user_agent;
  }

  const { error } = await supabaseAdmin
    .from('contracts')
    .update(patch)
    .eq('id', contractId);

  if (error) {
    console.warn('[SALE_CONTRACT_SIGN] mirror contract', error.message);
  }
}

export async function cancelOpenSaleSignatures(
  supabaseAdmin: SupabaseClient,
  contractId: string,
): Promise<void> {
  const { data: openRows } = await supabaseAdmin
    .from('contract_signatures')
    .select('id, signed_document_type')
    .eq('contract_id', contractId)
    .in('signature_status', ['PENDING', 'VIEWED']);

  const saleContractOpen = excludeTerminationSignatures(openRows || []);
  const ids = saleContractOpen.map((row) => String(row.id));
  if (ids.length === 0) return;

  const { error } = await supabaseAdmin
    .from('contract_signatures')
    .update({
      signature_status: 'CANCELLED',
      updated_at: new Date().toISOString(),
    })
    .in('id', ids);

  if (error) {
    console.warn('[SALE_CONTRACT_SIGN] cancel open', error.message);
  }
  if (ids.length > 0) {
    const now = new Date().toISOString();
    await supabaseAdmin
      .from('contract_signature_parties')
      .update({
        status: 'CANCELLED',
        cancelled_at: now,
        updated_at: now,
      })
      .in('contract_signature_id', ids)
      .in('status', ['PENDING', 'VIEWED']);
  }
}

function assertContractEligibleForSignature(
  contract: Record<string, unknown>,
): void {
  const status = String(contract.status || '').toLowerCase();
  if (['cancelado', 'cancelled', 'canceled', 'superseded'].includes(status)) {
    throw new SaleContractSignatureError(
      'Contrato cancelado ou substituído. Não é possível enviar para assinatura.',
    );
  }
  if (['assinado', 'signed'].includes(status)) {
    throw new SaleContractSignatureError('Este contrato já está assinado.');
  }
  if (['client_signed'].includes(status)) {
    throw new SaleContractSignatureError(
      'Aguardando assinatura do vendedor. Não é possível reenviar até concluir a assinatura bilateral.',
    );
  }
  if (contract.needs_regenerar === true) {
    throw new SaleContractSignatureError(
      'O contrato está desatualizado após alteração financeira. Regenerar o documento antes de enviar para assinatura.',
    );
  }
  if (!readStoredContractHtml(contract)) {
    throw new SaleContractSignatureError(
      'O contrato não possui conteúdo gerado. Regenerar o contrato antes de enviar.',
    );
  }
}

export async function sendSaleContractForSignature(
  supabaseAdmin: SupabaseClient,
  contractId: string,
  preloadedContract?: Record<string, unknown> | null,
): Promise<{
  signature: ContractSignatureRow;
  signUrl: string;
  spouseSignUrl: string | null;
  parties: Awaited<ReturnType<typeof listSignatureParties>>;
}> {
  const startedAt = Date.now();
  const mark = (step: string, extra?: Record<string, unknown>) => {
    logSignatureFinal(step, {
      ms: Date.now() - startedAt,
      contractId,
      ...extra,
    });
  };

  mark('load_contract_start');
  const contractRow =
    preloadedContract && typeof preloadedContract === 'object'
      ? preloadedContract
      : await loadContractRowForSignatureSend(supabaseAdmin, contractId);

  const resolvedId = String(contractRow.id || contractId);
  const storedMeta = resolveStoredContractHtmlMeta(contractRow);
  const storedHtml = storedMeta.html;

  mark('contract_loaded', {
    resolvedId,
    company_id: contractRow.company_id,
    tenant_id: contractRow.tenant_id || contractRow.company_id,
    sale_id: contractRow.sale_id,
    htmlColumn: storedMeta.column,
    htmlLength: storedMeta.length,
    hasBody: storedHtml ? contractHtmlLooksLikeFullBody(storedHtml) : false,
  });

  assertContractEligibleForSignature(contractRow);

  const revisionService = await import('@/lib/saleContractRevision/service');
  let contractRevision: Awaited<ReturnType<typeof revisionService.assertContractRevisionSendAllowed>> = null;
  try {
    contractRevision = await revisionService.assertContractRevisionSendAllowed(supabaseAdmin, contractRow);
  } catch (revisionErr) {
    if (revisionErr instanceof revisionService.ContractRevisionError) {
      throw new SaleContractSignatureError(revisionErr.message);
    }
    throw revisionErr;
  }

  const tenantId = String(contractRow.tenant_id || contractRow.company_id || '');
  if (!tenantId) {
    throw new SaleContractSignatureError('Contrato sem tenant vinculado.');
  }

  const storedHtmlForLf = String(
    resolveStoredContractHtmlMeta(contractRow).html || '',
  );
  if (storedHtmlForLf) {
    const { isLfEstrelaCustomHtml } = await import('@/lib/lfEstrelaPrintCss');
    if (isLfEstrelaCustomHtml(storedHtmlForLf)) {
      const { loadLfEstrelaPhysicalPdfBytes, LF_ESTRELA_PHYSICAL_BASE_MISSING_MESSAGE } =
        await import('@/lib/lfEstrelaSignedPdf');
      const physical = await loadLfEstrelaPhysicalPdfBytes({
        supabaseAdmin,
        tenantId,
        contractNumber: String(contractRow.contract_number || resolvedId),
        contractId: resolvedId,
        saleId: String(contractRow.sale_id || '').trim() || null,
      });
      if (!physical) {
        throw new SaleContractSignatureError(LF_ESTRELA_PHYSICAL_BASE_MISSING_MESSAGE);
      }
    }
  }

  mark('validate_signature_parties');
  await assertSaleSignaturePartiesReadyBeforeSend(supabaseAdmin, contractRow);

  mark('cancel_open_signatures');
  await cancelOpenSaleSignatures(supabaseAdmin, resolvedId);

  mark('create_token');
  const token = generateSignatureToken();
  const signUrl = buildSaleSignUrl(token);
  const validationUrl = buildSignatureVerifyUrl(token);
  const now = new Date().toISOString();
  const expiresAt = signatureExpiresAt();

  mark('insert_signature');
  const signature = (await insertSaleSignatureRowWithFallback(supabaseAdmin, {
    contract_id: resolvedId,
    tenant_id: tenantId,
    customer_id: (contractRow.customer_id as string) || null,
    signature_status: 'PENDING',
    signature_token: token,
    signature_url: signUrl,
    validation_public_url: validationUrl,
    signed_document_type: 'CONTRATO_VENDA',
    expires_at: expiresAt,
    created_at: now,
    updated_at: now,
  })) as ContractSignatureRow;

  scheduleSignaturePostInsertWork(
    supabaseAdmin,
    resolvedId,
    signature,
    token,
    now,
  );

  mark('create_parties');
  let spouseSignUrl: string | null = null;
  let parties: Awaited<ReturnType<typeof listSignatureParties>> = [];
  try {
    mark('freeze_document');
    const frozen = await freezeSignatureDocument(supabaseAdmin, {
      contractRow: { ...contractRow, id: resolvedId, tenant_id: tenantId },
      signatureId: String(signature.id),
      html: storedHtml || '',
    });
    signature.document_id = frozen.id;
    signature.document_html_sha256 = frozen.html_sha256;

    const partyResult = await createSignaturePartiesAfterSend(supabaseAdmin, {
      signature,
      contractRow,
      buyerToken: token,
      expiresAt,
    });
    spouseSignUrl = partyResult.spouseSignUrl;
    parties = partyResult.parties;
    if (contractRevision) {
      await revisionService.markContractRevisionSent(supabaseAdmin, contractRevision, {
        signatureId: String(signature.id),
        parties,
      });
    }
  } catch (partyErr) {
    // Rollback do processo se o congelamento ou a criação de parties falhar
    const rollbackAt = new Date().toISOString();
    await supabaseAdmin
      .from('contract_signatures')
      .update({
        signature_status: 'CANCELLED',
        updated_at: rollbackAt,
      })
      .eq('id', signature.id);
    await supabaseAdmin
      .from('contract_signature_parties')
      .update({ status: 'CANCELLED', cancelled_at: rollbackAt, updated_at: rollbackAt })
      .eq('contract_signature_id', signature.id)
      .in('status', ['PENDING', 'VIEWED']);
    if (partyErr instanceof revisionService.ContractRevisionError) {
      throw new SaleContractSignatureError(partyErr.message);
    }
    throw partyErr;
  }

  mark('response', {
    hasSignUrl: Boolean(signUrl),
    signUrlPreview: signUrl ? `${signUrl.slice(0, 48)}…` : null,
    hasSpouseLink: Boolean(spouseSignUrl),
    partyCount: parties.length,
  });

  return {
    signature,
    signUrl,
    spouseSignUrl,
    parties,
  };
}

export async function markSaleSignatureViewed(
  supabaseAdmin: SupabaseClient,
  signature: ContractSignatureRow,
  meta: { ipAddress?: string | null; userAgent?: string | null },
): Promise<ContractSignatureRow> {
  if (isSaleSignatureBlocked(signature.signature_status)) return signature;
  if (signature.signature_status === 'CANCELLED') return signature;

  if (isSignatureExpired(signature.expires_at)) {
    const { data } = await supabaseAdmin
      .from('contract_signatures')
      .update({
        signature_status: 'EXPIRED',
        updated_at: new Date().toISOString(),
      })
      .eq('id', signature.id)
      .select('*')
      .single();
    if (data) {
      await mirrorSignatureToContract(supabaseAdmin, signature.contract_id, data as ContractSignatureRow);
      return data as ContractSignatureRow;
    }
    return signature;
  }

  if (signature.signature_status !== 'PENDING') return signature;

  const now = new Date().toISOString();
  const { data, error } = await supabaseAdmin
    .from('contract_signatures')
    .update({
      signature_status: 'VIEWED',
      viewed_at: now,
      ip_address: meta.ipAddress || signature.ip_address,
      user_agent: meta.userAgent || signature.user_agent,
      updated_at: now,
    })
    .eq('id', signature.id)
    .select('*')
    .single();

  if (error || !data) return signature;

  await mirrorSignatureToContract(supabaseAdmin, signature.contract_id, data as ContractSignatureRow, {
    signature_viewed_at: now,
  });

  await logSignatureEvent(supabaseAdmin, {
    signatureToken: signature.signature_token,
    signatureSource: 'SALE',
    signatureRecordId: signature.id,
    eventType: 'DOCUMENT_VIEWED',
    personName: signature.signer_name,
    ipAddress: meta.ipAddress || undefined,
    userAgent: meta.userAgent || undefined,
    eventDescription: 'Comprador visualizou o contrato para assinatura.',
    occurredAt: now,
  });

  return data as ContractSignatureRow;
}

export type SignSaleContractInput = {
  signerName: string;
  signerDocument: string;
  signerEmail: string;
  /** Obrigatório para WITNESS_* (identidade no link público). */
  signerPhone?: string | null;
  ipAddress?: string | null;
  userAgent?: string | null;
};

export async function signSaleContractElectronically(
  supabaseAdmin: SupabaseClient,
  token: string,
  input: SignSaleContractInput,
): Promise<{
  signature: ContractSignatureRow;
  awaitingVendor?: boolean;
  awaitingOtherBuyers?: boolean;
  partyRole?: string | null;
  documentStatus?: SaleSignatureDocumentStatus;
  documentMessage?: string | null;
}> {
  const signature = await getSaleSignatureByToken(supabaseAdmin, token);
  if (!signature) {
    throw new SaleContractSignatureError('Link de assinatura inválido.');
  }

  const party = await getPartyByPublicToken(supabaseAdmin, token);
  if (party && party.contract_signature_id === signature.id) {
    const processStatus = String(signature.signature_status || '').toUpperCase();
    if (processStatusBlocksIndividualParty(processStatus, party)) {
      throw new SaleContractSignatureError(
        processStatus === 'SIGNED'
          ? 'Este contrato já foi assinado. O link está bloqueado.'
          : 'O link de assinatura não está mais disponível.',
      );
    }

    const result = await signPartyElectronically(
      supabaseAdmin,
      token,
      signature,
      input,
    );

    let documentStatus: SaleSignatureDocumentStatus | undefined;
    let documentMessage: string | null = null;
    if (result.aggregate === 'SIGNED') {
      try {
        const completion = await completeSaleContractSignature(
          supabaseAdmin,
          result.signature as ContractSignatureRow,
          { trigger: 'SIGNING_ACT' },
        );
        documentStatus = completion.documentStatus;
        documentMessage = completion.documentStatus === 'COMPLETED' ? null : completion.message || null;
      } catch (pdfErr) {
        documentStatus = 'FAILED';
        documentMessage = pdfErr instanceof Error ? pdfErr.message : String(pdfErr);
        console.error('[SALE_CONTRACT_SIGN] finalize_pdf_after_parties_failed', {
          message: documentMessage,
          signatureId: String(result.signature.id || '').slice(0, 8),
        });
      }
      if (documentStatus !== 'COMPLETED') {
        documentMessage = SIGNED_DOCUMENT_PENDING_MESSAGE;
      }
    }

    return {
      signature: result.signature as ContractSignatureRow,
      awaitingVendor: result.awaitingVendor,
      awaitingOtherBuyers: result.awaitingOtherBuyers,
      partyRole: result.party.role,
      documentStatus,
      documentMessage,
    };
  }

  if (isSaleSignatureBlocked(signature.signature_status)) {
    const msg =
      signature.signature_status === 'SIGNED'
        ? 'Este contrato já foi assinado. O link está bloqueado.'
        : signature.signature_status === 'CLIENT_SIGNED'
          ? 'Você já assinou este contrato. Aguardando assinatura do vendedor.'
          : signature.signature_status === 'PARTIALLY_SIGNED'
            ? 'Assinatura parcial em andamento. Utilize o link individual do participante.'
          : signature.signature_status === 'CANCELLED'
            ? 'Esta solicitação de assinatura foi cancelada.'
            : 'O link de assinatura não está mais disponível.';
    throw new SaleContractSignatureError(msg);
  }

  if (!canPublicSaleSign(signature.signature_status)) {
    throw new SaleContractSignatureError('O link de assinatura não está disponível para assinatura.');
  }

  if (isSignatureExpired(signature.expires_at)) {
    await supabaseAdmin
      .from('contract_signatures')
      .update({
        signature_status: 'EXPIRED',
        updated_at: new Date().toISOString(),
      })
      .eq('id', signature.id);
    throw new SaleContractSignatureError('O link de assinatura expirou.');
  }

  const signerName = String(input.signerName || '').trim();
  const signerDocument = onlyDigits(input.signerDocument);
  const signerEmail = normalizeSignerEmail(input.signerEmail);

  if (!signerName || signerDocument.length < 11) {
    throw new SaleContractSignatureError('Informe nome completo e CPF válidos para assinar.');
  }
  if (!isValidSignerEmail(signerEmail)) {
    throw new SaleContractSignatureError('Informe um e-mail válido para assinar.');
  }

  const { data: contract, error: contractErr } = await supabaseAdmin
    .from('contracts')
    .select('*')
    .eq('id', signature.contract_id)
    .single();

  if (contractErr || !contract) {
    throw new SaleContractSignatureError('Contrato não encontrado.');
  }

  const contractRow = contract as Record<string, unknown>;
  const tenantId = String(contractRow.tenant_id || contractRow.company_id || '');
  const contractStatus = String(contractRow.status || '').toLowerCase();
  await assertOriginalContractAllowsElectronicSignature(
    supabaseAdmin,
    signature,
    contractStatus,
  );
  if (
    !isTerminationSaleSignature(signature) &&
    ['client_signed'].includes(contractStatus)
  ) {
    throw new SaleContractSignatureError(
      'Contrato aguardando assinatura do vendedor.',
    );
  }
  assertContractVersionAcceptsSignature(contractStatus, signature);
  const frozenDocument = isTerminationSaleSignature(signature)
    ? null
    : await assertSignatureContentUnchanged(supabaseAdmin, {
        signatureId: String(signature.id),
        currentHtml: readStoredContractHtml(contractRow),
      });

  const signedAt = new Date().toISOString();
  const hashPayload = buildSignatureHashPayload({
    contractId: String(contractRow.id),
    contractNumber: String(contractRow.contract_number || ''),
    signerName,
    signerDocument,
    signerEmail,
    signedAt,
    ipAddress: input.ipAddress || '',
    party: 'CLIENT',
    documentSha256: frozenDocument?.html_sha256 || null,
  });
  const signatureHash = await computeSignatureHash(hashPayload);

  const evidencePatch = await enrichClientEvidenceForSign({
    signerEmail,
    signerPhone: null,
    ipAddress: input.ipAddress,
    userAgent: input.userAgent,
    signedAt,
    documentType: 'CONTRATO_VENDA',
    validationToken: token,
  });
  // Não marcar certificado como validado até assinatura bilateral completa.
  delete evidencePatch.certificate_status;

  const { data: updatedSignature, error: signErr } = await supabaseAdmin
    .from('contract_signatures')
    .update({
      signer_name: signerName,
      signer_email: signerEmail,
      signer_document: signerDocument,
      signature_status: 'CLIENT_SIGNED',
      signed_at: signedAt,
      signature_hash: signatureHash,
      ip_address: input.ipAddress || null,
      user_agent: input.userAgent || null,
      ...evidencePatch,
      certificate_status: null,
      updated_at: signedAt,
    })
    .eq('id', signature.id)
    .select('*')
    .single();

  if (signErr || !updatedSignature) {
    throw new SaleContractSignatureError(
      `Falha ao registrar assinatura: ${signErr?.message || 'sem retorno'}`,
      'db_save',
    );
  }

  // Assinatura parcial atualiza só o espelho (signature_status/signed_*); o status contratual
  // muda apenas na conclusão documental.
  const signedSignature = updatedSignature as ContractSignatureRow;

  await mirrorSignatureToContract(supabaseAdmin, signature.contract_id, signedSignature);

  await logSignatureEvent(supabaseAdmin, {
    signatureToken: token,
    signatureSource: 'SALE',
    signatureRecordId: signedSignature.id,
    eventType: 'CLIENT_SIGNED',
    personName: signerName,
    personEmail: signerEmail,
    ipAddress: input.ipAddress || undefined,
    userAgent: input.userAgent || undefined,
    eventDescription: 'Assinatura eletrônica realizada pelo comprador.',
    occurredAt: signedAt,
    metadata: { signature_event_id: evidencePatch.signature_event_id },
  });

  await recordSaleContractSignatureAudit(supabaseAdmin, {
    tenantId,
    contractId: String(contractRow.id),
    contractNumber: String(contractRow.contract_number || ''),
    signerName,
    signerDocument,
    signerEmail,
    ipAddress: input.ipAddress,
    userAgent: input.userAgent,
    signedAt,
    token,
  });

  return { signature: signedSignature };
}

export type SignSaleContractByVendorInput = {
  vendorName: string;
  vendorDocument: string;
  vendorEmail: string;
  vendorRole?: string | null;
  /** Party VENDOR específica (obrigatório com N vendedores). */
  partyId?: string | null;
  ipAddress?: string | null;
  userAgent?: string | null;
};

export async function signSaleContractByVendor(
  supabaseAdmin: SupabaseClient,
  contractId: string,
  signatureId: string,
  input: SignSaleContractByVendorInput,
): Promise<{
  signature: ContractSignatureRow;
  pdfSignedUrl: string | null;
  documentStatus?: SaleSignatureDocumentStatus;
}> {
  const { data: signature, error: sigErr } = await supabaseAdmin
    .from('contract_signatures')
    .select('*')
    .eq('id', signatureId)
    .eq('contract_id', contractId)
    .maybeSingle();

  if (sigErr || !signature) {
    throw new SaleContractSignatureError('Solicitação de assinatura não encontrada.');
  }

  let signatureRow = signature as ContractSignatureRow;
  const isTermination = isTerminationSaleSignature(signatureRow);

  // Processo já assinado: só retoma a conclusão documental (nunca reassina nem regenera legado).
  if (!isTermination && String(signatureRow.signature_status || '').toUpperCase() === 'SIGNED') {
    const retry = await completeSaleContractSignature(supabaseAdmin, signatureRow, {
      trigger: 'MANUAL_RETRY',
    });
    if (retry.documentStatus === 'IN_PROGRESS') {
      throw new SaleContractSignatureError(SALE_SIGNATURE_COMPLETION_IN_PROGRESS_MESSAGE, 'in_progress');
    }
    if (retry.documentStatus !== 'COMPLETED' && retry.documentStatus !== 'LEGACY') {
      throw new SaleContractSignatureError(
        retry.documentStatus === 'NOT_READY'
          ? 'Ainda há participantes pendentes neste processo de assinatura.'
          : `${SIGNED_DOCUMENT_PENDING_MESSAGE} ${retry.message || ''}`.trim(),
        'storage',
      );
    }
    return { signature: signatureRow, pdfSignedUrl: retry.pdfSignedUrl, documentStatus: retry.documentStatus };
  }

  let frozenDocumentSha: string | null = null;
  if (!isTermination) {
    const { data: contractForGate } = await supabaseAdmin
      .from('contracts')
      .select('*')
      .eq('id', contractId)
      .maybeSingle();
    if (!contractForGate) throw new SaleContractSignatureError('Contrato não encontrado.');
    const gateRow = contractForGate as Record<string, unknown>;
    assertContractVersionAcceptsSignature(gateRow.status, signatureRow);
    const frozen = await assertSignatureContentUnchanged(supabaseAdmin, {
      signatureId: String(signatureRow.id),
      currentHtml: readStoredContractHtml(gateRow),
    });
    frozenDocumentSha = frozen?.html_sha256 || null;
  }

  if (
    !isTerminationSaleSignature(signatureRow) &&
    String(signatureRow.signature_status || '').toUpperCase() !== 'SIGNED'
  ) {
    const { assertContractRevisionVersionReadyToSign } = await import(
      '@/lib/saleContractRevision/signatureGate'
    );
    await assertContractRevisionVersionReadyToSign(supabaseAdmin, signatureRow);
  }

  const partiesForVendor = await assertVendorCanSignWithParties(
    supabaseAdmin,
    signatureRow,
  );

  const allPartiesListed =
    partiesForVendor.length > 0
      ? partiesForVendor
      : await listSignatureParties(supabaseAdmin, signatureRow.id);

  const intervenientTarget =
    input.partyId
      ? allPartiesListed.find(
          (p) =>
            p.id === input.partyId &&
            String(p.role).toUpperCase() === 'INTERVENIENT',
        )
      : null;

  // Assinatura administrativa da PJ — party distinta do VENDOR Daniel.
  if (intervenientTarget) {
    const { markIntervenientPartySigned } = await import(
      '@/lib/saleContractSignaturePartyFlow'
    );
    const {
      readAraguaiaIntervenientFromSignatureData,
    } = await import('@/lib/araguaiaContractEsign');
    const meta = readAraguaiaIntervenientFromSignatureData(
      intervenientTarget.signature_data,
    ) || {
      party_kind: 'LEGAL_ENTITY' as const,
      company_name: String(intervenientTarget.signer_name || '').trim(),
      company_cnpj: onlyDigits(intervenientTarget.signer_cpf || ''),
      representative_name: '',
      representative_cpf: '',
    };
    const signedAt = new Date().toISOString();
    const vendorName = String(input.vendorName || meta.company_name).trim();
    const vendorDocument = onlyDigits(
      input.vendorDocument || meta.company_cnpj,
    );
    const hash = await computeSignatureHash(
      buildSignatureHashPayload({
        contractId: String(signatureRow.contract_id || contractId),
        contractNumber: '',
        signerName: vendorName,
        signerDocument: vendorDocument,
        signerEmail: String(input.vendorEmail || '').trim(),
        signedAt,
        ipAddress: input.ipAddress || '',
        party: 'PROVIDER',
        documentSha256: frozenDocumentSha,
      }),
    );
    await markIntervenientPartySigned(supabaseAdmin, allPartiesListed, {
      companyName: vendorName || meta.company_name,
      companyCnpj: vendorDocument || meta.company_cnpj,
      representativeName: meta.representative_name,
      representativeCpf: meta.representative_cpf,
      representativeEmail: String(input.vendorEmail || '').trim() || null,
      ipAddress: input.ipAddress,
      userAgent: input.userAgent,
      signatureHash: hash,
      signedAt,
      partyId: intervenientTarget.id,
    });
    const synced = await syncAggregateSignatureStatus(
      supabaseAdmin,
      signatureRow,
    );
    await logSignatureEvent(supabaseAdmin, {
      signatureToken: signatureRow.signature_token,
      signatureSource: 'SALE',
      signatureRecordId: signatureRow.id,
      eventType: 'INTERVENIENT_SIGNED',
      personName: meta.company_name,
      personEmail: String(input.vendorEmail || '').trim() || undefined,
      eventDescription:
        'Participante INTERVENIENT (PJ) marcado como assinado — distinto do VENDOR PF.',
      occurredAt: signedAt,
      metadata: {
        role: 'INTERVENIENT',
        partyId: intervenientTarget.id,
        company_cnpj: meta.company_cnpj,
        representative_cpf: meta.representative_cpf,
      },
    });
    if (synced.aggregate !== 'SIGNED') {
      return {
        signature: synced.signature as ContractSignatureRow,
        pdfSignedUrl: null,
      };
    }
    // Aggregate SIGNED — segue geração de PDF abaixo (reutiliza fluxo multi-vendor).
    signatureRow = synced.signature as ContractSignatureRow;
  }

  // Aggregate SIGNED via INTERVENIENT — segue PDF (pula mark VENDOR).
  const intervenientJustCompletedProcess = Boolean(
    intervenientTarget &&
      String(signatureRow.signature_status || '').toUpperCase() === 'SIGNED',
  );

  const vendorPartyRows = partiesForVendor.filter(
    (p) => String(p.role).toUpperCase() === 'VENDOR',
  );
  const multiVendor = vendorPartyRows.length > 1 || intervenientJustCompletedProcess;

  if (partiesForVendor.length === 0) {
    if (!canVendorSignSaleContract(signatureRow.signature_status)) {
      throw new SaleContractSignatureError(
        signatureRow.signature_status === 'SIGNED'
          ? 'Este contrato já foi assinado pelo vendedor.'
          : 'O vendedor só pode assinar após a assinatura do comprador.',
      );
    }

    if (!signatureRow.signed_at || !signatureRow.signer_name) {
      throw new SaleContractSignatureError(
        'Assinatura do comprador incompleta. Aguarde o comprador assinar primeiro.',
      );
    }
  } else if (
    !multiVendor &&
    !canVendorSignSaleContract(signatureRow.signature_status)
  ) {
    // Parties ok, mas status agregado ainda não CLIENT_SIGNED (inconsistência)
    throw new SaleContractSignatureError(
      'O vendedor só pode assinar após todos os compradores assinarem.',
    );
  } else if (
    multiVendor &&
    !['CLIENT_SIGNED', 'PARTIALLY_SIGNED'].includes(
      String(signatureRow.signature_status || '').toUpperCase(),
    ) &&
    !canVendorSignSaleContract(signatureRow.signature_status)
  ) {
    throw new SaleContractSignatureError(
      'Aguardando demais participantes antes da assinatura do vendedor.',
    );
  }

  const vendorName = String(input.vendorName || '').trim();
  const vendorDocument = onlyDigits(input.vendorDocument);
  const vendorEmail = normalizeSignerEmail(input.vendorEmail);

  if (!vendorName || vendorDocument.length < 11) {
    throw new SaleContractSignatureError(
      'Informe nome completo e CPF/CNPJ válidos do representante da imobiliária.',
    );
  }
  if (!isValidSignerEmail(vendorEmail)) {
    if (!multiVendor) {
      throw new SaleContractSignatureError('Informe um e-mail válido para assinar.');
    }
    // ARAGUAIA / multi-VENDOR: e-mail opcional quando WhatsApp da party existe.
  }

  const { data: contract, error: contractErr } = await supabaseAdmin
    .from('contracts')
    .select('*')
    .eq('id', contractId)
    .single();

  if (contractErr || !contract) {
    throw new SaleContractSignatureError('Contrato não encontrado.');
  }

  const contractRow = contract as Record<string, unknown>;
  const tenantId = String(contractRow.tenant_id || contractRow.company_id || '');
  const contractStatus = String(contractRow.status || '').toLowerCase();

  if (
    canceledOriginalContractBlocksSignature({
      signedDocumentType: signatureRow.signed_document_type,
      contractStatus,
    })
  ) {
    throw new SaleContractSignatureError('Contrato cancelado. Assinatura não permitida.');
  }
  if (isTermination) {
    await assertTerminationInstrumentReadyToSign(supabaseAdmin, signatureRow);
  }
  // Idempotência: contrato já concluído com PDF → devolver sem duplicar eventos/certificado.
  // TERMO não usa contracts.pdf_signed_url (artefato DESISTENCIA_ASSINADO).
  if (!isTermination && ['assinado', 'signed'].includes(contractStatus) && contractRow.pdf_signed_url) {
    return {
      signature: signatureRow,
      pdfSignedUrl: String(contractRow.pdf_signed_url),
    };
  }

  // Multi-VENDOR (ARAGUAIA): marca só a party correspondente; PDF só quando todos assinaram.
  // Se INTERVENIENT acabou de completar o aggregate, não remarca VENDOR.
  if (multiVendor && !intervenientJustCompletedProcess) {
    const vendorSignedAtEarly = new Date().toISOString();
    const vendorHashEarly = await computeSignatureHash(
      buildSignatureHashPayload({
        contractId: String(contractRow.id),
        contractNumber: String(contractRow.contract_number || ''),
        signerName: vendorName,
        signerDocument: vendorDocument,
        signerEmail: isValidSignerEmail(vendorEmail) ? vendorEmail : '',
        signedAt: vendorSignedAtEarly,
        ipAddress: input.ipAddress || '',
        party: 'PROVIDER',
        documentSha256: frozenDocumentSha,
      }),
    );
    await markVendorPartySigned(supabaseAdmin, partiesForVendor, {
      vendorName,
      vendorDocument,
      vendorEmail: isValidSignerEmail(vendorEmail) ? vendorEmail : '',
      ipAddress: input.ipAddress,
      userAgent: input.userAgent,
      signatureHash: vendorHashEarly,
      signedAt: vendorSignedAtEarly,
      partyId: input.partyId || null,
    });
    const syncedEarly = await syncAggregateSignatureStatus(
      supabaseAdmin,
      signatureRow,
    );
    await logSignatureEvent(supabaseAdmin, {
      signatureToken: signatureRow.signature_token,
      signatureSource: 'SALE',
      signatureRecordId: signatureRow.id,
      eventType: 'VENDOR_SIGNED',
      personName: vendorName,
      personEmail: isValidSignerEmail(vendorEmail) ? vendorEmail : undefined,
      eventDescription: 'Participante VENDOR marcado como assinado.',
      occurredAt: vendorSignedAtEarly,
      metadata: { role: 'VENDOR', multiVendor: true },
    });
    if (syncedEarly.aggregate !== 'SIGNED') {
      return {
        signature: syncedEarly.signature as ContractSignatureRow,
        pdfSignedUrl: String(contractRow.pdf_signed_url || '') || null,
      };
    }
    // Todos os VENDORs assinaram — segue fluxo de PDF/certificado abaixo.
    signatureRow = syncedEarly.signature as ContractSignatureRow;
  }

  signatureRow = (await ensureLegalEntityBuyerProcessEvidence(
    supabaseAdmin,
    signatureRow,
    allPartiesListed,
  )) as ContractSignatureRow;

  const clientSignerName = String(signatureRow.signer_name || '').trim();
  const clientSignedAt = String(signatureRow.signed_at || '').trim();
  if (!clientSignerName || !clientSignedAt) {
    const hasLegalRep = allPartiesListed.some(
      (p) => String(p.role).toUpperCase() === 'LEGAL_REPRESENTATIVE',
    );
    throw new SaleContractSignatureError(
      hasLegalRep
        ? 'Não foi possível identificar a razão social e o CNPJ da compradora. A assinatura do representante legal foi mantida.'
        : 'Assinatura do comprador incompleta. Aguarde o comprador assinar primeiro.',
    );
  }
  const vendorSignedAt = new Date().toISOString();

  const clientHash =
    signatureRow.signature_hash ||
    (await computeSignatureHash(
      buildSignatureHashPayload({
        contractId: String(contractRow.id),
        contractNumber: String(contractRow.contract_number || ''),
        signerName: clientSignerName,
        signerDocument: signatureRow.signer_document || '',
        signerEmail: signatureRow.signer_email || '',
        signedAt: clientSignedAt,
        ipAddress: signatureRow.ip_address || '',
        party: 'CLIENT',
      }),
    ));

  const vendorHashPayload = buildSignatureHashPayload({
    contractId: String(contractRow.id),
    contractNumber: String(contractRow.contract_number || ''),
    signerName: vendorName,
    signerDocument: vendorDocument,
    signerEmail: vendorEmail,
    signedAt: vendorSignedAt,
    ipAddress: input.ipAddress || '',
    party: 'PROVIDER',
    documentSha256: frozenDocumentSha,
  });
  const vendorHash = await computeSignatureHash(vendorHashPayload);

  const vendorEvidencePatch = await enrichVendorEvidenceForSign({
    vendorEmail,
    vendorPhone: null,
    ipAddress: input.ipAddress,
    userAgent: input.userAgent,
    signedAt: vendorSignedAt,
  });

  const previewSignature: ContractSignatureRow = {
    ...signatureRow,
    vendor_signer_name: vendorName,
    vendor_signer_email: vendorEmail,
    vendor_signer_document: vendorDocument,
    vendor_signer_role: input.vendorRole || null,
    vendor_signed_at: vendorSignedAt,
    vendor_signature_hash: vendorHash,
    vendor_ip_address: input.ipAddress || null,
    vendor_user_agent: input.userAgent || null,
    ...vendorEvidencePatch,
    signature_status: 'SIGNED',
    signature_hash: clientHash,
    certificate_status: 'VALIDADO',
  } as ContractSignatureRow;

  const contractNumber = String(contractRow.contract_number || '');
  if (!tenantId) {
    throw new SaleContractSignatureError(
      'Contrato sem empresa (tenant). Não é possível salvar o PDF assinado.',
      'validation',
    );
  }

  const alreadyProcessSigned =
    String(signatureRow.signature_status || '').toUpperCase() === 'SIGNED';
  const vendorAlreadyOnParties = partiesForVendor.some(
    (p) =>
      String(p.role).toUpperCase() === 'VENDOR' &&
      String(p.status).toUpperCase() === 'SIGNED',
  );
  const markVendorPartyNow =
    partiesForVendor.length > 0 && !vendorAlreadyOnParties && !intervenientJustCompletedProcess;

  let finalSignature: ContractSignatureRow = signatureRow;
  // Registra a assinatura do vendedor no processo e na party. Em processo já SIGNED
  // (multi-vendor/intervenient) não sobrescreve evidência de vendedor já gravada.
  const recordVendorSignature = async (): Promise<void> => {
    if (markVendorPartyNow) {
      await markVendorPartySigned(supabaseAdmin, partiesForVendor, {
        vendorName,
        vendorDocument,
        vendorEmail,
        ipAddress: input.ipAddress,
        userAgent: input.userAgent,
        signatureHash: vendorHash,
        signedAt: vendorSignedAt,
      });
    }
    const vendorPatch = {
      vendor_signer_name: vendorName,
      vendor_signer_email: vendorEmail,
      vendor_signer_document: vendorDocument,
      vendor_signer_role: input.vendorRole || null,
      vendor_signed_at: vendorSignedAt,
      vendor_signature_hash: vendorHash,
      vendor_ip_address: input.ipAddress || null,
      vendor_user_agent: input.userAgent || null,
      ...vendorEvidencePatch,
      signature_status: 'SIGNED',
      signature_hash: clientHash,
      certificate_status: 'VALIDADO',
      updated_at: vendorSignedAt,
    };
    let query = supabaseAdmin.from('contract_signatures').update(vendorPatch).eq('id', signatureRow.id);
    if (alreadyProcessSigned) query = query.is('vendor_signed_at', null);
    const { error: signErr } = await query;
    if (signErr) {
      throw new SaleContractSignatureError(
        `Falha ao registrar assinatura do vendedor: ${signErr.message}`,
        'db_save',
      );
    }
    const { data: reloaded, error: reloadErr } = await supabaseAdmin
      .from('contract_signatures')
      .select('*')
      .eq('id', signatureRow.id)
      .single();
    if (reloadErr || !reloaded || String((reloaded as ContractSignatureRow).signature_status).toUpperCase() !== 'SIGNED') {
      throw new SaleContractSignatureError(
        `Falha ao confirmar assinatura do vendedor: ${reloadErr?.message || 'processo não ficou assinado'}`,
        'db_save',
      );
    }
    finalSignature = reloaded as ContractSignatureRow;
  };

  let pdfSignedUrl: string | null = null;
  let completion: SaleSignatureCompletionResult;
  if (isTermination) {
    await recordVendorSignature();
    try {
      completion = await completeSaleContractSignature(supabaseAdmin, finalSignature, {
        trigger: 'SIGNING_ACT',
      });
    } catch (termErr) {
      completion = {
        documentStatus: 'FAILED',
        pdfSignedUrl: null,
        message: termErr instanceof Error ? termErr.message : String(termErr),
      };
    }
  } else {
    // PDF gerado ANTES de registrar a assinatura: falha na geração não deixa assinatura parcial.
    completion = await completeSaleContractSignature(supabaseAdmin, signatureRow, {
      trigger: 'SIGNING_ACT',
      generatePdf: async () => {
        const signContext = await loadSaleSignPageContext(supabaseAdmin, previewSignature);
        const { pdf } = await loadSaleContractPdfForSign(supabaseAdmin, contractId, {
          signature: previewSignature,
          signContext,
        });
        return pdf;
      },
      beforeStore: recordVendorSignature,
    });
  }
  pdfSignedUrl = completion.pdfSignedUrl;

  const saleId = contractRow.sale_id as string | undefined;
  if (saleId) {
    await supabaseAdmin.from('sales').update({ status: 'ativo' }).eq('id', saleId);
  }

  await mirrorSignatureToContract(supabaseAdmin, contractId, finalSignature, {
    signed_at: vendorSignedAt,
  });

  if (!alreadyProcessSigned) {
    await logSignatureEvent(supabaseAdmin, {
      signatureToken: signatureRow.signature_token,
      signatureSource: 'SALE',
      signatureRecordId: signatureRow.id,
      eventType: 'PROVIDER_SIGNED',
      personName: vendorName,
      personEmail: vendorEmail,
      ipAddress: input.ipAddress || undefined,
      userAgent: input.userAgent || undefined,
      eventDescription:
        'Assinatura eletrônica realizada pelo PROMITENTE VENDEDOR (imobiliária).',
      occurredAt: vendorSignedAt,
      metadata: { signature_event_id: vendorEvidencePatch.vendor_signature_event_id },
    });
  }

  if (markVendorPartyNow) {
    await logSignatureEvent(supabaseAdmin, {
      signatureToken: signatureRow.signature_token,
      signatureSource: 'SALE',
      signatureRecordId: signatureRow.id,
      eventType: 'VENDOR_SIGNED',
      personName: vendorName,
      personEmail: vendorEmail,
      eventDescription: 'Participante VENDOR marcado como assinado.',
      occurredAt: vendorSignedAt,
      metadata: { role: 'VENDOR' },
    });
    await logSignatureEvent(supabaseAdmin, {
      signatureToken: signatureRow.signature_token,
      signatureSource: 'SALE',
      signatureRecordId: signatureRow.id,
      eventType: 'SIGNATURE_COMPLETED',
      personName: vendorName,
      eventDescription: 'Todas as assinaturas obrigatórias foram concluídas.',
      occurredAt: vendorSignedAt,
    });
  }

  if (!alreadyProcessSigned) {
    await logSignatureEvent(supabaseAdmin, {
      signatureToken: signatureRow.signature_token,
      signatureSource: 'SALE',
      signatureRecordId: signatureRow.id,
      eventType: 'CERTIFICATE_ISSUED',
      personName: vendorName,
      eventDescription:
        'Certificado digital bilateral emitido e anexado ao PDF assinado.',
      occurredAt: vendorSignedAt,
    });

    await recordSaleContractSignatureAudit(supabaseAdmin, {
      tenantId,
      contractId,
      contractNumber,
      signerName: vendorName,
      signerDocument: vendorDocument,
      signerEmail: vendorEmail,
      ipAddress: input.ipAddress,
      userAgent: input.userAgent,
      signedAt: vendorSignedAt,
      token: signatureRow.signature_token,
    });
  }

  if (completion.documentStatus !== 'COMPLETED') {
    // Assinatura registrada, documento definitivo pendente: não reportar sucesso integral.
    throw new SaleContractSignatureError(
      `Assinatura do vendedor registrada. ${SIGNED_DOCUMENT_PENDING_MESSAGE}${
        completion.message ? ` Detalhe: ${completion.message}` : ''
      }`,
      'storage',
    );
  }

  return { signature: finalSignature, pdfSignedUrl, documentStatus: completion.documentStatus };
}

export type SaleSignatureDocumentStatus =
  | 'COMPLETED'
  | 'IN_PROGRESS'
  | 'FAILED'
  | 'NOT_READY'
  | 'LEGACY';

export type SaleSignatureCompletionResult = {
  documentStatus: SaleSignatureDocumentStatus;
  pdfSignedUrl: string | null;
  artifactId?: string | null;
  pdfSha256?: string | null;
  message?: string | null;
};

export const SIGNED_DOCUMENT_PENDING_MESSAGE =
  'Assinaturas registradas. O documento definitivo ainda não foi armazenado; a conclusão será repetida com segurança.';

/**
 * Prazo do link gravado em contracts.pdf_signed_url (compatibilidade, mesmo prazo anterior).
 * Visualização/download usam o arquivo definitivo via rotas autenticadas, não este link.
 */
const SIGNED_PDF_LINK_SECONDS = 60 * 60 * 24 * 365;

const CONTRACT_STATUSES_THAT_BECOME_SIGNED = new Set(['', 'ativo', 'active', 'client_signed']);

async function buildDefaultSignedPdf(
  supabaseAdmin: SupabaseClient,
  contractId: string,
  signatureRow: ContractSignatureRow,
): Promise<Uint8Array> {
  const parties = await listSignatureParties(supabaseAdmin, signatureRow.id);
  const vendors = parties.filter((p) => String(p.role).toUpperCase() === 'VENDOR');
  const lastVendor = [...vendors]
    .filter((p) => String(p.status).toUpperCase() === 'SIGNED')
    .sort((a, b) =>
      String(a.signed_at || '').localeCompare(String(b.signed_at || '')),
    )
    .at(-1);

  const previewSignature: ContractSignatureRow = {
    ...signatureRow,
    signature_status: 'SIGNED',
    certificate_status: 'VALIDADO',
    vendor_signer_name:
      signatureRow.vendor_signer_name || lastVendor?.signer_name || null,
    vendor_signer_document:
      signatureRow.vendor_signer_document || lastVendor?.signer_cpf || null,
    vendor_signer_email:
      signatureRow.vendor_signer_email || lastVendor?.signer_email || null,
    vendor_signed_at:
      signatureRow.vendor_signed_at || lastVendor?.signed_at || null,
    vendor_signature_hash:
      signatureRow.vendor_signature_hash || lastVendor?.signature_hash || null,
    vendor_ip_address:
      signatureRow.vendor_ip_address || lastVendor?.ip_address || null,
  } as ContractSignatureRow;

  const signContext = await loadSaleSignPageContext(supabaseAdmin, previewSignature);
  const { pdf } = await loadSaleContractPdfForSign(supabaseAdmin, contractId, {
    signature: previewSignature,
    signContext,
  });
  return pdf;
}

async function isProcessFullySigned(
  supabaseAdmin: SupabaseClient,
  signatureRow: ContractSignatureRow,
): Promise<boolean> {
  const parties = await listSignatureParties(supabaseAdmin, signatureRow.id);
  if (parties.length > 0) {
    const { computeAggregateSaleSignatureStatus, toPartyStatusSnapshots } = await import(
      '@/lib/saleContractSignaturePartyStatus'
    );
    return computeAggregateSaleSignatureStatus(toPartyStatusSnapshots(parties)) === 'SIGNED';
  }
  return String(signatureRow.signature_status || '').toUpperCase() === 'SIGNED';
}

/**
 * Espelha a conclusão no contrato e no processo. Idempotente: repetido em cada consulta
 * enquanto o espelho não estiver confirmado. Status só vira `assinado` em contrato vigente
 * ou nova versão ativa — nunca reativa versão substituída ou cancelada.
 */
async function applySignedDocumentMirrors(
  supabaseAdmin: SupabaseClient,
  input: {
    contractRow: Record<string, unknown>;
    signatureRow: ContractSignatureRow;
    artifact: SignedArtifactRow;
    firstCompletion: boolean;
  },
): Promise<{ pdfSignedUrl: string | null; mirrorError: string | null }> {
  const contractId = String(input.contractRow.id);
  let pdfSignedUrl = String(input.contractRow.pdf_signed_url || '').trim() || null;
  const patch: Record<string, unknown> = { signature_status: 'SIGNED' };
  const currentStatus = String(input.contractRow.status || '').trim().toLowerCase();
  if (CONTRACT_STATUSES_THAT_BECOME_SIGNED.has(currentStatus)) patch.status = 'assinado';

  if (!pdfSignedUrl && input.artifact.pdf_storage_path) {
    const bucket = input.artifact.pdf_storage_bucket || SIGNED_DOCUMENTS_BUCKET;
    const { data } = await supabaseAdmin.storage
      .from(bucket)
      .createSignedUrl(input.artifact.pdf_storage_path, SIGNED_PDF_LINK_SECONDS);
    if (data?.signedUrl) {
      pdfSignedUrl = data.signedUrl;
      patch.pdf_signed_url = pdfSignedUrl;
    }
  }

  let mirrorError: string | null = null;
  const { error: contractErr } = await supabaseAdmin
    .from('contracts')
    .update(patch)
    .eq('id', contractId);
  if (contractErr) mirrorError = `contrato: ${contractErr.message}`;

  const { error: processErr } = await supabaseAdmin
    .from('contract_signatures')
    .update({
      signature_status: 'SIGNED',
      certificate_status: 'VALIDADO',
      updated_at: new Date().toISOString(),
    })
    .eq('id', input.signatureRow.id);
  if (processErr) mirrorError = [mirrorError, `processo: ${processErr.message}`].filter(Boolean).join('; ');

  if (mirrorError) {
    console.error('[SIGNED_DOCUMENT] mirror_failed', { contractId: contractId.slice(0, 8), mirrorError });
  }

  if (input.firstCompletion) {
    const tenantId = String(input.contractRow.tenant_id || input.contractRow.company_id || '');
    const { error: auditErr } = await supabaseAdmin.from('audit_logs').insert({
      tenant_id: tenantId,
      company_id: tenantId,
      user_id: null,
      action: 'CONTRACT_SIGNED_DOCUMENT_STORED',
      module: 'CONTRACTS',
      reference_id: contractId,
      description: [
        `Contrato ${String(input.contractRow.contract_number || '')}`,
        `processo ${String(input.signatureRow.id).slice(0, 8)}`,
        `PDF SHA-256 ${input.artifact.pdf_sha256}`,
        `conteúdo SHA-256 ${input.artifact.html_sha256}`,
        input.artifact.content_frozen ? 'conteúdo congelado no envio' : 'processo anterior ao congelamento',
        input.artifact.pdf_storage_path,
      ].join(' | '),
    });
    if (auditErr) console.warn('[SIGNED_DOCUMENT] audit_log', auditErr.message);
  }

  if (!mirrorError) {
    const { finalizeContractRevisionAfterSignature } = await import(
      '@/lib/saleContractRevision/service'
    );
    await finalizeContractRevisionAfterSignature(supabaseAdmin, input.signatureRow);
  }

  return { pdfSignedUrl, mirrorError };
}

/**
 * Conclusão documental da assinatura: gera o PDF uma única vez, grava sem sobrescrever,
 * registra SHA-256 e só então marca o contrato como assinado.
 *
 * - `SIGNING_ACT`: chamado no ato da última assinatura.
 * - `STATUS_CHECK`/`MANUAL_RETRY`: só retoma conclusões já iniciadas ou processos com
 *   conteúdo congelado; processo legado não ganha PDF reconstruído.
 * - `generatePdf`/`beforeStore`: fluxo do vendedor, que gera o PDF antes de registrar a
 *   própria assinatura (falha na geração não deixa assinatura registrada).
 */
export async function completeSaleContractSignature(
  supabaseAdmin: SupabaseClient,
  signatureInput: ContractSignatureRow,
  options: {
    trigger: 'SIGNING_ACT' | 'STATUS_CHECK' | 'MANUAL_RETRY';
    generatePdf?: () => Promise<Uint8Array>;
    beforeStore?: () => Promise<void>;
  },
): Promise<SaleSignatureCompletionResult> {
  if (isTerminationSaleSignature(signatureInput)) {
    const { persistSignedTerminationPdf } = await import(
      '@/lib/termination-documents/signature'
    );
    const url = await persistSignedTerminationPdf(supabaseAdmin, signatureInput);
    return { documentStatus: url ? 'COMPLETED' : 'NOT_READY', pdfSignedUrl: url };
  }

  const { data: freshProcess } = await supabaseAdmin
    .from('contract_signatures')
    .select('*')
    .eq('id', signatureInput.id)
    .maybeSingle();
  const signatureRow = (freshProcess as ContractSignatureRow) || signatureInput;
  const contractId = String(signatureRow.contract_id || '');
  if (!contractId) {
    return { documentStatus: 'FAILED', pdfSignedUrl: null, message: 'Processo sem contrato.' };
  }
  const { data: contract } = await supabaseAdmin
    .from('contracts')
    .select('*')
    .eq('id', contractId)
    .maybeSingle();
  if (!contract) {
    return { documentStatus: 'FAILED', pdfSignedUrl: null, message: 'Contrato não encontrado.' };
  }
  const contractRow = contract as Record<string, unknown>;
  const tenantId = String(contractRow.tenant_id || contractRow.company_id || '');

  const existing = await loadSignedArtifactBySignature(supabaseAdmin, String(signatureRow.id));
  if (existing?.status === 'COMPLETED') {
    const mirrors = await applySignedDocumentMirrors(supabaseAdmin, {
      contractRow,
      signatureRow,
      artifact: existing,
      firstCompletion: false,
    });
    return {
      documentStatus: 'COMPLETED',
      pdfSignedUrl: mirrors.pdfSignedUrl,
      artifactId: existing.id,
      pdfSha256: existing.pdf_sha256,
      message: mirrors.mirrorError,
    };
  }

  if (!options.beforeStore && !(await isProcessFullySigned(supabaseAdmin, signatureRow))) {
    return { documentStatus: 'NOT_READY', pdfSignedUrl: null };
  }

  const frozen = await loadSignatureDocument(supabaseAdmin, String(signatureRow.id));
  if (options.trigger !== 'SIGNING_ACT' && !frozen && !existing) {
    return {
      documentStatus: 'LEGACY',
      pdfSignedUrl: String(contractRow.pdf_signed_url || '').trim() || null,
      message: 'Processo anterior à preservação do documento definitivo; nenhum PDF é reconstruído.',
    };
  }

  const claim = await claimSignatureCompletion(supabaseAdmin, {
    companyId: tenantId,
    contractId,
    signatureId: String(signatureRow.id),
    documentId: frozen?.id || null,
  });
  if (claim.kind === 'unavailable') {
    if (options.beforeStore) throw new SaleContractSignatureError(claim.message, 'db_save');
    return { documentStatus: 'FAILED', pdfSignedUrl: null, message: claim.message };
  }
  if (claim.kind === 'busy') {
    if (options.beforeStore) {
      throw new SaleContractSignatureError(SALE_SIGNATURE_COMPLETION_IN_PROGRESS_MESSAGE, 'in_progress');
    }
    return { documentStatus: 'IN_PROGRESS', pdfSignedUrl: null };
  }
  if (claim.kind === 'completed') {
    return completeSaleContractSignature(supabaseAdmin, signatureRow, { trigger: 'STATUS_CHECK' });
  }

  let evidenceRecorded = !options.beforeStore;
  let artifact: SignedArtifactRow;
  try {
    const currentHtml = readStoredContractHtml(contractRow) || '';
    const currentHtmlSha = sha256Hex(currentHtml);
    if (frozen && frozen.html_sha256 !== currentHtmlSha) {
      throw new SaleContractSignatureError(CONTENT_CHANGED_AFTER_SEND_MESSAGE);
    }
    const pdf = options.generatePdf
      ? await options.generatePdf()
      : await buildDefaultSignedPdf(supabaseAdmin, contractId, signatureRow);
    if (options.beforeStore) {
      await options.beforeStore();
      evidenceRecorded = true;
    }
    artifact = await storeFinalSignedPdf(supabaseAdmin, claim, {
      tenantId,
      contractId,
      contractVersion: contractRow.version,
      signatureId: String(signatureRow.id),
      pdfBytes: pdf,
      htmlSha256: frozen?.html_sha256 || currentHtmlSha,
      contentFrozen: Boolean(frozen),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await releaseSignatureCompletionWithError(supabaseAdmin, claim, message);
    console.error('[SIGNED_DOCUMENT] completion_failed', {
      contractId: contractId.slice(0, 8),
      signatureId: String(signatureRow.id).slice(0, 8),
      evidenceRecorded,
      message,
    });
    if (!evidenceRecorded) throw err;
    return { documentStatus: 'FAILED', pdfSignedUrl: null, message };
  }

  const { data: afterProcess } = await supabaseAdmin
    .from('contract_signatures')
    .select('*')
    .eq('id', signatureRow.id)
    .maybeSingle();
  const mirrors = await applySignedDocumentMirrors(supabaseAdmin, {
    contractRow,
    signatureRow: (afterProcess as ContractSignatureRow) || signatureRow,
    artifact,
    firstCompletion: true,
  });
  return {
    documentStatus: 'COMPLETED',
    pdfSignedUrl: mirrors.pdfSignedUrl,
    artifactId: artifact.id,
    pdfSha256: artifact.pdf_sha256,
    message: mirrors.mirrorError,
  };
}

/**
 * Compatibilidade: rotas que consultam o status pedem a conclusão documental.
 * Retoma conclusões pendentes; não reconstrói PDF de processo legado.
 */
export async function ensureSignedPdfAfterAllPartiesSigned(
  supabaseAdmin: SupabaseClient,
  signatureRow: ContractSignatureRow,
  trigger: 'SIGNING_ACT' | 'STATUS_CHECK' | 'MANUAL_RETRY' = 'STATUS_CHECK',
): Promise<string | null> {
  const result = await completeSaleContractSignature(supabaseAdmin, signatureRow, { trigger });
  return result.documentStatus === 'COMPLETED' ? result.pdfSignedUrl : null;
}

export async function loadSaleContractHtmlForSign(
  supabaseAdmin: SupabaseClient,
  contractId: string,
): Promise<string> {
  console.info('[LF SIGNED PDF CONTRACT LOOKUP]', {
    requestedContractId: contractId,
    lookupContractId: contractId,
    signatureProcessId: null,
    saleId: null,
    physicalPdfContractId: contractId,
    regeneratedFrom: null,
    stage: 'physical_pdf_lookup',
  });

  const { data: contract, error } = await supabaseAdmin
    .from('contracts')
    .select('*')
    .eq('id', contractId)
    .maybeSingle();

  if (error || !contract) {
    throw new SaleContractSignatureError(
      `[stage=physical_pdf_lookup] Contrato não encontrado. lookupContractId=${contractId} supabase=${error?.message || 'sem linha'}.`,
    );
  }

  const contractRow = contract as Record<string, unknown>;
  const storedHtml = readStoredContractHtml(contractRow);
  if (storedHtml) {
    logContractHtmlGlobal('global-html', 'load_for_sign_saved', {
      contractId,
      column: resolveStoredContractHtmlMeta(contractRow).column,
      length: storedHtml.length,
    });
    return storedHtml;
  }

  const tenantId = String(contractRow.tenant_id || contractRow.company_id || '');
  const [{ data: tenant }, { data: customer }, { data: block }, { data: sale }] =
    await Promise.all([
      tenantId
        ? supabaseAdmin.from('companies').select('*').eq('id', tenantId).maybeSingle()
        : Promise.resolve({ data: null }),
      contractRow.customer_id
        ? supabaseAdmin
            .from('customers')
            .select('*')
            .eq('id', contractRow.customer_id as string)
            .maybeSingle()
        : Promise.resolve({ data: null }),
      contractRow.block_id
        ? supabaseAdmin
            .from('blocks')
            .select('*')
            .eq('id', contractRow.block_id as string)
            .maybeSingle()
        : Promise.resolve({ data: null }),
      contractRow.sale_id
        ? supabaseAdmin
            .from('sales')
            .select('*, finance_receipts(*)')
            .eq('id', contractRow.sale_id as string)
            .maybeSingle()
        : Promise.resolve({ data: null }),
    ]);

  let project = null;
  const projectId =
    contractRow.project_id ||
    (block as Record<string, unknown> | null)?.project_id ||
    (sale as Record<string, unknown> | null)?.project_id;
  if (projectId) {
    const { data } = await supabaseAdmin
      .from('projects')
      .select('*')
      .eq('id', projectId as string)
      .maybeSingle();
    project = data;
  }

  const receipts =
    (sale as { finance_receipts?: unknown[] } | null)?.finance_receipts || null;

  return buildContractViewHtml(supabaseAdmin, {
    contract: contractRow,
    tenant: (tenant as Record<string, unknown>) || {},
    customer: (customer as Record<string, unknown>) || null,
    block: (block as Record<string, unknown>) || null,
    sale: (sale as Record<string, unknown>) || null,
    project: (project as Record<string, unknown>) || null,
    receipts: receipts as never,
  });
}

/**
 * Função única de aquisição do instrumento-base + motor comum de PDF assinado.
 *
 * Recanto Primavera / Meneses / demais:
 *   generated_html → carimbos HTML → certificado concatenado → Chromium
 *   (`buildSaleContractPdfFromHtml`).
 *
 * LF ESTRELA:
 *   company-assets/contracts/sale-physical/{tenant}/{numero}.pdf
 *   (bytes html2pdf de 10 páginas) → overlay pdf-lib P2/P10 → certificado
 *   anexado → PDF definitivo gravado por `completeSaleContractSignature` (signed-final).
 *   Nunca usa Chromium nem HTML para o instrumento-base.
 */
export async function loadSaleContractPdfForSign(
  supabaseAdmin: SupabaseClient,
  contractId: string,
  options?: {
    signature?: ContractSignatureRow | null;
    signContext?: Awaited<ReturnType<typeof loadSaleSignPageContext>> | null;
  },
): Promise<{ pdf: Uint8Array; contractNumber: string }> {
  const signatureProcessId = String(options?.signature?.id || '').trim();
  console.info('[LF SIGNED PDF CONTRACT LOOKUP]', {
    requestedContractId: contractId,
    lookupContractId: contractId,
    signatureProcessId: signatureProcessId || null,
    saleId: null,
    physicalPdfContractId: contractId,
    regeneratedFrom: null,
    stage: 'physical_pdf_lookup',
  });
  if (signatureProcessId && contractId === signatureProcessId) {
    throw new SaleContractSignatureError(
      `[stage=physical_pdf_lookup] Contrato não encontrado. loadSaleContractPdfForSign recebeu o ID do processo (${signatureProcessId}) como contracts.id.`,
    );
  }

  let html = await loadSaleContractHtmlForSign(supabaseAdmin, contractId);

  const { data: contract, error } = await supabaseAdmin
    .from('contracts')
    .select(
      'id, contract_number, tenant_id, company_id, created_at, version, sale_id, project_id, customer_id, block_id',
    )
    .eq('id', contractId)
    .maybeSingle();

  if (error || !contract) {
    throw new SaleContractSignatureError(
      `[stage=physical_pdf_lookup] Contrato não encontrado. lookupContractId=${contractId} signatureProcessId=${signatureProcessId || 'n/a'} supabase=${error?.message || 'sem linha'}.`,
    );
  }

  const contractRow = contract as Record<string, unknown>;
  const contractNumber = String(contractRow.contract_number || '');
  const tenantId = String(contractRow.tenant_id || contractRow.company_id || '');

  let tenant: Record<string, unknown> = {};
  if (tenantId) {
    const { data } = await supabaseAdmin
      .from('companies')
      .select('*')
      .eq('id', tenantId)
      .maybeSingle();
    tenant = (data as Record<string, unknown>) || {};
  }

  const { getCompanyDisplayName } = await import(
    '@/lib/contractCompanyDisplay'
  );
  const { buildSaleContractPdfFromHtml, loadTenantLogoBase64ForPdf } = await import(
    '@/lib/saleContractPdf'
  );
  const { isMundoNovoSaleContractModel } = await import(
    '@/lib/mundoNovoContractEsign'
  );
  const { isEstrelaDoSulSaleContractModel, sortEstrelaDoSulVendorParties } = await import(
    '@/lib/estrelaDoSulContractEsign'
  );
  const { isLfEstrelaCustomHtml } = await import('@/lib/lfEstrelaPrintCss');

  const originalHtml = html;
  const lfEstrela = isLfEstrelaCustomHtml(originalHtml);
  let lfCertificateHtml = '';

  const logoBase64 = await loadTenantLogoBase64ForPdf(tenant);

  let contractModelForCert = '';
  const signature = options?.signature;
  if (
    signature &&
    shouldIssueSaleCertificate(signature.signature_status, signature.vendor_signed_at)
  ) {
    const ctx = options?.signContext;
    const {
      buildSaleContractSignatureCertificateHtmlWithQr,
      stripManualContractSignaturesForSignedPdf,
      extractContractInstitutionalFooter,
      insertCertificateAfterEstrelaInstrumentPack,
    } = await import('@/lib/saleContractSignatureCertificateHtml');
    const { normalizeSellerFromCompany } = await import('@/lib/contractSeller');
    const { resolveSaleContractCertificatePublicUrl } = await import(
      '@/lib/saleContractSignatureVerify'
    );

    const block = ctx?.block as Record<string, unknown> | null;
    const project = ctx?.project as Record<string, unknown> | null;
    const company = ctx?.company as Record<string, unknown> | null;
    const customer = ctx?.customer as Record<string, unknown> | null;
    const contractCtx = ctx?.contract as Record<string, unknown> | null;

    const quadra = String(
      block?.quadra || block?.block_name || block?.name || '—',
    );
    const lote = String(
      block?.lot_number ||
        block?.lote ||
        block?.number ||
        contractCtx?.lot_number_snapshot ||
        '—',
    );

    const seller = normalizeSellerFromCompany(tenant);
    const companyName = getCompanyDisplayName(company || tenant);
    const buyerName = String(signature.signer_name || customer?.name || '');
    const buyerDocument = String(signature.signer_document || '');

    const parties = await listSignatureParties(supabaseAdmin, signature.id);
    const spouseParty = parties.find((p) => p.role === 'SPOUSE');
    const buyerParty = parties.find((p) => p.role === 'BUYER');
    const vendorParties = parties.filter((p) => p.role === 'VENDOR');
    const vendorParty = vendorParties[0];

    const {
      isAraguaiaSaleContractModel,
      sortAraguaiaVendorParties,
      resolveAraguaiaVendorSignerEmail,
    } =
      await import('@/lib/araguaiaContractEsign');
    const {
      sortMundoNovoVendorParties,
      readMundoNovoIntervenientFromSignatureData,
    } = await import('@/lib/mundoNovoContractEsign');
    const { canProduceElectronicSignedContractDocument } = await import(
      '@/lib/saleContractSignatureRenderMode'
    );
    const { readPartySignatureEventId } = await import(
      '@/lib/saleContractSignatureParties'
    );

    contractModelForCert = String(
      contractCtx?.contract_model ||
        project?.contract_model ||
        company?.contract_model ||
        tenant?.contract_model ||
        '',
    );
    try {
      const { resolveSaleContractModelFromContext } = await import(
        '@/lib/contractModel'
      );
      contractModelForCert = resolveSaleContractModelFromContext({
        saleModel: contractCtx?.sale_contract_model || contractCtx?.contract_model,
        contractModel: contractCtx?.contract_model,
        projectModel: project?.contract_model,
        companyModel: company?.contract_model || tenant?.contract_model,
        projectName: project?.name,
      }).model;
    } catch {
      /* keep string */
    }

    const useAraguaiaPersonVendors =
      isAraguaiaSaleContractModel(contractModelForCert) &&
      vendorParties.length > 0 &&
      !vendorParties.some((p) =>
        /R\s*R\s*NEG[OÓ]CIOS/i.test(String(p.signer_name || '')),
      );
    const useMundoNovoPersonVendors =
      isMundoNovoSaleContractModel(contractModelForCert) &&
      vendorParties.length > 0;
    const useEstrelaPersonVendors =
      isEstrelaDoSulSaleContractModel(contractModelForCert) &&
      vendorParties.length > 0;
    const estrelaVendorOrdered = useEstrelaPersonVendors
      ? sortEstrelaDoSulVendorParties(vendorParties, company || tenant)
      : vendorParties;

    const readPartyLocation = (p: (typeof parties)[number]) => {
      const data =
        p.signature_data && typeof p.signature_data === 'object'
          ? p.signature_data
          : {};
      return String(data.approx_location || '').trim() || null;
    };
    const readPartyUaField = (
      p: (typeof parties)[number],
      key: 'browser' | 'os' | 'device',
    ) => {
      const data =
        p.signature_data && typeof p.signature_data === 'object'
          ? p.signature_data
          : {};
      return String(data[key] || '').trim() || null;
    };

    const personVendorCards = useAraguaiaPersonVendors
      ? sortAraguaiaVendorParties(vendorParties).map((p) => {
          const lockedEmail = resolveAraguaiaVendorSignerEmail({
            cpf: p.signer_cpf,
            submittedEmail: p.signer_email,
          });
          const email =
            lockedEmail !== undefined
              ? lockedEmail
              : p.signer_email || null;
          return {
            name: String(p.signer_name || ''),
            cpf: p.signer_cpf,
            email,
            phone: p.signer_phone,
            signedAt: p.signed_at,
            ipAddress: p.ip_address,
            signatureHash: p.signature_hash,
            signatureEventId: readPartySignatureEventId(p),
            browser: readPartyUaField(p, 'browser'),
            os: readPartyUaField(p, 'os'),
            device: readPartyUaField(p, 'device'),
            approxLocation: readPartyLocation(p),
          };
        })
      : useMundoNovoPersonVendors
        ? sortMundoNovoVendorParties(vendorParties).map((p) => ({
            name: String(p.signer_name || ''),
            cpf: p.signer_cpf,
            email: p.signer_email || null,
            phone: p.signer_phone,
            signedAt: p.signed_at,
            ipAddress: p.ip_address,
            signatureHash: p.signature_hash,
            signatureEventId: readPartySignatureEventId(p),
            browser: readPartyUaField(p, 'browser'),
            os: readPartyUaField(p, 'os'),
            device: readPartyUaField(p, 'device'),
            approxLocation: readPartyLocation(p),
          }))
        : useEstrelaPersonVendors
          ? estrelaVendorOrdered.slice(1).map((p) => ({
              name: String(p.signer_name || ''),
              cpf: p.signer_cpf,
              email: p.signer_email || null,
              phone: p.signer_phone,
              signedAt: p.signed_at,
              ipAddress: p.ip_address,
              signatureHash: p.signature_hash,
              signatureEventId: readPartySignatureEventId(p),
              browser: readPartyUaField(p, 'browser'),
              os: readPartyUaField(p, 'os'),
              device: readPartyUaField(p, 'device'),
              approxLocation: readPartyLocation(p),
            }))
        : null;

    const intervenientParty = parties.find(
      (p) => String(p.role).toUpperCase() === 'INTERVENIENT',
    );
    let intervenientCard: {
      companyName: string;
      companyCnpj?: string | null;
      representativeName?: string | null;
      representativeCpf?: string | null;
      email?: string | null;
      phone?: string | null;
      signedAt?: string | null;
      ipAddress?: string | null;
      signatureHash?: string | null;
      browser?: string | null;
      os?: string | null;
      device?: string | null;
      approxLocation?: string | null;
      signatureEventId?: string | null;
    } | null = null;
    if (intervenientParty) {
      if (useMundoNovoPersonVendors) {
        const meta = readMundoNovoIntervenientFromSignatureData(
          intervenientParty.signature_data,
        );
        intervenientCard = {
          companyName:
            meta?.company_name ||
            String(intervenientParty.signer_name || '').trim() ||
            '—',
          companyCnpj:
            meta?.company_cnpj || intervenientParty.signer_cpf || null,
          representativeName: meta?.representative_name || null,
          representativeCpf: meta?.representative_cpf || null,
          email: intervenientParty.signer_email,
          phone: intervenientParty.signer_phone,
          signedAt: intervenientParty.signed_at,
          ipAddress: intervenientParty.ip_address,
          signatureHash: intervenientParty.signature_hash,
          signatureEventId: readPartySignatureEventId(intervenientParty),
          browser: readPartyUaField(intervenientParty, 'browser'),
          os: readPartyUaField(intervenientParty, 'os'),
          device: readPartyUaField(intervenientParty, 'device'),
          approxLocation: readPartyLocation(intervenientParty),
        };
      } else {
        const { readAraguaiaIntervenientFromSignatureData } = await import(
          '@/lib/araguaiaContractEsign'
        );
        const meta = readAraguaiaIntervenientFromSignatureData(
          intervenientParty.signature_data,
        );
        intervenientCard = {
          companyName:
            meta?.company_name ||
            String(intervenientParty.signer_name || '').trim() ||
            '—',
          companyCnpj:
            meta?.company_cnpj || intervenientParty.signer_cpf || null,
          representativeName: meta?.representative_name || null,
          representativeCpf: meta?.representative_cpf || null,
          email: intervenientParty.signer_email,
          phone: intervenientParty.signer_phone,
          signedAt: intervenientParty.signed_at,
          ipAddress: intervenientParty.ip_address,
          signatureHash: intervenientParty.signature_hash,
          signatureEventId: readPartySignatureEventId(intervenientParty),
          browser: readPartyUaField(intervenientParty, 'browser'),
          os: readPartyUaField(intervenientParty, 'os'),
          device: readPartyUaField(intervenientParty, 'device'),
          approxLocation: readPartyLocation(intervenientParty),
        };
      }
    }

    const witnessParties = parties
      .filter((p) => {
        const role = String(p.role).toUpperCase();
        return role === 'WITNESS_1' || role === 'WITNESS_2';
      })
      .sort((a, b) =>
        String(a.role).toUpperCase().localeCompare(String(b.role).toUpperCase()),
      );
    const witnessCards =
      witnessParties.length > 0
        ? witnessParties.map((p) => ({
            role: String(p.role).toUpperCase(),
            name: String(p.signer_name || ''),
            cpf: p.signer_cpf,
            email: p.signer_email,
            phone: p.signer_phone,
            signedAt: p.signed_at,
            ipAddress: p.ip_address,
            signatureHash: p.signature_hash,
            signatureEventId: readPartySignatureEventId(p),
            browser: readPartyUaField(p, 'browser'),
            os: readPartyUaField(p, 'os'),
            device: readPartyUaField(p, 'device'),
            approxLocation: readPartyLocation(p),
          }))
        : null;

    if (parties.length > 0) {
      const useAraguaiaElectronicBlock =
        isAraguaiaSaleContractModel(contractModelForCert) &&
        canProduceElectronicSignedContractDocument(
          signature.signature_status,
        );
      const useMundoNovoElectronicBlock =
        isMundoNovoSaleContractModel(contractModelForCert) &&
        canProduceElectronicSignedContractDocument(
          signature.signature_status,
        );

      if (lfEstrela) {
        // LF ESTRELA: carimbos são overlay no PDF físico. Não injetar HTML.
      } else if (useAraguaiaElectronicBlock) {
        // ELECTRONIC_SIGNED: substitui linhas físicas; certificado detalhado à parte.
        const { applyAraguaiaElectronicSignaturesToContractHtml } =
          await import('@/lib/araguaiaContractElectronicSignatures');
        html = applyAraguaiaElectronicSignaturesToContractHtml(html, parties);
      } else if (useMundoNovoElectronicBlock) {
        const { applyMundoNovoElectronicSignaturesToContractHtml } =
          await import('@/lib/mundoNovoContractElectronicSignatures');
        html = applyMundoNovoElectronicSignaturesToContractHtml(html, parties);
      } else {
        // Modelos clássicos / multi-party: selos sobre slots (sem alterar ARAGUAIA V2).
        let stamps = buildElectronicStampsFromSignatureParties({
            parties,
            buyerNameFallback: buyerParty?.signer_name || buyerName,
            vendorNameFallback:
              signature.vendor_signer_name ||
              vendorParty?.signer_name ||
              seller.representative,
            legacyBuyerSignedAt: signature.signed_at,
            legacyVendorSignedAt: signature.vendor_signed_at,
            legacyVendorSigned: Boolean(signature.vendor_signed_at),
            legacyBuyerSigned:
              !parties.some(
                (p) => String(p.role).toUpperCase() === 'LEGAL_REPRESENTATIVE',
              ) &&
              (String(buyerParty?.status || '').toUpperCase() === 'SIGNED' ||
                Boolean(signature.signed_at)),
          });
        if (isEstrelaDoSulSaleContractModel(contractModelForCert) && estrelaVendorOrdered.length > 0) {
          const vendorStamps = estrelaVendorOrdered.map((p, index) => ({
            role: 'SELLER' as const,
            roleMarker: 'VENDEDOR(A)',
            slotClass: `signature-slot-vendor-${index + 1}`,
            signerName: String(p.signer_name || '').trim(),
            signedAt: p.signed_at,
            signed:
              String(p.status || '').toUpperCase() === 'SIGNED' &&
              Boolean(p.signed_at),
          }));
          const witnessStamps = witnessParties.map((p) => {
            const roleKey = String(p.role).toUpperCase();
            const isSecond = roleKey.includes('2');
            return {
              role: 'WITNESS' as const,
              roleMarker: isSecond ? 'TESTEMUNHA 2' : 'TESTEMUNHA 1',
              slotClass: isSecond
                ? 'signature-slot-witness-2'
                : 'signature-slot-witness-1',
              signerName: String(p.signer_name || '').trim(),
              signedAt: p.signed_at,
              signed:
                String(p.status || '').toUpperCase() === 'SIGNED' &&
                Boolean(p.signed_at),
            };
          });
          stamps = stamps
            .filter((s) => s.role !== 'SELLER')
            .concat(vendorStamps, witnessStamps);
        }
        html = applyElectronicSignatureStampsToContractHtml(html, stamps);
        if (isEstrelaDoSulSaleContractModel(contractModelForCert)) {
          // Capa + instrumento: o stamper preenche o primeiro slot livre de cada papel.
          html = applyElectronicSignatureStampsToContractHtml(html, stamps);
        }
      }
    } else if (!lfEstrela) {
      html = stripManualContractSignaturesForSignedPdf(html);
    }

    const clientEvidence = readClientEvidenceFromRow(
      signature as unknown as Record<string, unknown>,
    );
    const vendorEvidence = readVendorEvidenceFromRow(
      signature as unknown as Record<string, unknown>,
    );
    const legacyAutoVendor = isSaleLegacyAutoSigned(
      signature.signature_status,
      signature.vendor_signed_at,
    );

    const companyVendorParty = useEstrelaPersonVendors ? estrelaVendorOrdered[0] || null : null;

    const certificateHtml = await buildSaleContractSignatureCertificateHtmlWithQr({
      contractNumber,
      projectName: String(
        project?.name || contractCtx?.project_name_snapshot || '',
      ),
      quadra,
      lote,
      buyerName,
      buyerDocument,
      signerEmail: signature.signer_email,
      signerPhone: clientEvidence.phone !== 'Não informado' ? clientEvidence.phone : null,
      companyName,
      companyCnpj: String(company?.cnpj || tenant?.cnpj || ''),
      representativeName: companyVendorParty
        ? String(companyVendorParty.signer_name || seller.representative || '')
        : legacyAutoVendor
          ? seller.representative
          : signature.vendor_signer_name || seller.representative,
      representativeCpf: companyVendorParty
        ? companyVendorParty.signer_cpf || seller.representativeCpf
        : legacyAutoVendor
          ? seller.representativeCpf
          : signature.vendor_signer_document || seller.representativeCpf,
      vendorDocumentLabel: companyVendorParty?.signer_cpf || seller.representativeCpf ? 'CPF' : 'CNPJ',
      signatureStatus: 'ASSINADO ELETRONICAMENTE',
      signedAt: signature.signed_at,
      viewedAt: signature.viewed_at,
      ipAddress: signature.ip_address,
      browser: clientEvidence.browser,
      os: clientEvidence.os,
      device: clientEvidence.device,
      approxLocation: clientEvidence.location,
      signatureEventId: clientEvidence.signatureEventId,
      vendorIpAddress: companyVendorParty
        ? companyVendorParty.ip_address
        : legacyAutoVendor
          ? signature.ip_address
          : signature.vendor_ip_address,
      vendorSignedAt: companyVendorParty
        ? companyVendorParty.signed_at
        : legacyAutoVendor
          ? signature.signed_at
          : signature.vendor_signed_at,
      vendorEmail: companyVendorParty
        ? companyVendorParty.signer_email
        : legacyAutoVendor
          ? null
          : signature.vendor_signer_email,
      vendorPhone: legacyAutoVendor ? null : vendorEvidence.phone,
      vendorBrowser: legacyAutoVendor ? null : vendorEvidence.browser,
      vendorOs: legacyAutoVendor ? null : vendorEvidence.os,
      vendorDevice: legacyAutoVendor ? null : vendorEvidence.device,
      vendorApproxLocation: legacyAutoVendor ? null : vendorEvidence.location,
      vendorSignatureEventId: legacyAutoVendor
        ? null
        : vendorEvidence.signatureEventId,
      legacyAutoVendor,
      signatureToken: signature.signature_token,
      signatureHash: signature.signature_hash,
      vendorSignatureHash: signature.vendor_signature_hash,
      signatureUrl: signature.signature_url,
      publicUrl: resolveSaleContractCertificatePublicUrl(
        signature.signature_token,
        signature.signature_url,
        signature.validation_public_url,
      ),
      validationPublicUrl: signature.validation_public_url,
      issuedAt: String(signature.vendor_signed_at || contractRow.created_at || contractCtx?.created_at || ''),
      documentVersion: Number(contractRow.version || contractCtx?.version || 1),
      uniqueId: signature.id,
      historyEvents: buildSaleSignatureHistory(signature),
      spouseName: spouseParty?.signer_name || null,
      spouseDocument: spouseParty?.signer_cpf || null,
      spouseEmail: spouseParty?.signer_email || null,
      spousePhone: spouseParty?.signer_phone || null,
      spouseSignedAt: spouseParty?.signed_at || null,
      spouseIpAddress: spouseParty?.ip_address || null,
      spouseSignatureHash: spouseParty?.signature_hash || null,
      spouseSignatureEventId: spouseParty
        ? readPartySignatureEventId(spouseParty)
        : null,
      buyerSignatureEventId: buyerParty
        ? readPartySignatureEventId(buyerParty)
        : null,
      buyerLegalRepresentativeCards: parties
        .filter(
          (p) =>
            String(p.role).toUpperCase() === 'LEGAL_REPRESENTATIVE' &&
            String(p.status).toUpperCase() === 'SIGNED',
        )
        .map((p) => ({
          name: String(p.signer_name || ''),
          cpf: p.signer_cpf,
          roleTitle:
            readBuyerRepresentatives(
              (ctx?.customer as Record<string, unknown> | null) || null,
            ).find(
              (rep) =>
                onlyDigits(rep.cpf) === onlyDigits(String(p.signer_cpf || '')),
            )?.role_title || null,
          email: p.signer_email,
          phone: p.signer_phone,
          signedAt: p.signed_at,
          ipAddress: p.ip_address,
          signatureHash: p.signature_hash,
          signatureEventId: readPartySignatureEventId(p),
          browser: readPartyUaField(p, 'browser'),
          os: readPartyUaField(p, 'os'),
          device: readPartyUaField(p, 'device'),
          approxLocation: readPartyLocation(p),
        })),
      personVendorCards,
      keepCompanyVendorCard: useEstrelaPersonVendors,
      intervenientCard,
      witnessCards,
      omitPartyEvidenceCards: isMundoNovoSaleContractModel(contractModelForCert),
    });
    if (lfEstrela) {
      lfCertificateHtml = certificateHtml;
    } else {
      html = isEstrelaDoSulSaleContractModel(contractModelForCert)
        ? insertCertificateAfterEstrelaInstrumentPack(html, certificateHtml)
        : html + certificateHtml;

      if (
        isMundoNovoSaleContractModel(contractModelForCert) &&
        html.includes('data-signature-mode="ELECTRONIC_SIGNED"')
      ) {
        const { applyMundoNovoElectronicCertificateNewPage } = await import(
          '@/lib/mundoNovoContractElectronicSignatures'
        );
        html = applyMundoNovoElectronicCertificateNewPage(html);
      }

      // Rodapé institucional só no final absoluto (após certificado), nunca entre assinaturas e evidências.
      const moved = extractContractInstitutionalFooter(html);
      html = moved.html + (moved.footerHtml || '');
    }
  }

  try {
    const { buildContractPdfChromeFromTenant } = await import(
      '@/lib/contractPdfPostProcess'
    );
    const chromeTenant = isEstrelaDoSulSaleContractModel(contractModelForCert)
      ? { ...(tenant || {}), contract_model: 'ESTRELA_DO_SUL' }
      : tenant;
    const chrome = buildContractPdfChromeFromTenant(
      chromeTenant,
      contractNumber,
      logoBase64,
    );
    if (lfEstrela) {
      const { buildLfEstrelaSignedSaleContractPdf } = await import(
        '@/lib/lfEstrelaSignedPdf'
      );
      const saleId = String(
        contractRow.sale_id || options?.signContext?.contract?.sale_id || '',
      ).trim();
      console.info('[LF SIGNED PDF STAGE]', {
        stage: 'physical_pdf_lookup',
        requestedContractId: contractId,
        lookupContractId: contractId,
        signatureProcessId: signatureProcessId || null,
        saleId: saleId || null,
      });
      const pdf = await buildLfEstrelaSignedSaleContractPdf({
        supabaseAdmin,
        contractId,
        contractNumber,
        tenantId,
        tenant,
        company:
          (options?.signContext?.company as Record<string, unknown> | null) ||
          tenant,
        originalHtml,
        chrome,
        signature: options?.signature || null,
        certificateHtml: lfCertificateHtml,
        saleId,
        version: Number(contractRow.version || 0) || null,
        projectId: String(contractRow.project_id || '').trim() || null,
        lotId: String(contractRow.block_id || '').trim() || null,
        buyerId: String(contractRow.customer_id || '').trim() || null,
      });
      console.info('[LF SIGNED PDF STAGE]', {
        stage: 'append',
        requestedContractId: contractId,
        pagesHint: pdf.byteLength,
      });
      return { pdf, contractNumber };
    }

    const pdf =
      isMundoNovoSaleContractModel(contractModelForCert) &&
      html.includes('data-signature-mode="ELECTRONIC_SIGNED"')
        ? await (
            await import('@/lib/mundoNovoContractSignedPdf')
          ).buildMundoNovoElectronicSignedPdfFromHtml(html, chrome)
        : await buildSaleContractPdfFromHtml(html, chrome);

    return { pdf, contractNumber };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`loadSaleContractPdfForSign: ${message}`);
  }
}

export async function getLatestSignedSaleSignature(
  supabaseAdmin: SupabaseClient,
  contractId: string,
): Promise<ContractSignatureRow | null> {
  const { getContractSignedParties } = await import(
    '@/lib/saleContractSignedParties'
  );
  const { data } = await supabaseAdmin
    .from('contracts')
    .select('id, sale_id, regenerated_from, contract_number')
    .eq('id', contractId)
    .maybeSingle();
  const row = (data || {}) as {
    sale_id?: string | null;
    regenerated_from?: string | null;
    contract_number?: string | null;
  };
  const resolved = await getContractSignedParties(supabaseAdmin, contractId, {
    saleId: row.sale_id || null,
    regeneratedFrom: row.regenerated_from || null,
    contractNumber: row.contract_number || null,
  });
  return resolved.process;
}

export async function loadSaleSignPageContext(
  supabaseAdmin: SupabaseClient,
  signature: ContractSignatureRow,
  options?: { documentContractId?: string | null },
): Promise<{
  contract: Record<string, unknown>;
  customer: Record<string, unknown> | null;
  block: Record<string, unknown> | null;
  project: Record<string, unknown> | null;
  company: Record<string, unknown> | null;
}> {
  const signatureProcessId = String(signature.id || '').trim();
  const lookupContractId = String(
    options?.documentContractId || signature.contract_id || '',
  ).trim();

  console.info('[LF SIGNED PDF CONTRACT LOOKUP]', {
    requestedContractId: String(options?.documentContractId || signature.contract_id || ''),
    lookupContractId,
    signatureProcessId,
    saleId: null,
    physicalPdfContractId: lookupContractId,
    regeneratedFrom: null,
    stage: 'contract_lookup',
  });

  if (!lookupContractId) {
    throw new SaleContractSignatureError(
      `[stage=contract_lookup] Contrato não encontrado. lookupContractId vazio (signatureProcessId=${signatureProcessId}).`,
    );
  }
  if (signatureProcessId && lookupContractId === signatureProcessId) {
    throw new SaleContractSignatureError(
      `[stage=contract_lookup] Contrato não encontrado. lookup usou o ID do processo de assinatura (${signatureProcessId}) em vez de contracts.id.`,
    );
  }

  const { data: contract, error } = await supabaseAdmin
    .from('contracts')
    .select('*')
    .eq('id', lookupContractId)
    .maybeSingle();

  if (error || !contract) {
    throw new SaleContractSignatureError(
      `[stage=contract_lookup] Contrato não encontrado. lookupContractId=${lookupContractId} signatureProcessId=${signatureProcessId} supabase=${error?.message || 'sem linha'}.`,
    );
  }

  const contractRow = contract as Record<string, unknown>;
  const tenantId = String(contractRow.tenant_id || contractRow.company_id || '');

  const [{ data: company }, { data: customer }, { data: block }] = await Promise.all([
    tenantId
      ? supabaseAdmin.from('companies').select('id, name, cnpj, fantasy_name').eq('id', tenantId).maybeSingle()
      : Promise.resolve({ data: null }),
    contractRow.customer_id
      ? supabaseAdmin.from('customers').select('*').eq('id', contractRow.customer_id as string).maybeSingle()
      : Promise.resolve({ data: null }),
    contractRow.block_id
      ? supabaseAdmin.from('blocks').select('*').eq('id', contractRow.block_id as string).maybeSingle()
      : Promise.resolve({ data: null }),
  ]);

  let project = null;
  const projectId =
    contractRow.project_id ||
    (block as Record<string, unknown> | null)?.project_id;
  if (projectId) {
    const { data } = await supabaseAdmin
      .from('projects')
      .select('id, name')
      .eq('id', projectId as string)
      .maybeSingle();
    project = data;
  }

  return {
    contract: contractRow,
    customer: (customer as Record<string, unknown>) || null,
    block: (block as Record<string, unknown>) || null,
    project: (project as Record<string, unknown>) || null,
    company: (company as Record<string, unknown>) || null,
  };
}
