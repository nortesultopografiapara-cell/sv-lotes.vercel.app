/**
 * Serviço server-side do Termo Aditivo de Alteração de Vencimentos.
 * Reutiliza o motor de assinatura (contract_signatures / parties / /sign/sale),
 * a numeração de documentos da venda, o Storage `sale-documents` e o Chromium
 * dos termos. O financeiro só é alterado pela RPC atômica
 * `apply_sale_due_date_amendment`, depois de todas as assinaturas.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { normalizeSellerFromCompany } from '@/lib/contractSeller';
import { onlyDigits } from '@/lib/inputMasks';
import { isEstrelaInternalCompanyVendorParty } from '@/lib/estrelaDoSulContractEsign';
import { pickCustomerPhoneForSignature } from '@/lib/saleContractPublicSignUi';
import {
  DUE_DATE_AMENDMENT_SIGNED_DOCUMENT_TYPE,
  isAncillarySaleSignature,
  isCanceledSaleContractStatus,
  isSignedSaleContractStatus,
} from '@/lib/saleContractSignatureDocumentType';
import { SaleContractSignatureError } from '@/lib/saleContractSignatureErrors';
import {
  insertSignatureParty,
  listSignatureParties,
  toPublicPartyViews,
} from '@/lib/saleContractSignatureParties';
import {
  computeAggregateSaleSignatureStatus,
  toPartyStatusSnapshots,
} from '@/lib/saleContractSignaturePartyStatus';
import type { ContractSignaturePartyRow } from '@/lib/saleContractSignaturePartyTypes';
import { saleSignaturePartyRoleLabel } from '@/lib/saleContractSignaturePartyTypes';
import type { ContractSignatureRow } from '@/lib/saleContractSignatureService';
import { saleSignatureStatusLabel } from '@/lib/saleContractSignatureStatus';
import { buildSaleSignUrl } from '@/lib/saleContractUrls';
import { generateSignatureToken, signatureExpiresAt } from '@/lib/saasContractSignatureService';
import {
  buildUploadStoragePathForSale,
  createSystemGeneratedSaleDocumentMetadata,
  type SaleContextForDocuments,
} from '@/lib/saleDocumentService';
import { SALE_DOCUMENTS_STORAGE_BUCKET } from '@/lib/saleDocuments';
import { logSignatureEvent } from '@/lib/signatureEventService';
import { buildSignatureVerifyUrl } from '@/lib/signatureVerifyUrls';
import { hashTerminationDocumentHtml } from '@/lib/termination-documents/hash';
import { allocateSaleOperationDocumentNumber } from '@/lib/termination-documents/numbering';
import { renderTerminationHtmlToPdf } from '@/lib/termination-documents/pdf';
import {
  assessDueDateAmendmentEligibility,
  buildDueDateAmendmentPlan,
  todayIsoSaoPaulo,
  validateAmendmentReason,
  validateNewFirstDueDate,
  type AmendmentReceiptRow,
  type AmendmentSaleRow,
} from '@/lib/saleDueDateAmendment/plan';
import { buildDueDateAmendmentHtml } from '@/lib/saleDueDateAmendment/template';
import {
  DUE_DATE_AMENDMENT_DOCUMENT_PREFIX,
  DUE_DATE_AMENDMENT_MESSAGES,
  DUE_DATE_AMENDMENT_SALE_DOCUMENT_TYPE,
  DUE_DATE_AMENDMENT_SIGNED_SALE_DOCUMENT_TYPE,
  DUE_DATE_AMENDMENT_TITLE,
  dueDateAmendmentStatusLabel,
  isDueDateAmendmentCancellable,
  isDueDateAmendmentFeatureEnabled,
  isDueDateAmendmentInFlight,
  type DueDateAmendmentPlan,
  type DueDateAmendmentSigner,
  type DueDateAmendmentStatus,
} from '@/lib/saleDueDateAmendment/types';

export class DueDateAmendmentError extends Error {
  code: string;
  status: number;

  constructor(message: string, code: string, status = 409) {
    super(message);
    this.name = 'DueDateAmendmentError';
    this.code = code;
    this.status = status;
  }
}

export type DueDateAmendmentRow = {
  id: string;
  company_id: string;
  sale_id: string;
  contract_id: string;
  customer_id: string | null;
  project_id: string | null;
  block_id: string | null;
  status: DueDateAmendmentStatus;
  reason: string;
  old_first_due_date: string;
  new_first_due_date: string;
  old_last_due_date: string | null;
  new_last_due_date: string | null;
  installments_count: number;
  plan: DueDateAmendmentPlan;
  plan_hash: string | null;
  document_number: string | null;
  html_snapshot: string | null;
  content_hash: string | null;
  document_id: string | null;
  signed_document_id: string | null;
  signature_id: string | null;
  operator_user_id: string;
  generated_at: string | null;
  sent_at: string | null;
  signed_at: string | null;
  applied_at: string | null;
  apply_attempts: number;
  last_apply_attempt_at: string | null;
  apply_error_code: string | null;
  apply_error: string | null;
  cancelled_at: string | null;
  cancel_reason: string | null;
  created_at: string;
};

type SignerSource = DueDateAmendmentSigner & {
  phone: string | null;
  email: string | null;
  withPublicToken: boolean;
  signatureData: Record<string, unknown> | null;
};

type SaleAmendmentContext = {
  sale: Record<string, unknown>;
  companyId: string;
  contract: Record<string, unknown> | null;
  contractSigned: boolean;
  contractSignedAt: string | null;
  receipts: AmendmentReceiptRow[];
  balloonCount: number;
  chargeBlockReason: string | null;
  inFlight: DueDateAmendmentRow | null;
  signers: SignerSource[];
};

const AMENDMENT_COLUMNS = '*';

const PARTY_STATIC_DATA_KEYS = new Set([
  'internalAdminSign',
  'estrelaCompanyVendor',
  'party_kind',
  'company_name',
  'company_cnpj',
  'representative_name',
  'representative_cpf',
  'order',
  'vendor_order',
]);

function str(value: unknown): string {
  return String(value ?? '').trim();
}

function staticPartyData(data: unknown): Record<string, unknown> | null {
  if (!data || typeof data !== 'object') return null;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data as Record<string, unknown>)) {
    if (PARTY_STATIC_DATA_KEYS.has(key)) out[key] = value;
  }
  return Object.keys(out).length ? out : null;
}

function isMissingRelation(message: string): boolean {
  return /does not exist|schema cache|Could not find the (table|function)/i.test(message);
}

async function loadSale(admin: SupabaseClient, saleId: string, companyId: string) {
  const { data, error } = await admin.from('sales').select('*').eq('id', saleId).maybeSingle();
  if (error) throw new DueDateAmendmentError(DUE_DATE_AMENDMENT_MESSAGES.inconclusive, 'SALE_LOAD_FAILED', 500);
  if (!data) throw new DueDateAmendmentError('Venda não encontrada.', 'SALE_NOT_FOUND', 404);
  const sale = data as Record<string, unknown>;
  const saleCompany = str(sale.company_id || sale.tenant_id);
  if (!saleCompany || (saleCompany !== companyId && str(sale.tenant_id) !== companyId)) {
    throw new DueDateAmendmentError('A venda não pertence a esta empresa.', 'TENANT_MISMATCH', 403);
  }
  return sale;
}

async function loadCurrentContract(
  admin: SupabaseClient,
  saleId: string,
): Promise<Record<string, unknown> | null> {
  const { data, error } = await admin
    .from('contracts')
    .select('*')
    .eq('sale_id', saleId)
    .order('created_at', { ascending: false });
  if (error) throw new DueDateAmendmentError(DUE_DATE_AMENDMENT_MESSAGES.inconclusive, 'CONTRACT_LOAD_FAILED', 500);
  const rows = (data || []) as Array<Record<string, unknown>>;
  const live = rows.filter((row) => {
    const st = str(row.status).toLowerCase();
    return !isCanceledSaleContractStatus(st) && st !== 'superseded';
  });
  return live.find((row) => row.is_current === true) || live.find((row) => row.is_current !== false) || null;
}

async function loadOriginalSignedProcess(
  admin: SupabaseClient,
  contractId: string,
): Promise<ContractSignatureRow | null> {
  const { data } = await admin
    .from('contract_signatures')
    .select('*')
    .eq('contract_id', contractId)
    .eq('signature_status', 'SIGNED')
    .order('created_at', { ascending: false });
  const rows = ((data || []) as ContractSignatureRow[]).filter((row) => !isAncillarySaleSignature(row));
  return rows[0] || null;
}

async function resolveOriginalSigners(
  admin: SupabaseClient,
  input: {
    contract: Record<string, unknown>;
    signature: ContractSignatureRow | null;
    company: Record<string, unknown> | null;
    customer: Record<string, unknown> | null;
  },
): Promise<SignerSource[]> {
  const { signature } = input;
  if (!signature) return [];
  const parties = await listSignatureParties(admin, signature.id);
  const customerEmail = str(input.customer?.email || input.customer?.contact_email) || null;
  const customerPhone = input.customer ? pickCustomerPhoneForSignature(input.customer) || null : null;
  const contractModel = str(
    input.contract.sale_contract_model || input.contract.contract_model || input.company?.contract_model,
  );

  if (parties.length > 0) {
    return parties
      .filter((p) => {
        const role = str(p.role).toUpperCase();
        return role !== 'WITNESS_1' && role !== 'WITNESS_2' && str(p.status).toUpperCase() === 'SIGNED';
      })
      .map((p) => {
        const role = str(p.role).toUpperCase();
        const internal =
          role === 'INTERVENIENT' ||
          isEstrelaInternalCompanyVendorParty(p, parties, {
            contractModel,
            company: input.company,
          });
        const hadPublicLink = Boolean(p.signature_token_hash || p.signature_url);
        return {
          role,
          name: str(p.signer_name),
          document: onlyDigits(str(p.signer_cpf)),
          phone: str(p.signer_phone) || (role === 'BUYER' ? customerPhone : null),
          email: str(p.signer_email) || (role === 'BUYER' ? customerEmail : null),
          withPublicToken: role === 'BUYER' || role === 'SPOUSE' ? true : !internal && hadPublicLink,
          signatureData: staticPartyData(p.signature_data),
        };
      });
  }

  const legacy: SignerSource[] = [];
  if (str(signature.signer_name)) {
    legacy.push({
      role: 'BUYER',
      name: str(signature.signer_name),
      document: onlyDigits(str(signature.signer_document)),
      phone: customerPhone,
      email: str(signature.signer_email) || customerEmail,
      withPublicToken: true,
      signatureData: null,
    });
  }
  if (str(signature.vendor_signer_name)) {
    legacy.push({
      role: 'VENDOR',
      name: str(signature.vendor_signer_name),
      document: onlyDigits(str(signature.vendor_signer_document)),
      phone: null,
      email: str(signature.vendor_signer_email) || null,
      withPublicToken: false,
      signatureData: null,
    });
  }
  return legacy;
}

async function loadInFlightAmendment(
  admin: SupabaseClient,
  saleId: string,
): Promise<DueDateAmendmentRow | null> {
  const { data, error } = await admin
    .from('sale_due_date_amendments')
    .select(AMENDMENT_COLUMNS)
    .eq('sale_id', saleId)
    .in('status', ['DRAFT', 'GENERATED', 'AWAITING_SIGNATURE', 'SIGNED_PENDING_APPLY', 'APPLY_BLOCKED'])
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) {
    if (isMissingRelation(error.message)) {
      throw new DueDateAmendmentError(
        'O aditivo de vencimentos ainda não está instalado neste ambiente (migration pendente).',
        'MIGRATION_REQUIRED',
        503,
      );
    }
    throw new DueDateAmendmentError(DUE_DATE_AMENDMENT_MESSAGES.inconclusive, 'AMENDMENT_LOAD_FAILED', 500);
  }
  return (data as DueDateAmendmentRow) || null;
}

async function loadSaleAmendmentContext(
  admin: SupabaseClient,
  input: { saleId: string; companyId: string },
): Promise<SaleAmendmentContext> {
  const sale = await loadSale(admin, input.saleId, input.companyId);
  const contract = await loadCurrentContract(admin, input.saleId);

  const [receiptsRes, balloonsRes, chargeRes, inFlight, companyRes, customerRes] = await Promise.all([
    admin
      .from('finance_receipts')
      .select('id, installment_number, amount, due_date, status, paid_at, paid_amount, schedule_group')
      .eq('sale_id', input.saleId),
    admin
      .from('sale_balloon_installments')
      .select('id', { count: 'exact', head: true })
      .eq('sale_id', input.saleId),
    admin.rpc('sale_finance_charge_activity_block_reason', { p_sale_id: input.saleId }),
    loadInFlightAmendment(admin, input.saleId),
    admin.from('companies').select('*').eq('id', input.companyId).maybeSingle(),
    sale.customer_id
      ? admin.from('customers').select('*').eq('id', str(sale.customer_id)).maybeSingle()
      : Promise.resolve({ data: null, error: null }),
  ]);

  if (receiptsRes.error) {
    throw new DueDateAmendmentError(DUE_DATE_AMENDMENT_MESSAGES.inconclusive, 'RECEIPTS_INCONCLUSIVE', 409);
  }
  let balloonCount = 0;
  if (balloonsRes.error) {
    if (!isMissingRelation(balloonsRes.error.message)) {
      throw new DueDateAmendmentError(DUE_DATE_AMENDMENT_MESSAGES.inconclusive, 'BALLOONS_INCONCLUSIVE', 409);
    }
  } else {
    balloonCount = Number(balloonsRes.count || 0);
  }
  if (chargeRes.error) {
    throw new DueDateAmendmentError(DUE_DATE_AMENDMENT_MESSAGES.inconclusive, 'CHARGES_INCONCLUSIVE', 409);
  }

  const company = (companyRes.data as Record<string, unknown> | null) || null;
  const customer = (customerRes.data as Record<string, unknown> | null) || null;
  const signature = contract ? await loadOriginalSignedProcess(admin, str(contract.id)) : null;
  const contractSigned = Boolean(
    contract &&
      (isSignedSaleContractStatus(str(contract.status)) ||
        str(contract.signature_status).toUpperCase() === 'SIGNED' ||
        signature),
  );
  const signers = contract
    ? await resolveOriginalSigners(admin, { contract, signature, company, customer })
    : [];

  return {
    sale,
    companyId: input.companyId,
    contract,
    contractSigned,
    contractSignedAt:
      str(signature?.vendor_signed_at || signature?.signed_at || contract?.signed_at) || null,
    receipts: (receiptsRes.data || []) as AmendmentReceiptRow[],
    balloonCount,
    chargeBlockReason: chargeRes.data ? String(chargeRes.data) : null,
    inFlight,
    signers,
  };
}

function eligibilityFor(ctx: SaleAmendmentContext) {
  const contract = ctx.contract;
  return assessDueDateAmendmentEligibility({
    sale: ctx.sale as AmendmentSaleRow,
    companyId: ctx.companyId,
    contract: contract
      ? {
          id: str(contract.id),
          number: str(contract.contract_number),
          signed: ctx.contractSigned,
          current: contract.is_current !== false,
          cancelled: isCanceledSaleContractStatus(str(contract.status)),
        }
      : null,
    receipts: ctx.receipts,
    balloonCount: ctx.balloonCount,
    chargeBlockReason: ctx.chargeBlockReason,
    inFlight: Boolean(ctx.inFlight),
    signers: ctx.signers,
  });
}

export type DueDateAmendmentPreview = {
  ok: true;
  plan: DueDateAmendmentPlan;
};

export async function previewDueDateAmendment(
  admin: SupabaseClient,
  input: { saleId: string; companyId: string; newFirstDueDate: string; reason?: string | null },
): Promise<DueDateAmendmentPreview> {
  const ctx = await loadSaleAmendmentContext(admin, input);
  return { ok: true, plan: buildPlanOrThrow(ctx, input.newFirstDueDate, input.reason ?? null) };
}

function buildPlanOrThrow(
  ctx: SaleAmendmentContext,
  newFirstDueDate: string,
  reason: string | null,
): DueDateAmendmentPlan {
  const eligibility = eligibilityFor(ctx);
  if (!eligibility.ok) {
    throw new DueDateAmendmentError(eligibility.message, eligibility.code.toUpperCase(), 409);
  }
  const dateBlock = validateNewFirstDueDate({
    newFirstDueDate,
    oldFirstDueDate: eligibility.oldFirstDueDate,
    today: todayIsoSaoPaulo(),
  });
  if (dateBlock) throw new DueDateAmendmentError(dateBlock.message, dateBlock.code.toUpperCase(), 400);
  if (reason !== null) {
    const reasonBlock = validateAmendmentReason(reason);
    if (reasonBlock) throw new DueDateAmendmentError(reasonBlock.message, 'REASON_REQUIRED', 400);
  }
  const contract = ctx.contract as Record<string, unknown>;
  return buildDueDateAmendmentPlan({
    eligibility,
    sale: ctx.sale as AmendmentSaleRow,
    companyId: ctx.companyId,
    contract: { id: str(contract.id), number: str(contract.contract_number) },
    newFirstDueDate: newFirstDueDate.slice(0, 10),
    signers: ctx.signers,
  });
}

export async function createDueDateAmendment(
  admin: SupabaseClient,
  input: {
    saleId: string;
    companyId: string;
    operatorUserId: string;
    newFirstDueDate: string;
    reason: string;
    idempotencyKey?: string | null;
  },
): Promise<DueDateAmendmentRow> {
  const ctx = await loadSaleAmendmentContext(admin, input);
  const plan = buildPlanOrThrow(ctx, input.newFirstDueDate, input.reason);
  const sale = ctx.sale;

  const { data, error } = await admin.rpc('create_sale_due_date_amendment', {
    p_payload: {
      sale_id: input.saleId,
      company_id: input.companyId,
      contract_id: plan.contractId,
      customer_id: str(sale.customer_id) || null,
      project_id: str(sale.project_id) || null,
      block_id: str(sale.block_id) || null,
      reason: input.reason.trim(),
      operator_user_id: input.operatorUserId,
      idempotency_key: str(input.idempotencyKey) || null,
      plan,
    },
  });
  if (error) {
    if (isMissingRelation(error.message)) {
      throw new DueDateAmendmentError(
        'O aditivo de vencimentos ainda não está instalado neste ambiente (migration pendente).',
        'MIGRATION_REQUIRED',
        503,
      );
    }
    throw new DueDateAmendmentError(
      'Não foi possível registrar o aditivo. Nenhuma alteração foi feita.',
      'CREATE_FAILED',
      500,
    );
  }
  const result = (data || {}) as { ok?: boolean; id?: string; code?: string; message?: string };
  if (!result.ok || !result.id) {
    throw new DueDateAmendmentError(
      result.message || DUE_DATE_AMENDMENT_MESSAGES.inconclusive,
      String(result.code || 'CREATE_BLOCKED').toUpperCase(),
      409,
    );
  }

  await generateDueDateAmendmentDocument(admin, {
    amendmentId: result.id,
    companyId: input.companyId,
  });
  return loadAmendmentOrThrow(admin, result.id, input.companyId);
}

export async function loadAmendmentOrThrow(
  admin: SupabaseClient,
  amendmentId: string,
  companyId: string,
): Promise<DueDateAmendmentRow> {
  const { data, error } = await admin
    .from('sale_due_date_amendments')
    .select(AMENDMENT_COLUMNS)
    .eq('id', amendmentId)
    .maybeSingle();
  if (error || !data) {
    throw new DueDateAmendmentError('Aditivo não encontrado.', 'NOT_FOUND', 404);
  }
  const row = data as DueDateAmendmentRow;
  if (row.company_id !== companyId) {
    throw new DueDateAmendmentError('Aditivo não encontrado.', 'NOT_FOUND', 404);
  }
  return row;
}

async function fetchLogoDataUrl(url: string | null | undefined): Promise<string | null> {
  const src = str(url);
  if (!src) return null;
  if (/^data:image\//i.test(src)) return src.length < 2_000_000 ? src : null;
  if (!/^https:\/\//i.test(src)) return null;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    const res = await fetch(src, { signal: controller.signal });
    clearTimeout(timer);
    if (!res.ok) return null;
    const type = str(res.headers.get('content-type')).split(';')[0].toLowerCase();
    if (!type.startsWith('image/')) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength > 1_500_000) return null;
    return `data:${type};base64,${buf.toString('base64')}`;
  } catch {
    return null;
  }
}

async function buildAmendmentHtml(
  admin: SupabaseClient,
  row: DueDateAmendmentRow,
  documentNumber: string,
): Promise<string> {
  const [companyRes, projectRes, blockRes, contractRes] = await Promise.all([
    admin.from('companies').select('*').eq('id', row.company_id).maybeSingle(),
    row.project_id
      ? admin.from('projects').select('id, name').eq('id', row.project_id).maybeSingle()
      : Promise.resolve({ data: null }),
    row.block_id
      ? admin.from('blocks').select('*').eq('id', row.block_id).maybeSingle()
      : Promise.resolve({ data: null }),
    admin.from('contracts').select('*').eq('id', row.contract_id).maybeSingle(),
  ]);
  const company = (companyRes.data as Record<string, unknown> | null) || {};
  const block = (blockRes.data as Record<string, unknown> | null) || null;
  const contract = (contractRes.data as Record<string, unknown> | null) || {};
  const seller = normalizeSellerFromCompany(company);
  const signature = await loadOriginalSignedProcess(admin, row.contract_id);

  return buildDueDateAmendmentHtml({
    documentNumber,
    issuedAt: todayIsoSaoPaulo(),
    contractNumber: str(contract.contract_number) || row.plan.contractNumber,
    contractSignedAt:
      str(signature?.vendor_signed_at || signature?.signed_at || contract.signed_at) || null,
    company: {
      name: seller.name,
      razaoSocial: seller.razaoSocial,
      cnpj: seller.cnpj,
      address: seller.address,
      city: seller.city,
      state: seller.state,
      email: seller.email,
      phone: seller.phone,
      logoDataUrl: await fetchLogoDataUrl(seller.logoUrl),
    },
    projectName:
      str((projectRes.data as { name?: string } | null)?.name) || str(contract.project_name_snapshot),
    quadra: str(block?.quadra || block?.block_name || block?.name) || '—',
    lote: str(block?.lot_number || block?.lote || block?.number || contract.lot_number_snapshot) || '—',
    parties: row.plan.signers.map((s) => ({
      role: s.role,
      roleLabel: saleSignaturePartyRoleLabel(s.role as never),
      name: s.name,
      document: s.document,
    })),
    reason: row.reason,
    plan: row.plan,
  });
}

function documentContext(row: DueDateAmendmentRow): SaleContextForDocuments {
  return {
    tenantId: row.company_id,
    companyId: row.company_id,
    projectId: row.project_id,
    lotId: row.block_id,
    buyerId: row.customer_id,
  };
}

function pdfFileName(row: DueDateAmendmentRow, signed: boolean): string {
  const number = str(row.document_number).replace(/\//g, '-') || row.id.slice(0, 8);
  return `aditivo-vencimentos-${signed ? 'assinado-' : ''}${number}.pdf`;
}

async function uploadAmendmentPdf(
  admin: SupabaseClient,
  row: DueDateAmendmentRow,
  pdf: Uint8Array,
  signed: boolean,
): Promise<string> {
  const fileName = pdfFileName(row, signed);
  const ctx = documentContext(row);
  const storagePath = buildUploadStoragePathForSale({
    ctx,
    saleId: row.sale_id,
    category: 'SYSTEM_GENERATED',
    fileName,
  });
  const { error: uploadError } = await admin.storage
    .from(SALE_DOCUMENTS_STORAGE_BUCKET)
    .upload(storagePath, pdf, { contentType: 'application/pdf', upsert: false });
  if (uploadError) throw new DueDateAmendmentError(uploadError.message, 'PDF_UPLOAD_FAILED', 500);
  const doc = await createSystemGeneratedSaleDocumentMetadata(admin, {
    saleId: row.sale_id,
    ctx,
    userId: row.operator_user_id,
    documentType: signed
      ? DUE_DATE_AMENDMENT_SIGNED_SALE_DOCUMENT_TYPE
      : DUE_DATE_AMENDMENT_SALE_DOCUMENT_TYPE,
    description: `${DUE_DATE_AMENDMENT_TITLE}${signed ? ' (assinado)' : ''} nº ${row.document_number} — contrato ${row.plan.contractNumber}`,
    originalFileName: fileName,
    storagePath,
    mimeType: 'application/pdf',
    fileSize: pdf.byteLength,
  });
  return doc.id;
}

function assertFrozen(row: DueDateAmendmentRow): string {
  const html = String(row.html_snapshot || '');
  if (!html || !row.content_hash || hashTerminationDocumentHtml(html) !== row.content_hash) {
    throw new DueDateAmendmentError(
      'O conteúdo congelado do aditivo não confere com a impressão digital registrada. O documento não será usado.',
      'HASH_MISMATCH',
      409,
    );
  }
  return html;
}

async function ensureOriginalPdfDocument(
  admin: SupabaseClient,
  row: DueDateAmendmentRow,
): Promise<void> {
  if (row.document_id || !row.html_snapshot) return;
  const html = assertFrozen(row);
  const pdf = await renderTerminationHtmlToPdf(html, {
    vendorName: row.plan.contractNumber ? `Contrato ${row.plan.contractNumber}` : 'SV LOTES',
    documentNumber: str(row.document_number),
    footerNote: 'Termo aditivo — conteúdo congelado na geração; sem efeito antes da assinatura de todas as partes',
  });
  const documentId = await uploadAmendmentPdf(admin, row, pdf, false);
  await admin
    .from('sale_due_date_amendments')
    .update({ document_id: documentId })
    .eq('id', row.id)
    .is('document_id', null);
}

/** Idempotente: número → HTML congelado → PDF original. */
export async function generateDueDateAmendmentDocument(
  admin: SupabaseClient,
  input: { amendmentId: string; companyId: string },
): Promise<DueDateAmendmentRow> {
  let row = await loadAmendmentOrThrow(admin, input.amendmentId, input.companyId);
  if (row.status === 'CANCELLED') {
    throw new DueDateAmendmentError('Este aditivo foi cancelado.', 'CANCELLED', 409);
  }

  if (!row.document_number) {
    const number = await allocateSaleOperationDocumentNumber(
      admin,
      row.company_id,
      DUE_DATE_AMENDMENT_DOCUMENT_PREFIX,
    );
    const { error } = await admin
      .from('sale_due_date_amendments')
      .update({ document_number: number })
      .eq('id', row.id)
      .is('document_number', null);
    if (error) throw new DueDateAmendmentError(error.message, 'NUMBER_FAILED', 500);
    row = await loadAmendmentOrThrow(admin, row.id, input.companyId);
  }

  if (!row.html_snapshot && row.status === 'DRAFT') {
    const html = await buildAmendmentHtml(admin, row, str(row.document_number));
    const { error } = await admin
      .from('sale_due_date_amendments')
      .update({
        html_snapshot: html,
        status: 'GENERATED',
        generated_at: new Date().toISOString(),
      })
      .eq('id', row.id)
      .eq('status', 'DRAFT');
    if (error) throw new DueDateAmendmentError(error.message, 'GENERATE_FAILED', 500);
    row = await loadAmendmentOrThrow(admin, row.id, input.companyId);
  }

  try {
    await ensureOriginalPdfDocument(admin, row);
  } catch (err) {
    console.warn('[due-date-amendment] original_pdf_deferred', {
      amendment: row.id.slice(0, 8),
      message: err instanceof Error ? err.message : String(err),
    });
  }
  return loadAmendmentOrThrow(admin, row.id, input.companyId);
}

