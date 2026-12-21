/**
 * Nova versão integral de contrato de venda já assinado (alteração de vencimentos).
 *
 * Fluxo: Editar Venda (contrato assinado) → alteração pendente (PENDING) →
 * Regenerar contrato → nova versão em `contracts` (não vigente, GENERATED) →
 * envio pelo fluxo normal de assinatura (AWAITING_SIGNATURE) → todas as partes
 * assinam → `apply_sale_contract_revision` aplica o cronograma e troca a versão
 * vigente na mesma transação (APPLIED).
 *
 * O contrato assinado anterior nunca é alterado nem excluído: conteúdo, PDF,
 * assinaturas, certificado e tokens permanecem; ele só deixa de ser o vigente.
 */

import { createHash } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  buildFreshSaleContractHtml,
  type RegenerationSession,
} from '@/lib/contractRegeneration';
import { onlyDigits } from '@/lib/inputMasks';
import {
  isCanceledSaleContractStatus,
  isSignedSaleContractStatus,
  isTerminationSaleSignature,
} from '@/lib/saleContractSignatureDocumentType';
import { listSignatureParties } from '@/lib/saleContractSignatureParties';
import {
  computeAggregateSaleSignatureStatus,
  toPartyStatusSnapshots,
} from '@/lib/saleContractSignaturePartyStatus';
import { compareRevisionContractHtml } from '@/lib/saleContractRevision/compare';
import { archiveSignedContractPdf } from '@/lib/saleContractRevision/archive';
import {
  deriveFrozenRevisionHtml,
  FROZEN_REVISION_FAILURE_MESSAGES,
} from '@/lib/saleContractRevision/frozen';
import {
  assessContractRevisionEligibility,
  buildContractRevisionPlan,
  normalizeRevisionReason,
  todayIsoSaoPaulo,
  validateNewFirstDueDate,
  type RevisionReceiptRow,
  type RevisionSaleRow,
} from '@/lib/saleContractRevision/plan';
import {
  CONTRACT_REVISION_IN_FLIGHT_STATUSES,
  CONTRACT_REVISION_MESSAGES,
  contractRevisionStatusLabel,
  isContractRevisionCancellable,
  isContractRevisionFeatureEnabled,
  isContractRevisionInFlight,
  type ContractRevisionComparison,
  type ContractRevisionPlan,
  type ContractRevisionSigner,
  type ContractRevisionStatus,
} from '@/lib/saleContractRevision/types';

export class ContractRevisionError extends Error {
  code: string;
  status: number;
  detail?: unknown;

  constructor(message: string, code: string, status = 409, detail?: unknown) {
    super(message);
    this.name = 'ContractRevisionError';
    this.code = code;
    this.status = status;
    this.detail = detail;
  }
}

export type ContractRevisionRow = {
  id: string;
  company_id: string;
  sale_id: string;
  source_contract_id: string;
  new_contract_id: string | null;
  customer_id: string | null;
  project_id: string | null;
  block_id: string | null;
  kind: string;
  status: ContractRevisionStatus;
  reason: string | null;
  old_first_due_date: string;
  new_first_due_date: string;
  old_last_due_date: string | null;
  new_last_due_date: string | null;
  installments_count: number;
  plan: ContractRevisionPlan;
  plan_hash: string | null;
  source_html_hash: string | null;
  new_html_hash: string | null;
  comparison: ContractRevisionComparison | null;
  signature_id: string | null;
  idempotency_key: string | null;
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
  source_signed_pdf_path?: string | null;
  source_signed_pdf_sha256?: string | null;
  source_signed_pdf_size?: number | null;
  source_signed_pdf_origin?: string | null;
  source_signed_pdf_archived_at?: string | null;
};

type RevisionContext = {
  sale: Record<string, unknown>;
  companyId: string;
  contract: Record<string, unknown> | null;
  contractSigned: boolean;
  receipts: RevisionReceiptRow[];
  balloonCount: number;
  chargeBlockReason: string | null;
  inFlight: ContractRevisionRow | null;
  signers: ContractRevisionSigner[];
};

const MIGRATION_REQUIRED_MESSAGE =
  'A alteração de vencimentos de contrato assinado ainda não está instalada neste ambiente (migration pendente).';

function str(value: unknown): string {
  return String(value ?? '').trim();
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
}

export function isMissingRelationError(message: string): boolean {
  return /does not exist|schema cache|Could not find the (table|function)/i.test(message);
}