async function runIntegrityCheck(
  admin: SupabaseClient,
  amendmentId: string,
): Promise<{ ok: boolean; code: string | null; message: string | null }> {
  const { data, error } = await admin.rpc('check_sale_due_date_amendment', {
    p_amendment_id: amendmentId,
  });
  if (error) {
    return { ok: false, code: 'check_failed', message: DUE_DATE_AMENDMENT_MESSAGES.inconclusive };
  }
  const res = (data || {}) as { ok?: boolean; code?: string; message?: string };
  return {
    ok: res.ok === true,
    code: res.ok ? null : String(res.code || 'blocked'),
    message: res.ok ? null : String(res.message || DUE_DATE_AMENDMENT_MESSAGES.inconclusive),
  };
}

async function cancelSignatureProcess(admin: SupabaseClient, signatureId: string): Promise<void> {
  const now = new Date().toISOString();
  await admin
    .from('contract_signatures')
    .update({ signature_status: 'CANCELLED', updated_at: now })
    .eq('id', signatureId)
    .neq('signature_status', 'SIGNED');
  await admin
    .from('contract_signature_parties')
    .update({ status: 'CANCELLED', cancelled_at: now, updated_at: now })
    .eq('contract_signature_id', signatureId)
    .in('status', ['PENDING', 'VIEWED']);
}

export async function sendDueDateAmendmentForSignature(
  admin: SupabaseClient,
  input: { amendmentId: string; companyId: string; operatorUserId: string },
): Promise<DueDateAmendmentRow> {
  let row = await loadAmendmentOrThrow(admin, input.amendmentId, input.companyId);
  if (row.status === 'DRAFT') {
    row = await generateDueDateAmendmentDocument(admin, input);
  }
  if (row.status !== 'GENERATED' && row.status !== 'EXPIRED') {
    throw new DueDateAmendmentError(
      row.status === 'AWAITING_SIGNATURE'
        ? 'O aditivo já foi enviado para assinatura.'
        : `O aditivo não pode ser enviado na situação “${dueDateAmendmentStatusLabel(row.status)}”.`,
      'INVALID_STATUS',
      409,
    );
  }
  assertFrozen(row);
  const check = await runIntegrityCheck(admin, row.id);
  if (!check.ok) {
    throw new DueDateAmendmentError(
      `A situação da venda mudou depois da geração do aditivo: ${check.message} Cancele este aditivo e gere um novo, se ainda for aplicável.`,
      String(check.code || 'CHECK_FAILED').toUpperCase(),
      409,
    );
  }

  const previousSignatureId = row.signature_id;
  const token = generateSignatureToken();
  const signUrl = buildSaleSignUrl(token);
  const now = new Date().toISOString();
  const expiresAt = signatureExpiresAt();

  const { data: inserted, error: insertErr } = await admin
    .from('contract_signatures')
    .insert({
      contract_id: row.contract_id,
      tenant_id: row.company_id,
      customer_id: row.customer_id,
      signature_status: 'PENDING',
      signature_token: token,
      signature_url: signUrl,
      validation_public_url: buildSignatureVerifyUrl(token),
      signed_document_type: DUE_DATE_AMENDMENT_SIGNED_DOCUMENT_TYPE,
      expires_at: expiresAt,
      created_at: now,
      updated_at: now,
    })
    .select('*')
    .single();
  if (insertErr || !inserted) {
    throw new SaleContractSignatureError(
      `Falha ao registrar envio para assinatura: ${insertErr?.message || 'sem retorno'}`,
      'db_save',
    );
  }
  const signature = inserted as ContractSignatureRow;

  try {
    for (const signer of row.plan.signers) {
      const source = await findSignerSource(admin, row, signer);
      await insertSignatureParty(admin, {
        companyId: row.company_id,
        contractSignatureId: signature.id,
        contractId: row.contract_id,
        saleId: row.sale_id,
        role: signer.role as never,
        signerName: signer.name,
        signerCpf: signer.document,
        signerPhone: source?.phone || null,
        signerEmail: source?.email || null,
        withPublicToken: source ? source.withPublicToken : signer.role === 'BUYER' || signer.role === 'SPOUSE',
        existingToken: signer.role === 'BUYER' ? token : null,
        expiresAt,
        signatureData: {
          ...(source?.signatureData || {}),
          due_date_amendment_id: row.id,
        },
      });
    }
    const { data: updated, error: updErr } = await admin
      .from('sale_due_date_amendments')
      .update({
        signature_id: signature.id,
        status: 'AWAITING_SIGNATURE',
        sent_at: now,
      })
      .eq('id', row.id)
      .eq('status', row.status)
      .select('id');
    if (updErr || !updated || updated.length === 0) {
      throw new DueDateAmendmentError(
        'O aditivo mudou de situação durante o envio. Nenhum link foi liberado.',
        'CONCURRENT_UPDATE',
        409,
      );
    }
  } catch (err) {
    await cancelSignatureProcess(admin, signature.id);
    throw err;
  }

  if (previousSignatureId) {
    await cancelSignatureProcess(admin, previousSignatureId);
  }

  await logSignatureEvent(admin, {
    signatureToken: token,
    signatureSource: 'SALE',
    signatureRecordId: String(signature.id),
    eventType: 'LINK_CREATED',
    eventDescription: `Link de assinatura criado para o ${DUE_DATE_AMENDMENT_TITLE} nº ${row.document_number}.`,
    occurredAt: now,
    metadata: { amendmentId: row.id, documentNumber: row.document_number },
  });
  await writeAudit(admin, row, input.operatorUserId, 'sale_due_date_amendment_sent', `Aditivo ${row.document_number} enviado para assinatura.`);

  return loadAmendmentOrThrow(admin, row.id, input.companyId);
}