async function loadSale(admin: SupabaseClient, saleId: string, companyId: string) {
  const { data, error } = await admin.from('sales').select('*').eq('id', saleId).maybeSingle();
  if (error) throw new ContractRevisionError(CONTRACT_REVISION_MESSAGES.inconclusive, 'SALE_LOAD_FAILED', 500);
  if (!data) throw new ContractRevisionError('Venda não encontrada.', 'SALE_NOT_FOUND', 404);
  const sale = data as Record<string, unknown>;
  const saleCompany = str(sale.company_id || sale.tenant_id);
  if (!saleCompany || (saleCompany !== companyId && str(sale.tenant_id) !== companyId)) {
    throw new ContractRevisionError('A venda não pertence a esta empresa.', 'TENANT_MISMATCH', 403);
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
  if (error) throw new ContractRevisionError(CONTRACT_REVISION_MESSAGES.inconclusive, 'CONTRACT_LOAD_FAILED', 500);
  const rows = (data || []) as Array<Record<string, unknown>>;
  const live = rows.filter((row) => {
    const st = str(row.status).toLowerCase();
    return !isCanceledSaleContractStatus(st) && st !== 'superseded';
  });
  return live.find((row) => row.is_current === true) || live.find((row) => row.is_current !== false) || null;
}

type SignatureRowLite = {
  id: string;
  contract_id: string;
  signature_status: string | null;
  signed_document_type?: string | null;
  signer_name?: string | null;
  signer_document?: string | null;
  vendor_signer_name?: string | null;
  vendor_signer_document?: string | null;
  vendor_signed_at?: string | null;
  signed_at?: string | null;
  created_at?: string | null;
};

async function loadSignedProcess(
  admin: SupabaseClient,
  contractId: string,
): Promise<SignatureRowLite | null> {
  const { data } = await admin
    .from('contract_signatures')
    .select('*')
    .eq('contract_id', contractId)
    .eq('signature_status', 'SIGNED')
    .order('created_at', { ascending: false });
  const rows = ((data || []) as SignatureRowLite[]).filter((row) => !isTerminationSaleSignature(row));
  return rows[0] || null;
}

/** Signatários do contrato assinado (exceto testemunhas): mesmos papéis e documentos na nova versão. */
async function resolveOriginalSigners(
  admin: SupabaseClient,
  signature: SignatureRowLite | null,
): Promise<ContractRevisionSigner[]> {
  if (!signature) return [];
  const parties = await listSignatureParties(admin, signature.id);
  if (parties.length > 0) {
    return parties
      .filter((p) => {
        const role = str(p.role).toUpperCase();
        return role !== 'WITNESS_1' && role !== 'WITNESS_2' && str(p.status).toUpperCase() === 'SIGNED';
      })
      .map((p) => ({
        role: str(p.role).toUpperCase(),
        name: str(p.signer_name),
        document: onlyDigits(str(p.signer_cpf)),
      }));
  }
  const legacy: ContractRevisionSigner[] = [];
  if (str(signature.signer_name)) {
    legacy.push({
      role: 'BUYER',
      name: str(signature.signer_name),
      document: onlyDigits(str(signature.signer_document)),
    });
  }
  if (str(signature.vendor_signer_name)) {
    legacy.push({
      role: 'VENDOR',
      name: str(signature.vendor_signer_name),
      document: onlyDigits(str(signature.vendor_signer_document)),
    });
  }
  return legacy;
}

async function loadInFlightRevision(
  admin: SupabaseClient,
  saleId: string,
): Promise<ContractRevisionRow | null> {
  const { data, error } = await admin
    .from('sale_contract_revisions')
    .select('*')
    .eq('sale_id', saleId)
    .in('status', [...CONTRACT_REVISION_IN_FLIGHT_STATUSES])
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) {
    if (isMissingRelationError(error.message)) {
      throw new ContractRevisionError(MIGRATION_REQUIRED_MESSAGE, 'MIGRATION_REQUIRED', 503);
    }
    throw new ContractRevisionError(CONTRACT_REVISION_MESSAGES.inconclusive, 'REVISION_LOAD_FAILED', 500);
  }
  return (data as ContractRevisionRow) || null;
}

async function loadRevisionContext(
  admin: SupabaseClient,
  input: { saleId: string; companyId: string },
): Promise<RevisionContext> {
  const sale = await loadSale(admin, input.saleId, input.companyId);
  const contract = await loadCurrentContract(admin, input.saleId);

  const [receiptsRes, balloonsRes, chargeRes, inFlight] = await Promise.all([
    admin
      .from('finance_receipts')
      .select('id, installment_number, amount, due_date, status, paid_at, paid_amount, schedule_group')
      .eq('sale_id', input.saleId),
    admin
      .from('sale_balloon_installments')
      .select('id', { count: 'exact', head: true })
      .eq('sale_id', input.saleId),
    admin.rpc('sale_finance_charge_activity_block_reason', { p_sale_id: input.saleId }),
    loadInFlightRevision(admin, input.saleId),
  ]);

  if (receiptsRes.error) {
    throw new ContractRevisionError(CONTRACT_REVISION_MESSAGES.inconclusive, 'RECEIPTS_INCONCLUSIVE', 409);
  }
  let balloonCount = 0;
  if (balloonsRes.error) {
    if (!isMissingRelationError(balloonsRes.error.message)) {
      throw new ContractRevisionError(CONTRACT_REVISION_MESSAGES.inconclusive, 'BALLOONS_INCONCLUSIVE', 409);
    }
  } else {
    balloonCount = Number(balloonsRes.count || 0);
  }
  if (chargeRes.error) {
    throw new ContractRevisionError(CONTRACT_REVISION_MESSAGES.inconclusive, 'CHARGES_INCONCLUSIVE', 409);
  }

  const signature = contract ? await loadSignedProcess(admin, str(contract.id)) : null;
  const contractSigned = Boolean(
    contract &&
      (isSignedSaleContractStatus(str(contract.status)) ||
        str(contract.signature_status).toUpperCase() === 'SIGNED' ||
        str(contract.pdf_signed_url) ||
        signature),
  );

  return {
    sale,
    companyId: input.companyId,
    contract,
    contractSigned,
    receipts: (receiptsRes.data || []) as RevisionReceiptRow[],
    balloonCount,
    chargeBlockReason: chargeRes.data ? String(chargeRes.data) : null,
    inFlight,
    signers: contract ? await resolveOriginalSigners(admin, signature) : [],
  };
}

function eligibilityFor(ctx: RevisionContext) {
  const contract = ctx.contract;
  return assessContractRevisionEligibility({
    sale: ctx.sale as RevisionSaleRow,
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

function buildPlanOrThrow(ctx: RevisionContext, newFirstDueDate: string): ContractRevisionPlan {
  const eligibility = eligibilityFor(ctx);
  if (!eligibility.ok) {
    throw new ContractRevisionError(eligibility.message, eligibility.code.toUpperCase(), 409);
  }
  const dateBlock = validateNewFirstDueDate({
    newFirstDueDate,
    oldFirstDueDate: eligibility.oldFirstDueDate,
    today: todayIsoSaoPaulo(),
  });
  if (dateBlock) throw new ContractRevisionError(dateBlock.message, dateBlock.code.toUpperCase(), 400);
  const contract = ctx.contract as Record<string, unknown>;
  return buildContractRevisionPlan({
    eligibility,
    sale: ctx.sale as RevisionSaleRow,
    companyId: ctx.companyId,
    contract: { id: str(contract.id), number: str(contract.contract_number) },
    newFirstDueDate: newFirstDueDate.slice(0, 10),
    signers: ctx.signers,
  });
}

/** Venda com contrato vigente assinado (decide entre edição direta e nova versão). */
export async function saleHasSignedCurrentContract(
  admin: SupabaseClient,
  input: { saleId: string },
): Promise<boolean> {
  const contract = await loadCurrentContract(admin, input.saleId);
  if (!contract) return false;
  if (
    isSignedSaleContractStatus(str(contract.status)) ||
    str(contract.signature_status).toUpperCase() === 'SIGNED' ||
    str(contract.pdf_signed_url)
  ) {
    return true;
  }
  return Boolean(await loadSignedProcess(admin, str(contract.id)));
}

export async function previewContractRevision(
  admin: SupabaseClient,
  input: { saleId: string; companyId: string; newFirstDueDate: string },
): Promise<ContractRevisionPlan> {
  const ctx = await loadRevisionContext(admin, input);
  return buildPlanOrThrow(ctx, input.newFirstDueDate);
}

export async function createContractRevision(
  admin: SupabaseClient,
  input: {
    saleId: string;
    companyId: string;
    operatorUserId: string;
    newFirstDueDate: string;
    reason?: string | null;
    idempotencyKey?: string | null;
  },
): Promise<ContractRevisionRow> {
  const ctx = await loadRevisionContext(admin, input);
  const plan = buildPlanOrThrow(ctx, input.newFirstDueDate);
  const sale = ctx.sale;

  const { data, error } = await admin.rpc('create_sale_contract_revision', {
    p_payload: {
      sale_id: input.saleId,
      company_id: input.companyId,
      source_contract_id: plan.contractId,
      customer_id: str(sale.customer_id) || null,
      project_id: str(sale.project_id) || null,
      block_id: str(sale.block_id) || null,
      reason: normalizeRevisionReason(input.reason),
      operator_user_id: input.operatorUserId,
      idempotency_key: str(input.idempotencyKey) || null,
      plan,
    },
  });
  if (error) {
    if (isMissingRelationError(error.message)) {
      throw new ContractRevisionError(MIGRATION_REQUIRED_MESSAGE, 'MIGRATION_REQUIRED', 503);
    }
    throw new ContractRevisionError(
      'Não foi possível registrar a alteração. Nenhuma alteração foi feita.',
      'CREATE_FAILED',
      500,
    );
  }
  const result = (data || {}) as { ok?: boolean; id?: string; code?: string; message?: string };
  if (!result.ok || !result.id) {
    throw new ContractRevisionError(
      result.message || CONTRACT_REVISION_MESSAGES.inconclusive,
      String(result.code || 'CREATE_BLOCKED').toUpperCase(),
      409,
    );
  }
  return loadRevisionOrThrow(admin, result.id, input.companyId);
}

export async function loadRevisionOrThrow(
  admin: SupabaseClient,
  revisionId: string,
  companyId: string,
): Promise<ContractRevisionRow> {
  const { data, error } = await admin
    .from('sale_contract_revisions')
    .select('*')
    .eq('id', revisionId)
    .maybeSingle();
  if (error || !data) {
    throw new ContractRevisionError('Alteração contratual não encontrada.', 'NOT_FOUND', 404);
  }
  const row = data as ContractRevisionRow;
  if (row.company_id !== companyId) {
    throw new ContractRevisionError('Alteração contratual não encontrada.', 'NOT_FOUND', 404);
  }
  return row;
}

/** Alteração cuja nova versão é este contrato (qualquer situação). Null se não for versão de alteração. */
export async function loadRevisionByNewContractId(
  admin: SupabaseClient,
  contractId: string,
): Promise<ContractRevisionRow | null> {
  const id = str(contractId);
  if (!id) return null;
  const { data, error } = await admin
    .from('sale_contract_revisions')
    .select('*')
    .eq('new_contract_id', id)
    .maybeSingle();
  if (error) {
    if (isMissingRelationError(error.message)) return null;
    throw new ContractRevisionError(CONTRACT_REVISION_MESSAGES.inconclusive, 'REVISION_LOAD_FAILED', 500);
  }
  return (data as ContractRevisionRow) || null;
}

/** Alteração pendente (sem nova versão) cujo contrato assinado de origem é este. */
export async function loadPendingRevisionForSourceContract(
  admin: SupabaseClient,
  contractId: string,
): Promise<ContractRevisionRow | null> {
  const { data, error } = await admin
    .from('sale_contract_revisions')
    .select('*')
    .eq('source_contract_id', contractId)
    .in('status', [...CONTRACT_REVISION_IN_FLIGHT_STATUSES])
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) {
    if (isMissingRelationError(error.message)) return null;
    throw new ContractRevisionError(CONTRACT_REVISION_MESSAGES.inconclusive, 'REVISION_LOAD_FAILED', 500);
  }
  return (data as ContractRevisionRow) || null;
}

async function runIntegrityCheck(
  admin: SupabaseClient,
  revisionId: string,
): Promise<{ ok: boolean; code: string | null; message: string | null }> {
  const { data, error } = await admin.rpc('check_sale_contract_revision', { p_revision_id: revisionId });
  if (error) {
    return { ok: false, code: 'check_failed', message: CONTRACT_REVISION_MESSAGES.inconclusive };
  }
  const res = (data || {}) as { ok?: boolean; code?: string; message?: string };
  return {
    ok: res.ok === true,
    code: res.ok ? null : String(res.code || 'blocked'),
    message: res.ok ? null : String(res.message || CONTRACT_REVISION_MESSAGES.inconclusive),
  };
}

export type GeneratedRevisionVersion = {
  revision: ContractRevisionRow;
  newContractId: string;
  version: number | null;
  already: boolean;
};

/**
 * Gera a nova versão integral pelo mesmo motor de contratos, com o cronograma
 * autorizado, e a registra como versão não vigente. Recusa qualquer diferença
 * em relação ao contrato assinado que não seja data de vencimento do plano.
 */
export async function generateContractRevisionVersion(
  admin: SupabaseClient,
  input: {
    revisionId: string;
    companyId: string;
    actorUserId: string | null;
    session: RegenerationSession;
  },
): Promise<GeneratedRevisionVersion> {
  const row = await loadRevisionOrThrow(admin, input.revisionId, input.companyId);
  if (row.new_contract_id) {
    return { revision: row, newContractId: row.new_contract_id, version: null, already: true };
  }
  if (row.status !== 'PENDING') {
    throw new ContractRevisionError(
      `A alteração não pode gerar nova versão na situação “${contractRevisionStatusLabel(row.status)}”.`,
      'INVALID_STATUS',
      409,
    );
  }
  const check = await runIntegrityCheck(admin, row.id);
  if (!check.ok) {
    throw new ContractRevisionError(
      `A situação da venda mudou depois do registro da alteração: ${check.message} Cancele a alteração e edite a venda novamente, se ainda for aplicável.`,
      String(check.code || 'CHECK_FAILED').toUpperCase(),
      409,
    );
  }

  const { data: sourceData, error: sourceErr } = await admin
    .from('contracts')
    .select('*')
    .eq('id', row.source_contract_id)
    .maybeSingle();
  if (sourceErr || !sourceData) {
    throw new ContractRevisionError(CONTRACT_REVISION_MESSAGES.contract_missing, 'CONTRACT_MISSING', 409);
  }
  const source = sourceData as Record<string, unknown>;
  const sourceHtml = String(source.generated_html || '');
  if (!sourceHtml.trim()) {
    throw new ContractRevisionError(
      'O contrato assinado não tem o conteúdo registrado no sistema. Não é possível comparar e gerar a nova versão com segurança.',
      'SOURCE_HTML_MISSING',
      409,
    );
  }

  const { data: saleRow } = await admin
    .from('sales')
    .select('*')
    .eq('id', row.sale_id)
    .maybeSingle();
  const saleOverride: Record<string, unknown> = {
    first_installment_due_date: row.plan.newFirstDueDate,
  };
  if (saleRow && (saleRow as Record<string, unknown>).lot_schedule_first_due_date) {
    saleOverride.lot_schedule_first_due_date = row.plan.newFirstDueDate;
  }
  const receiptDueDatesById: Record<string, string> = {};
  for (const update of row.plan.updates) receiptDueDatesById[update.id] = update.new_due_date;

  const built = await buildFreshSaleContractHtml(admin, source, input.session, {
    receiptDueDatesById,
    sale: saleOverride,
  });

  const { assessGeneratedContractViability, assertGeneratedContractViable } = await import(
    '@/lib/contractGenerationGuard'
  );
  const viability = assessGeneratedContractViability({
    html: built.html,
    sale: built.sale,
    block: built.block,
    receiptsSum: built.receipts_sum,
  });
  if (!viability.ok) assertGeneratedContractViable(viability);

  const engineComparison = compareRevisionContractHtml({
    sourceHtml,
    candidateHtml: built.html,
    plan: row.plan,
  });
  let html = built.html;
  let comparison: ContractRevisionComparison = { ...engineComparison, basis: 'ENGINE' };
  if (!engineComparison.onlyDueDatesChanged) {
    const engineOld = await buildFreshSaleContractHtml(admin, source, input.session);
    const frozen = deriveFrozenRevisionHtml({
      sourceHtml,
      engineOldHtml: engineOld.html,
      engineNewHtml: built.html,
      plan: row.plan,
    });
    if (!frozen.ok) {
      throw new ContractRevisionError(
        `O cadastro ou o modelo mudaram desde a assinatura e não foi possível localizar com segurança, no contrato assinado, somente os trechos de vencimento (${FROZEN_REVISION_FAILURE_MESSAGES[frozen.reason]}). Nada foi gravado e o contrato assinado continua vigente. Para seguir, cancele esta alteração e trate a mudança contratual com a assessoria jurídica (nova venda, aditivo próprio ou regeneração completa com coleta de novas assinaturas).`,
        'CONTENT_DIVERGENCE',
        409,
        { samples: engineComparison.samples, frozenFailure: frozen.reason, detail: frozen.detail },
      );
    }
    html = frozen.html;
    comparison = {
      ...frozen.comparison,
      basis: 'FROZEN_SOURCE',
      replacedSegments: frozen.replacedSegments,
      notIncorporated: engineComparison.samples,
    };
  }
  if (comparison.changedLines === 0) {
    throw new ContractRevisionError(
      'A nova versão gerada não reflete os novos vencimentos. Nada foi gravado e o contrato assinado continua vigente.',
      'NO_DUE_DATE_CHANGE',
      409,
    );
  }

  if (!row.source_signed_pdf_sha256) {
    let archived: Awaited<ReturnType<typeof archiveSignedContractPdf>>;
    try {
      archived = await archiveSignedContractPdf(admin, source);
    } catch (err) {
      throw new ContractRevisionError(
        `O PDF assinado do contrato atual não pôde ser arquivado de forma imutável antes da nova versão. Nada foi gravado e o contrato assinado continua vigente; tente novamente. (${err instanceof Error ? err.message : String(err)})`,
        'SOURCE_PDF_ARCHIVE_FAILED',
        409,
      );
    }
    const { error: archiveErr } = await admin
      .from('sale_contract_revisions')
      .update({
        source_signed_pdf_path: archived.path,
        source_signed_pdf_sha256: archived.sha256,
        source_signed_pdf_size: archived.size,
        source_signed_pdf_origin: archived.origin,
        source_signed_pdf_archived_at: new Date().toISOString(),
      })
      .eq('id', row.id)
      .is('source_signed_pdf_sha256', null);
    if (archiveErr) {
      if (isMissingRelationError(archiveErr.message)) {
        throw new ContractRevisionError(MIGRATION_REQUIRED_MESSAGE, 'MIGRATION_REQUIRED', 503);
      }
      throw new ContractRevisionError(
        'O registro do PDF assinado arquivado falhou. Nada foi gravado e o contrato assinado continua vigente; tente novamente.',
        'SOURCE_PDF_ARCHIVE_FAILED',
        500,
      );
    }
  }

  const { data, error } = await admin.rpc('register_sale_contract_revision_version', {
    p_revision_id: row.id,
    p_html: html,
    p_source_html_hash: sha256Hex(sourceHtml),
    p_comparison: comparison,
    p_actor_user_id: input.actorUserId,
  });
  if (error) {
    if (isMissingRelationError(error.message)) {
      throw new ContractRevisionError(MIGRATION_REQUIRED_MESSAGE, 'MIGRATION_REQUIRED', 503);
    }
    throw new ContractRevisionError(
      'A nova versão não foi registrada por falha técnica. O contrato assinado continua vigente; tente novamente.',
      'REGISTER_FAILED',
      500,
    );
  }
  const res = (data || {}) as { ok?: boolean; id?: string; version?: number; already?: boolean; code?: string; message?: string };
  if (!res.ok || !res.id) {
    throw new ContractRevisionError(
      res.message || CONTRACT_REVISION_MESSAGES.inconclusive,
      String(res.code || 'REGISTER_BLOCKED').toUpperCase(),
      409,
    );
  }
  return {
    revision: await loadRevisionOrThrow(admin, row.id, input.companyId),
    newContractId: res.id,
    version: typeof res.version === 'number' ? res.version : null,
    already: res.already === true,
  };
}

/**
 * Antes do envio para assinatura de uma nova versão: exige a alteração gerada
 * (ou reenvio enquanto aguarda assinaturas), conteúdo íntegro e plano válido.
 * Retorna null quando o contrato não é versão de alteração.
 */
export async function assertContractRevisionSendAllowed(
  admin: SupabaseClient,
  contract: Record<string, unknown>,
): Promise<ContractRevisionRow | null> {
  const revision = await loadRevisionByNewContractId(admin, str(contract.id));
  if (!revision) {
    const sourceRevision = await loadPendingRevisionForSourceContract(admin, str(contract.id));
    if (sourceRevision) {
      throw new ContractRevisionError(
        'Este contrato assinado tem uma alteração de vencimentos em andamento. Envie para assinatura a nova versão do contrato ou cancele a alteração.',
        'SOURCE_LOCKED',
        409,
      );
    }
    return null;
  }
  if (revision.status !== 'GENERATED' && revision.status !== 'AWAITING_SIGNATURE') {
    throw new ContractRevisionError(
      revision.status === 'CANCELLED'
        ? 'Esta nova versão do contrato foi cancelada e não pode ser enviada para assinatura.'
        : `Esta nova versão não pode ser enviada para assinatura na situação “${contractRevisionStatusLabel(revision.status)}”.`,
      'INVALID_STATUS',
      409,
    );
  }
  if (!revision.new_html_hash || sha256Hex(String(contract.generated_html || '')) !== revision.new_html_hash) {
    throw new ContractRevisionError(
      'O conteúdo desta nova versão não confere com o documento gerado. O envio foi bloqueado.',
      'HASH_MISMATCH',
      409,
    );
  }
  const check = await runIntegrityCheck(admin, revision.id);
  if (!check.ok) {
    throw new ContractRevisionError(
      `A situação da venda mudou depois da geração da nova versão: ${check.message} Cancele a alteração e edite a venda novamente, se ainda for aplicável.`,
      String(check.code || 'CHECK_FAILED').toUpperCase(),
      409,
    );
  }
  return revision;
}

/**
 * Depois de criadas as partes do novo processo: confere que os signatários do
 * contrato assinado estão todos presentes e vincula o processo à alteração.
 */
export async function markContractRevisionSent(
  admin: SupabaseClient,
  revision: ContractRevisionRow,
  input: {
    signatureId: string;
    parties: Array<{ role?: string | null; signer_cpf?: string | null; status?: string | null; signer_name?: string | null }>;
  },
): Promise<void> {
  const missing = revision.plan.signers.filter(
    (signer) =>
      !input.parties.some(
        (p) =>
          str(p.role).toUpperCase() === signer.role.toUpperCase() &&
          onlyDigits(str(p.signer_cpf)) === onlyDigits(signer.document) &&
          str(p.status).toUpperCase() !== 'CANCELLED',
      ),
  );
  if (missing.length > 0) {
    throw new ContractRevisionError(
      `Os signatários da nova versão não correspondem aos do contrato assinado (${missing
        .map((s) => `${s.name} — ${s.role}`)
        .join('; ')}). Regularize os dados das partes; nenhum link foi liberado.`,
      'SIGNERS_MISMATCH',
      409,
    );
  }
  const { data, error } = await admin
    .from('sale_contract_revisions')
    .update({
      signature_id: input.signatureId,
      status: 'AWAITING_SIGNATURE',
      sent_at: new Date().toISOString(),
    })
    .eq('id', revision.id)
    .in('status', ['GENERATED', 'AWAITING_SIGNATURE'])
    .select('id');
  if (error || !data || data.length === 0) {
    throw new ContractRevisionError(
      'A alteração mudou de situação durante o envio. Nenhum link foi liberado.',
      'CONCURRENT_UPDATE',
      409,
    );
  }
  await writeAudit(
    admin,
    revision,
    null,
    'sale_contract_revision_sent',
    `Nova versão do contrato ${revision.plan.contractNumber} enviada para assinatura (contrato assinado anterior segue vigente até a conclusão).`,
  );
}

export type RevisionApplyOutcome = {
  status: ContractRevisionStatus | null;
  applied: boolean;
  message: string | null;
};

async function applyRevision(
  admin: SupabaseClient,
  revisionId: string,
  actorUserId: string | null,
): Promise<RevisionApplyOutcome> {
  const { data, error } = await admin.rpc('apply_sale_contract_revision', {
    p_revision_id: revisionId,
    p_actor_user_id: actorUserId,
  });
  if (error) {
    console.error('[contract-revision] apply_rpc_error', {
      revision: revisionId.slice(0, 8),
      message: error.message,
    });
    return {
      status: null,
      applied: false,
      message:
        'A efetivação da nova versão não foi concluída por falha técnica. Nenhuma parcela foi alterada e o contrato anterior segue vigente; tente reprocessar.',
    };
  }
  const res = (data || {}) as { ok?: boolean; status?: ContractRevisionStatus; message?: string };
  return {
    status: res.status || null,
    applied: res.ok === true,
    message: res.ok ? null : String(res.message || 'Efetivação bloqueada.'),
  };
}

/**
 * Chamado quando o processo de assinatura de um contrato chega a SIGNED.
 * Se o contrato for nova versão de alteração, aplica o cronograma e troca a
 * versão vigente. Nunca lança: falhas ficam registradas como APPLY_BLOCKED.
 */
export async function finalizeContractRevisionAfterSignature(
  admin: SupabaseClient,
  signature: { id?: string | null; contract_id?: string | null },
  actorUserId: string | null = null,
): Promise<RevisionApplyOutcome | null> {
  try {
    const revision = await loadRevisionByNewContractId(admin, str(signature.contract_id));
    if (!revision) return null;
    if (revision.status === 'APPLIED') return { status: 'APPLIED', applied: true, message: null };
    if (
      revision.status !== 'AWAITING_SIGNATURE' &&
      revision.status !== 'SIGNED_PENDING_APPLY' &&
      revision.status !== 'APPLY_BLOCKED'
    ) {
      return null;
    }
    if (!revision.signature_id || revision.signature_id !== str(signature.id)) return null;
    return await applyRevision(admin, revision.id, actorUserId);
  } catch (err) {
    console.error('[contract-revision] finalize_failed', {
      contract: str(signature.contract_id).slice(0, 8),
      message: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

export async function retryApplyContractRevision(
  admin: SupabaseClient,
  input: { revisionId: string; companyId: string; operatorUserId: string },
): Promise<RevisionApplyOutcome> {
  const row = await loadRevisionOrThrow(admin, input.revisionId, input.companyId);
  if (row.status === 'APPLIED') return { status: 'APPLIED', applied: true, message: null };
  if (row.status !== 'SIGNED_PENDING_APPLY' && row.status !== 'APPLY_BLOCKED' && row.status !== 'AWAITING_SIGNATURE') {
    throw new ContractRevisionError('A nova versão não está aguardando efetivação.', 'INVALID_STATUS', 409);
  }
  if (!row.signature_id) {
    throw new ContractRevisionError('A nova versão ainda não foi enviada para assinatura.', 'NOT_SENT', 409);
  }
  return applyRevision(admin, row.id, input.operatorUserId);
}

export async function cancelContractRevision(
  admin: SupabaseClient,
  input: { revisionId: string; companyId: string; operatorUserId: string; reason?: string | null },
): Promise<ContractRevisionRow> {
  const row = await loadRevisionOrThrow(admin, input.revisionId, input.companyId);
  if (!isContractRevisionCancellable(row.status)) {
    throw new ContractRevisionError(
      row.status === 'CANCELLED'
        ? 'Esta alteração já está cancelada.'
        : 'Esta nova versão já foi assinada e efetivada. O histórico permanece preservado.',
      'NOT_CANCELLABLE',
      409,
    );
  }
  if (row.status === 'AWAITING_SIGNATURE' && row.signature_id) {
    const parties = await listSignatureParties(admin, row.signature_id);
    const aggregate = computeAggregateSaleSignatureStatus(toPartyStatusSnapshots(parties));
    if (aggregate === 'SIGNED') {
      throw new ContractRevisionError(
        'Todas as partes já assinaram a nova versão. Ela não pode ser cancelada; a efetivação segue o fluxo próprio.',
        'NOT_CANCELLABLE',
        409,
      );
    }
  }
  const { data, error } = await admin.rpc('cancel_sale_contract_revision', {
    p_revision_id: row.id,
    p_actor_user_id: input.operatorUserId,
    p_reason: normalizeRevisionReason(input.reason),
  });
  if (error) {
    throw new ContractRevisionError(
      'Não foi possível cancelar a alteração por falha técnica. Nada foi alterado.',
      'CANCEL_FAILED',
      500,
    );
  }
  const res = (data || {}) as { ok?: boolean; code?: string; message?: string };
  if (!res.ok) {
    throw new ContractRevisionError(
      res.message || 'A alteração não pôde ser cancelada.',
      String(res.code || 'CANCEL_BLOCKED').toUpperCase(),
      409,
    );
  }
  return loadRevisionOrThrow(admin, row.id, input.companyId);
}

async function writeAudit(
  admin: SupabaseClient,
  row: ContractRevisionRow,
  userId: string | null,
  action: string,
  description: string,
): Promise<void> {
  const { error } = await admin.from('audit_logs').insert({
    tenant_id: row.company_id,
    company_id: row.company_id,
    user_id: userId,
    action,
    module: 'CONTRACTS',
    reference_id: row.sale_id,
    description: description.slice(0, 4000),
  });
  if (error) console.warn('[contract-revision] audit', error.message);
}

export type ContractRevisionSummary = {
  id: string;
  status: ContractRevisionStatus;
  statusLabel: string;
  sourceContractId: string;
  newContractId: string | null;
  contractNumber: string;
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
  /** SHA-256 da cópia imutável do PDF assinado do contrato de origem. */
  sourceSignedPdfSha256: string | null;
  contentBasis: 'ENGINE' | 'FROZEN_SOURCE' | null;
  signature: { id: string; status: string; signedParties: number; totalParties: number } | null;
  canGenerate: boolean;
  canCancel: boolean;
  canRetryApply: boolean;
};

async function summarize(admin: SupabaseClient, row: ContractRevisionRow): Promise<ContractRevisionSummary> {
  let signature: ContractRevisionSummary['signature'] = null;
  if (row.signature_id) {
    const [{ data: sig }, parties] = await Promise.all([
      admin.from('contract_signatures').select('id, signature_status').eq('id', row.signature_id).maybeSingle(),
      listSignatureParties(admin, row.signature_id),
    ]);
    const aggregate = parties.length ? computeAggregateSaleSignatureStatus(toPartyStatusSnapshots(parties)) : null;
    const active = parties.filter((p) => str(p.status).toUpperCase() !== 'CANCELLED');
    signature = {
      id: row.signature_id,
      status: str(aggregate || (sig as { signature_status?: string } | null)?.signature_status).toUpperCase(),
      signedParties: active.filter((p) => str(p.status).toUpperCase() === 'SIGNED').length,
      totalParties: active.length,
    };
  }
  return {
    id: row.id,
    status: row.status,
    statusLabel: contractRevisionStatusLabel(row.status),
    sourceContractId: row.source_contract_id,
    newContractId: row.new_contract_id,
    contractNumber: row.plan.contractNumber,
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
    sourceSignedPdfSha256: row.source_signed_pdf_sha256 || null,
    contentBasis: row.comparison?.basis || null,
    signature,
    canGenerate: row.status === 'PENDING',
    canCancel: isContractRevisionCancellable(row.status) && signature?.status !== 'SIGNED',
    canRetryApply: row.status === 'SIGNED_PENDING_APPLY' || row.status === 'APPLY_BLOCKED',
  };
}

export type ContractRevisionView = {
  featureEnabled: boolean;
  installed: boolean;
  current: ContractRevisionSummary | null;
  history: ContractRevisionSummary[];
};

/** Situação das alterações da venda; conclui efetivações pendentes cujas assinaturas já terminaram. */
export async function getContractRevisionView(
  admin: SupabaseClient,
  input: { saleId: string; companyId: string },
): Promise<ContractRevisionView> {
  const featureEnabled = isContractRevisionFeatureEnabled();
  await loadSale(admin, input.saleId, input.companyId);

  const loadRows = async () =>
    admin
      .from('sale_contract_revisions')
      .select('*')
      .eq('sale_id', input.saleId)
      .eq('company_id', input.companyId)
      .order('created_at', { ascending: false });

  let { data: rows, error } = await loadRows();
  if (error) {
    if (isMissingRelationError(error.message)) {
      return { featureEnabled, installed: false, current: null, history: [] };
    }
    throw new ContractRevisionError(CONTRACT_REVISION_MESSAGES.inconclusive, 'REVISION_LOAD_FAILED', 500);
  }

  const inFlight = ((rows || []) as ContractRevisionRow[]).find((r) => isContractRevisionInFlight(r.status));
  if (inFlight?.signature_id && inFlight.status === 'AWAITING_SIGNATURE') {
    const { data: sig } = await admin
      .from('contract_signatures')
      .select('signature_status')
      .eq('id', inFlight.signature_id)
      .maybeSingle();
    if (str((sig as { signature_status?: string } | null)?.signature_status).toUpperCase() === 'SIGNED') {
      await finalizeContractRevisionAfterSignature(admin, {
        id: inFlight.signature_id,
        contract_id: inFlight.new_contract_id,
      });
      ({ data: rows } = await loadRows());
    }
  }

  const list = (rows || []) as ContractRevisionRow[];
  const history: ContractRevisionSummary[] = [];
  for (const row of list) history.push(await summarize(admin, row));
  const currentRow = list.find((r) => isContractRevisionInFlight(r.status)) || null;
  return {
    featureEnabled,
    installed: true,
    current: history.find((s) => s.id === currentRow?.id) || null,
    history,
  };
}

export type ContractRevisionLabel = {
  role: 'SOURCE' | 'NEW';
  revisionId: string;
  status: ContractRevisionStatus;
  label: string;
  /** SHA-256 da cópia imutável do PDF assinado (contrato substituído). */
  signedPdfSha256?: string | null;
};

/** Rótulos de histórico por contrato da venda (versões de alteração e contratos substituídos). */
export async function loadContractRevisionLabelsForSale(
  admin: SupabaseClient,
  saleId: string,
): Promise<Record<string, ContractRevisionLabel>> {
  let { data, error }: { data: Record<string, unknown>[] | null; error: { message: string } | null } = await admin
    .from('sale_contract_revisions')
    .select('id, status, source_contract_id, new_contract_id, created_at, source_signed_pdf_sha256')
    .eq('sale_id', saleId)
    .order('created_at', { ascending: true });
  if (error && isMissingRelationError(error.message)) {
    ({ data, error } = await admin
      .from('sale_contract_revisions')
      .select('id, status, source_contract_id, new_contract_id, created_at')
      .eq('sale_id', saleId)
      .order('created_at', { ascending: true }));
  }
  if (error || !data) return {};
  const out: Record<string, ContractRevisionLabel> = {};
  for (const row of data as unknown as Array<Pick<ContractRevisionRow, 'id' | 'status' | 'source_contract_id' | 'new_contract_id' | 'source_signed_pdf_sha256'>>) {
    if (row.status === 'APPLIED') {
      out[row.source_contract_id] = {
        role: 'SOURCE',
        revisionId: row.id,
        status: row.status,
        label: 'Versão anterior substituída — preservada para consulta',
        signedPdfSha256: row.source_signed_pdf_sha256 || null,
      };
    } else if (!out[row.source_contract_id] && isContractRevisionInFlight(row.status)) {
      out[row.source_contract_id] = {
        role: 'SOURCE',
        revisionId: row.id,
        status: row.status,
        label: 'Contrato original assinado — vigente',
      };
    }
    if (row.new_contract_id) {
      out[row.new_contract_id] = {
        role: 'NEW',
        revisionId: row.id,
        status: row.status,
        label:
          row.status === 'APPLIED'
            ? 'Nova versão assinada e vigente'
            : row.status === 'CANCELLED'
              ? 'Nova versão cancelada (não efetivada)'
              : row.status === 'SIGNED_PENDING_APPLY' || row.status === 'APPLY_BLOCKED'
                ? 'Nova versão assinada — efetivação pendente'
                : 'Nova versão aguardando assinatura',
      };
    }
  }
  return out;
}

/** Pré-checagem amigável para rotas de emissão bancária. O bloqueio definitivo é o gatilho no banco. */
export async function contractRevisionChargeBlockReason(
  admin: SupabaseClient,
  saleId: string,
): Promise<string | null> {
  const id = str(saleId);
  if (!id) return null;
  const { data, error } = await admin.rpc('sale_contract_revision_block_reason', { p_sale_id: id });
  if (error) {
    if (isMissingRelationError(error.message)) return null;
    return 'Não foi possível confirmar se há alteração contratual em tramitação para esta venda. A emissão foi bloqueada por segurança.';
  }
  return typeof data === 'string' && data.trim() ? data : null;
}