async function findSignerSource(
  admin: SupabaseClient,
  row: DueDateAmendmentRow,
  signer: DueDateAmendmentSigner,
): Promise<SignerSource | null> {
  const contract = await loadCurrentContract(admin, row.sale_id);
  if (!contract) return null;
  const signature = await loadOriginalSignedProcess(admin, row.contract_id);
  const [companyRes, customerRes] = await Promise.all([
    admin.from('companies').select('*').eq('id', row.company_id).maybeSingle(),
    row.customer_id
      ? admin.from('customers').select('*').eq('id', row.customer_id).maybeSingle()
      : Promise.resolve({ data: null }),
  ]);
  const sources = await resolveOriginalSigners(admin, {
    contract,
    signature,
    company: (companyRes.data as Record<string, unknown> | null) || null,
    customer: (customerRes.data as Record<string, unknown> | null) || null,
  });
  return (
    sources.find((s) => s.role === signer.role && s.document === signer.document) || null
  );
}

async function writeAudit(
  admin: SupabaseClient,
  row: DueDateAmendmentRow,
  userId: string | null,
  action: string,
  description: string,
): Promise<void> {
  const { error } = await admin.from('audit_logs').insert({
    tenant_id: row.company_id,
    company_id: row.company_id,
    user_id: userId,
    action,
    module: 'SALES',
    reference_id: row.sale_id,
    description: description.slice(0, 4000),
  });
  if (error) {
    console.warn('[due-date-amendment] audit', error.message);
  }
}

export async function cancelDueDateAmendment(
  admin: SupabaseClient,
  input: { amendmentId: string; companyId: string; operatorUserId: string; reason: string },
): Promise<DueDateAmendmentRow> {
  const reason = str(input.reason);
  if (reason.length < 5) {
    throw new DueDateAmendmentError('Informe o motivo do cancelamento.', 'REASON_REQUIRED', 400);
  }
  const row = await loadAmendmentOrThrow(admin, input.amendmentId, input.companyId);
  if (!isDueDateAmendmentCancellable(row.status)) {
    throw new DueDateAmendmentError(
      row.status === 'CANCELLED'
        ? 'Este aditivo já está cancelado.'
        : 'Este aditivo já foi assinado por todas as partes e não pode ser cancelado unilateralmente. O documento assinado permanece preservado.',
      'NOT_CANCELLABLE',
      409,
    );
  }
  if (row.signature_id) {
    const parties = await listSignatureParties(admin, row.signature_id);
    const aggregate = computeAggregateSaleSignatureStatus(toPartyStatusSnapshots(parties));
    if (aggregate === 'SIGNED') {
      throw new DueDateAmendmentError(
        'Todas as partes já assinaram este aditivo. Ele não pode ser cancelado; a aplicação ao financeiro segue o fluxo próprio.',
        'NOT_CANCELLABLE',
        409,
      );
    }
  }

  const now = new Date().toISOString();
  const { data: updated, error } = await admin
    .from('sale_due_date_amendments')
    .update({
      status: 'CANCELLED',
      cancelled_at: now,
      cancelled_by: input.operatorUserId,
      cancel_reason: reason.slice(0, 2000),
    })
    .eq('id', row.id)
    .eq('status', row.status)
    .select('id');
  if (error || !updated || updated.length === 0) {
    throw new DueDateAmendmentError(
      'O aditivo mudou de situação durante o cancelamento. Atualize a tela e verifique.',
      'CONCURRENT_UPDATE',
      409,
    );
  }
  if (row.signature_id) await cancelSignatureProcess(admin, row.signature_id);
  await writeAudit(
    admin,
    row,
    input.operatorUserId,
    'sale_due_date_amendment_cancelled',
    `Aditivo ${row.document_number || row.id} cancelado antes da formalização. Motivo: ${reason}`,
  );
  return loadAmendmentOrThrow(admin, row.id, input.companyId);
}

async function loadAmendmentBySignatureId(
  admin: SupabaseClient,
  signatureId: string,
): Promise<DueDateAmendmentRow | null> {
  const { data } = await admin
    .from('sale_due_date_amendments')
    .select(AMENDMENT_COLUMNS)
    .eq('signature_id', signatureId)
    .maybeSingle();
  return (data as DueDateAmendmentRow) || null;
}

async function loadSignatureRow(
  admin: SupabaseClient,
  signatureId: string,
): Promise<ContractSignatureRow | null> {
  const { data } = await admin.from('contract_signatures').select('*').eq('id', signatureId).maybeSingle();
  return (data as ContractSignatureRow) || null;
}

async function appendCertificate(
  admin: SupabaseClient,
  row: DueDateAmendmentRow,
  signature: ContractSignatureRow,
  html: string,
): Promise<string> {
  if (str(signature.signature_status).toUpperCase() !== 'SIGNED') return html;
  const { buildSaleContractSignatureCertificateHtmlWithQr } = await import(
    '@/lib/saleContractSignatureCertificateHtml'
  );
  const { loadSaleSignPageContext, buildSaleSignatureHistory } = await import(
    '@/lib/saleContractSignatureService'
  );
  const { getCompanyDisplayName } = await import('@/lib/contractCompanyDisplay');
  const ctx = await loadSaleSignPageContext(admin, signature);
  const parties = await listSignatureParties(admin, signature.id);
  const buyer = parties.find((p) => str(p.role).toUpperCase() === 'BUYER');
  const vendor = parties.find((p) => str(p.role).toUpperCase() === 'VENDOR');
  const seller = normalizeSellerFromCompany((ctx.company || {}) as Record<string, unknown>);
  const cert = await buildSaleContractSignatureCertificateHtmlWithQr({
    contractNumber: str(row.document_number) || row.plan.contractNumber,
    projectName: str(ctx.project?.name),
    quadra: str(ctx.block?.quadra || ctx.block?.block_name) || '—',
    lote: str(ctx.block?.lot_number || ctx.block?.lote) || '—',
    buyerName: str(buyer?.signer_name || signature.signer_name),
    buyerDocument: str(buyer?.signer_cpf || signature.signer_document),
    signerEmail: buyer?.signer_email || signature.signer_email,
    companyName: getCompanyDisplayName(ctx.company || {}),
    companyCnpj: ctx.company?.cnpj ? String(ctx.company.cnpj) : null,
    representativeName: vendor?.signer_name || seller.representative,
    representativeCpf: vendor?.signer_cpf || seller.representativeCpf,
    signatureStatus: signature.signature_status,
    signedAt: signature.signed_at,
    viewedAt: signature.viewed_at,
    ipAddress: signature.ip_address,
    signatureToken: signature.signature_token,
    signatureHash: signature.signature_hash,
    publicUrl: signature.validation_public_url || signature.signature_url,
    validationPublicUrl: signature.validation_public_url,
    signatureUrl: signature.signature_url,
    historyEvents: buildSaleSignatureHistory(signature),
    certificateTitle: `CERTIFICADO DE ASSINATURA ELETRÔNICA — ${DUE_DATE_AMENDMENT_TITLE} ${row.document_number}`,
    vendorSignedAt: signature.vendor_signed_at || vendor?.signed_at,
    vendorEmail: signature.vendor_signer_email || vendor?.signer_email,
    vendorSignatureHash: signature.vendor_signature_hash || vendor?.signature_hash,
    vendorIpAddress: signature.vendor_ip_address || vendor?.ip_address,
  });
  return `${html}\n${cert}`;
}

async function renderAmendmentPdf(
  admin: SupabaseClient,
  row: DueDateAmendmentRow,
  signature: ContractSignatureRow | null,
): Promise<Uint8Array> {
  const frozen = assertFrozen(row);
  const signed = Boolean(signature && str(signature.signature_status).toUpperCase() === 'SIGNED');
  const html = signature ? await appendCertificate(admin, row, signature, frozen) : frozen;
  return renderTerminationHtmlToPdf(html, {
    vendorName: `Contrato ${row.plan.contractNumber}`,
    documentNumber: str(row.document_number),
    footerNote: signed
      ? 'Termo aditivo assinado eletronicamente — conteúdo congelado na geração'
      : 'Termo aditivo — conteúdo congelado na geração; sem efeito antes da assinatura de todas as partes',
  });
}

export async function loadFrozenDueDateAmendmentHtmlForSignature(
  admin: SupabaseClient,
  signature: ContractSignatureRow,
): Promise<{ html: string; documentNumber: string }> {
  const row = await loadAmendmentBySignatureId(admin, signature.id);
  if (!row) throw new SaleContractSignatureError('Aditivo não encontrado para este link.');
  return { html: assertFrozen(row), documentNumber: str(row.document_number) };
}

export async function loadDueDateAmendmentPdfForSign(
  admin: SupabaseClient,
  signature: ContractSignatureRow,
): Promise<{ pdf: Uint8Array; documentNumber: string }> {
  const row = await loadAmendmentBySignatureId(admin, signature.id);
  if (!row) throw new SaleContractSignatureError('Aditivo não encontrado para este link.');
  if (row.status === 'CANCELLED') {
    throw new SaleContractSignatureError('Este aditivo foi cancelado.');
  }
  if (row.signed_document_id && str(signature.signature_status).toUpperCase() === 'SIGNED') {
    const stored = await downloadStoredDocument(admin, row.signed_document_id);
    if (stored) return { pdf: stored, documentNumber: str(row.document_number) };
  }
  const pdf = await renderAmendmentPdf(admin, row, signature);
  return { pdf, documentNumber: str(row.document_number) };
}

async function downloadStoredDocument(
  admin: SupabaseClient,
  documentId: string,
): Promise<Uint8Array | null> {
  const { data: doc } = await admin
    .from('sale_documents')
    .select('storage_path')
    .eq('id', documentId)
    .maybeSingle();
  const path = str((doc as { storage_path?: string } | null)?.storage_path);
  if (!path) return null;
  const { data, error } = await admin.storage.from(SALE_DOCUMENTS_STORAGE_BUCKET).download(path);
  if (error || !data) return null;
  return new Uint8Array(await data.arrayBuffer());
}

export async function loadDueDateAmendmentPdf(
  admin: SupabaseClient,
  input: { amendmentId: string; companyId: string; variant: 'original' | 'signed' },
): Promise<{ pdf: Uint8Array; fileName: string }> {
  const row = await loadAmendmentOrThrow(admin, input.amendmentId, input.companyId);
  if (!row.html_snapshot) {
    throw new DueDateAmendmentError('O documento do aditivo ainda não foi gerado.', 'NOT_GENERATED', 409);
  }
  if (input.variant === 'signed') {
    const signature = row.signature_id ? await loadSignatureRow(admin, row.signature_id) : null;
    if (!signature || str(signature.signature_status).toUpperCase() !== 'SIGNED') {
      throw new DueDateAmendmentError('O aditivo ainda não foi assinado por todas as partes.', 'NOT_SIGNED', 409);
    }
    const stored = row.signed_document_id ? await downloadStoredDocument(admin, row.signed_document_id) : null;
    return {
      pdf: stored || (await renderAmendmentPdf(admin, row, signature)),
      fileName: pdfFileName(row, true),
    };
  }
  const stored = row.document_id ? await downloadStoredDocument(admin, row.document_id) : null;
  return { pdf: stored || (await renderAmendmentPdf(admin, row, null)), fileName: pdfFileName(row, false) };
}

async function persistSignedPdf(
  admin: SupabaseClient,
  row: DueDateAmendmentRow,
  signature: ContractSignatureRow,
): Promise<{ path: string | null; created: boolean }> {
  if (row.signed_document_id) {
    const { data } = await admin
      .from('sale_documents')
      .select('storage_path')
      .eq('id', row.signed_document_id)
      .maybeSingle();
    return { path: str((data as { storage_path?: string } | null)?.storage_path) || null, created: false };
  }
  const pdf = await renderAmendmentPdf(admin, row, signature);
  const documentId = await uploadAmendmentPdf(admin, row, pdf, true);
  await admin
    .from('sale_due_date_amendments')
    .update({ signed_document_id: documentId })
    .eq('id', row.id)
    .is('signed_document_id', null);
  const { data } = await admin.from('sale_documents').select('storage_path').eq('id', documentId).maybeSingle();
  return { path: str((data as { storage_path?: string } | null)?.storage_path) || null, created: true };
}

export type FinalizeOutcome = {
  signedDocumentPath: string | null;
  status: DueDateAmendmentStatus | null;
  applied: boolean;
  message: string | null;
};

/**
 * Chamado quando o processo de assinatura do aditivo chega a SIGNED.
 * Idempotente: marca a assinatura, persiste o PDF assinado e aplica o cronograma.
 * Falha na aplicação deixa APPLY_BLOCKED com o motivo, nunca em silêncio.
 */
export async function finalizeSignedDueDateAmendment(
  admin: SupabaseClient,
  signatureId: string,
  actorUserId: string | null = null,
): Promise<FinalizeOutcome> {
  let row = await loadAmendmentBySignatureId(admin, signatureId);
  if (!row) return { signedDocumentPath: null, status: null, applied: false, message: 'Aditivo não encontrado.' };
  const signature = await loadSignatureRow(admin, signatureId);
  const parties = await listSignatureParties(admin, signatureId);
  const aggregate = computeAggregateSaleSignatureStatus(toPartyStatusSnapshots(parties));
  if (!signature || aggregate !== 'SIGNED' || str(signature.signature_status).toUpperCase() !== 'SIGNED') {
    return { signedDocumentPath: null, status: row.status, applied: false, message: 'Assinaturas incompletas.' };
  }

  if (row.status === 'AWAITING_SIGNATURE') {
    await admin
      .from('sale_due_date_amendments')
      .update({ status: 'SIGNED_PENDING_APPLY', signed_at: signature.vendor_signed_at || signature.signed_at || new Date().toISOString() })
      .eq('id', row.id)
      .eq('status', 'AWAITING_SIGNATURE');
    row = (await loadAmendmentBySignatureId(admin, signatureId)) as DueDateAmendmentRow;
    await writeAudit(admin, row, actorUserId, 'sale_due_date_amendment_signed', `Aditivo ${row.document_number} assinado por todas as partes.`);
  }

  let signedDocumentPath: string | null = null;
  try {
    const persisted = await persistSignedPdf(admin, row, signature);
    signedDocumentPath = persisted.path;
    if (persisted.created) {
      await logSignatureEvent(admin, {
        signatureToken: signature.signature_token,
        signatureSource: 'SALE',
        signatureRecordId: signature.id,
        eventType: 'CERTIFICATE_ISSUED',
        eventDescription: `Certificado de assinatura emitido e anexado ao ${DUE_DATE_AMENDMENT_TITLE} nº ${row.document_number}.`,
        metadata: { amendmentId: row.id },
      });
    }
  } catch (err) {
    console.error('[due-date-amendment] signed_pdf_failed', {
      amendment: row.id.slice(0, 8),
      message: err instanceof Error ? err.message : String(err),
    });
  }

  if (row.status === 'SIGNED_PENDING_APPLY' || row.status === 'APPLY_BLOCKED') {
    const applied = await applyAmendment(admin, row.id, actorUserId);
    return { signedDocumentPath, ...applied };
  }
  return {
    signedDocumentPath,
    status: row.status,
    applied: row.status === 'APPLIED',
    message: null,
  };
}

async function applyAmendment(
  admin: SupabaseClient,
  amendmentId: string,
  actorUserId: string | null,
): Promise<{ status: DueDateAmendmentStatus | null; applied: boolean; message: string | null }> {
  const { data, error } = await admin.rpc('apply_sale_due_date_amendment', {
    p_amendment_id: amendmentId,
    p_actor_user_id: actorUserId,
  });
  if (error) {
    console.error('[due-date-amendment] apply_rpc_error', {
      amendment: amendmentId.slice(0, 8),
      message: error.message,
    });
    return {
      status: null,
      applied: false,
      message:
        'A aplicação do aditivo não foi concluída por falha técnica. Nenhuma parcela foi alterada; tente reprocessar.',
    };
  }
  const res = (data || {}) as { ok?: boolean; status?: DueDateAmendmentStatus; message?: string };
  return {
    status: res.status || null,
    applied: res.ok === true,
    message: res.ok ? null : String(res.message || 'Aplicação bloqueada.'),
  };
}

export async function retryApplyDueDateAmendment(
  admin: SupabaseClient,
  input: { amendmentId: string; companyId: string; operatorUserId: string },
): Promise<FinalizeOutcome> {
  const row = await loadAmendmentOrThrow(admin, input.amendmentId, input.companyId);
  if (!row.signature_id) {
    throw new DueDateAmendmentError('O aditivo ainda não foi enviado para assinatura.', 'NOT_SENT', 409);
  }
  if (row.status === 'APPLIED') {
    if (!row.signed_document_id) {
      return finalizeSignedDueDateAmendment(admin, row.signature_id, input.operatorUserId);
    }
    return { signedDocumentPath: null, status: 'APPLIED', applied: true, message: null };
  }
  if (row.status !== 'SIGNED_PENDING_APPLY' && row.status !== 'APPLY_BLOCKED' && row.status !== 'AWAITING_SIGNATURE') {
    throw new DueDateAmendmentError('O aditivo não está aguardando aplicação.', 'INVALID_STATUS', 409);
  }
  const outcome = await finalizeSignedDueDateAmendment(admin, row.signature_id, input.operatorUserId);
  await writeAudit(
    admin,
    row,
    input.operatorUserId,
    'sale_due_date_amendment_apply_retry',
    `Reprocessamento do aditivo ${row.document_number}: ${outcome.applied ? 'aplicado' : outcome.message || 'bloqueado'}.`,
  );
  return outcome;
}

/** Expira o aditivo cujo prazo de assinatura venceu sem todas as assinaturas. */
async function reconcileExpiry(
  admin: SupabaseClient,
  row: DueDateAmendmentRow,
  signature: ContractSignatureRow | null,
  aggregate: string | null,
): Promise<boolean> {
  if (row.status !== 'AWAITING_SIGNATURE' || !signature || aggregate === 'SIGNED') return false;
  const expires = Date.parse(str(signature.expires_at));
  const expired =
    str(signature.signature_status).toUpperCase() === 'EXPIRED' ||
    (Number.isFinite(expires) && expires < Date.now());
  if (!expired) return false;
  await admin
    .from('sale_due_date_amendments')
    .update({ status: 'EXPIRED' })
    .eq('id', row.id)
    .eq('status', 'AWAITING_SIGNATURE');
  await admin
    .from('contract_signatures')
    .update({ signature_status: 'EXPIRED', updated_at: new Date().toISOString() })
    .eq('id', signature.id)
    .in('signature_status', ['PENDING', 'VIEWED', 'PARTIALLY_SIGNED', 'CLIENT_SIGNED']);
  await writeAudit(admin, row, null, 'sale_due_date_amendment_expired', `Aditivo ${row.document_number} expirou sem todas as assinaturas.`);
  return true;
}

export type DueDateAmendmentSummary = {
  id: string;
  status: DueDateAmendmentStatus;
  statusLabel: string;
  documentNumber: string | null;
  reason: string;
  oldFirstDueDate: string;
  newFirstDueDate: string;
  oldLastDueDate: string | null;
  newLastDueDate: string | null;
  installmentsCount: number;
  createdAt: string;
  generatedAt: string | null;
  sentAt: string | null;
  signedAt: string | null;
  appliedAt: string | null;
  cancelledAt: string | null;
  cancelReason: string | null;
  applyErrorCode: string | null;
  applyError: string | null;
  applyAttempts: number;
  plan: DueDateAmendmentPlan;
  signature: {
    id: string;
    status: string;
    statusLabel: string;
    expiresAt: string | null;
    validationUrl: string | null;
    parties: ReturnType<typeof toPublicPartyViews>;
  } | null;
  documents: { originalAvailable: boolean; signedAvailable: boolean };
  integrity: { ok: boolean; code: string | null; message: string | null } | null;
  canGenerate: boolean;
  canSend: boolean;
  canCancel: boolean;
  canRetryApply: boolean;
};

export type DueDateAmendmentView = {
  featureEnabled: boolean;
  contract: { id: string; number: string; signed: boolean } | null;
  current: DueDateAmendmentSummary | null;
  history: DueDateAmendmentSummary[];
  canRequest: boolean;
  requestBlock: { code: string; message: string } | null;
  currentSchedule: {
    firstDueDate: string;
    lastDueDate: string;
    installmentsCount: number;
    installmentAmount: number;
    residualLastAmount: number | null;
  } | null;
};

async function summarize(
  admin: SupabaseClient,
  row: DueDateAmendmentRow,
  withIntegrity: boolean,
  companyContext: { contractModel: string; company: Record<string, unknown> | null },
): Promise<DueDateAmendmentSummary> {
  const signature = row.signature_id ? await loadSignatureRow(admin, row.signature_id) : null;
  const parties = signature ? await listSignatureParties(admin, signature.id) : [];
  const aggregate = parties.length
    ? computeAggregateSaleSignatureStatus(toPartyStatusSnapshots(parties))
    : null;
  const integrity =
    withIntegrity && (row.status === 'GENERATED' || row.status === 'AWAITING_SIGNATURE' || row.status === 'EXPIRED')
      ? await runIntegrityCheck(admin, row.id)
      : null;
  const signedStatus = str(signature?.signature_status).toUpperCase();
  return {
    id: row.id,
    status: row.status,
    statusLabel: dueDateAmendmentStatusLabel(row.status),
    documentNumber: row.document_number,
    reason: row.reason,
    oldFirstDueDate: row.old_first_due_date,
    newFirstDueDate: row.new_first_due_date,
    oldLastDueDate: row.old_last_due_date,
    newLastDueDate: row.new_last_due_date,
    installmentsCount: row.installments_count,
    createdAt: row.created_at,
    generatedAt: row.generated_at,
    sentAt: row.sent_at,
    signedAt: row.signed_at,
    appliedAt: row.applied_at,
    cancelledAt: row.cancelled_at,
    cancelReason: row.cancel_reason,
    applyErrorCode: row.apply_error_code,
    applyError: row.apply_error,
    applyAttempts: row.apply_attempts,
    plan: row.plan,
    signature: signature
      ? {
          id: signature.id,
          status: aggregate || signedStatus,
          statusLabel: saleSignatureStatusLabel((aggregate || signedStatus) as never),
          expiresAt: signature.expires_at || null,
          validationUrl: signature.validation_public_url || null,
          parties: toPublicPartyViews(parties, {
            includeUrls: row.status === 'AWAITING_SIGNATURE',
            contractModel: companyContext.contractModel,
            company: companyContext.company,
          }),
        }
      : null,
    documents: {
      originalAvailable: Boolean(row.html_snapshot),
      signedAvailable: signedStatus === 'SIGNED',
    },
    integrity,
    canGenerate: row.status === 'DRAFT',
    canSend: row.status === 'GENERATED' || row.status === 'EXPIRED',
    canCancel: isDueDateAmendmentCancellable(row.status) && aggregate !== 'SIGNED',
    canRetryApply: row.status === 'SIGNED_PENDING_APPLY' || row.status === 'APPLY_BLOCKED',
  };
}

export async function getDueDateAmendmentView(
  admin: SupabaseClient,
  input: { saleId: string; companyId: string },
): Promise<DueDateAmendmentView> {
  const featureEnabled = isDueDateAmendmentFeatureEnabled();
  await loadSale(admin, input.saleId, input.companyId);

  const { data: rows, error } = await admin
    .from('sale_due_date_amendments')
    .select(AMENDMENT_COLUMNS)
    .eq('sale_id', input.saleId)
    .eq('company_id', input.companyId)
    .order('created_at', { ascending: false });
  if (error) {
    if (isMissingRelation(error.message)) {
      return {
        featureEnabled: false,
        contract: null,
        current: null,
        history: [],
        canRequest: false,
        requestBlock: { code: 'MIGRATION_REQUIRED', message: 'Aditivo de vencimentos não instalado neste ambiente.' },
        currentSchedule: null,
      };
    }
    throw new DueDateAmendmentError(DUE_DATE_AMENDMENT_MESSAGES.inconclusive, 'AMENDMENT_LOAD_FAILED', 500);
  }

  let list = (rows || []) as DueDateAmendmentRow[];
  const inFlight = list.find((r) => isDueDateAmendmentInFlight(r.status)) || null;
  if (inFlight?.signature_id) {
    const signature = await loadSignatureRow(admin, inFlight.signature_id);
    const parties = await listSignatureParties(admin, inFlight.signature_id);
    const aggregate = parties.length
      ? computeAggregateSaleSignatureStatus(toPartyStatusSnapshots(parties))
      : null;
    let changed = await reconcileExpiry(admin, inFlight, signature, aggregate);
    if (
      !changed &&
      aggregate === 'SIGNED' &&
      (inFlight.status === 'AWAITING_SIGNATURE' || inFlight.status === 'SIGNED_PENDING_APPLY')
    ) {
      await finalizeSignedDueDateAmendment(admin, inFlight.signature_id);
      changed = true;
    }
    if (changed) {
      const { data: again } = await admin
        .from('sale_due_date_amendments')
        .select(AMENDMENT_COLUMNS)
        .eq('sale_id', input.saleId)
        .eq('company_id', input.companyId)
        .order('created_at', { ascending: false });
      list = (again || []) as DueDateAmendmentRow[];
    }
  }

  const ctx = await loadSaleAmendmentContext(admin, input);
  const companyRes = await admin.from('companies').select('*').eq('id', input.companyId).maybeSingle();
  const company = (companyRes.data as Record<string, unknown> | null) || null;
  const companyContext = {
    contractModel: str(ctx.contract?.sale_contract_model || ctx.contract?.contract_model || company?.contract_model),
    company,
  };
  const currentRow = list.find((r) => isDueDateAmendmentInFlight(r.status)) || null;
  const summaries: DueDateAmendmentSummary[] = [];
  for (const row of list) {
    summaries.push(await summarize(admin, row, row.id === currentRow?.id, companyContext));
  }
  const eligibility = eligibilityFor(ctx);

  return {
    featureEnabled,
    contract: ctx.contract
      ? { id: str(ctx.contract.id), number: str(ctx.contract.contract_number), signed: ctx.contractSigned }
      : null,
    current: summaries.find((s) => s.id === currentRow?.id) || null,
    history: summaries,
    canRequest: featureEnabled && eligibility.ok,
    requestBlock: !featureEnabled
      ? { code: 'FEATURE_DISABLED', message: 'O aditivo de vencimentos ainda não está habilitado neste ambiente.' }
      : eligibility.ok
        ? null
        : { code: eligibility.code.toUpperCase(), message: eligibility.message },
    currentSchedule: eligibility.ok
      ? {
          firstDueDate: eligibility.oldFirstDueDate,
          lastDueDate: eligibility.oldLastDueDate,
          installmentsCount: eligibility.lot.length,
          installmentAmount: eligibility.installmentAmount,
          residualLastAmount: eligibility.residualLastAmount,
        }
      : null,
  };
}

/** Pré-checagem amigável para rotas de emissão bancária. O bloqueio definitivo é o gatilho no banco. */
export async function dueDateAmendmentChargeBlockReason(
  admin: SupabaseClient,
  saleId: string,
): Promise<string | null> {
  const id = str(saleId);
  if (!id) return null;
  const { data, error } = await admin.rpc('sale_due_date_amendment_block_reason', { p_sale_id: id });
  if (error) {
    if (isMissingRelation(error.message)) return null;
    return 'Não foi possível confirmar se há aditivo de vencimentos em tramitação para esta venda. A emissão foi bloqueada por segurança.';
  }
  return typeof data === 'string' && data.trim() ? data : null;
}

export type { ContractSignaturePartyRow };
