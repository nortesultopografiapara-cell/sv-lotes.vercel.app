/**
 * Cobranças Asaas por venda (server) — reutiliza createCompanyInstallmentCharge.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { listC6ChargesForInstallments } from '@/lib/banking/c6/c6ChargeList';
import { isC6ProviderCode } from '@/lib/banking/c6/c6EmitGuard';
import {
  c6PendingBoletoBatchRefusal,
  emitC6PendingBoletosWhenReleased,
  planC6PendingBoletoInstallments,
} from '@/lib/banking/c6/c6PendingBoletoBatch';
import { isC6EmissionActivated } from '@/lib/banking/c6/c6EmissionAuthorization';
import { assertC6PayersReadyForInstallments } from '@/lib/banking/c6/c6SalePayerReadiness';
import { resolveSaleChargesProvider } from '@/lib/finance/saleChargesProvider';
import {
  groupedScheduleFollowsLegacyRules,
  isMissingScheduleGroupColumn,
  mergeScheduleGroups,
} from '@/lib/finance/recantoReceiptSchedule';
import { loadSaleSignalScheduleMode } from '@/lib/finance/legacyGroupedScheduleServer';
import { isRecantoSeparateSignalAllowed } from '@/lib/recantoSeparateSignalRuntime';
import {
  createCompanyInstallmentCharge,
  recoverCompanyInstallmentCharge,
  CompanyAsaasChargePaidError,
  CompanyAsaasChargeRecoveryPendingError,
  CompanyAsaasCustomerDocumentMissingError,
  CompanyAsaasIntegrationInactiveError,
} from '@/lib/finance/asaasCompanyChargeService';
import { isAsaasChargeAttemptPending } from '@/lib/finance/asaasChargeAttempt';
import { listAsaasChargeAttemptsForInstallments } from '@/lib/finance/companyAsaasChargeAttemptStore';
import {
  listCompanyAsaasChargesForInstallments,
  updateCompanyAsaasCharge,
} from '@/lib/finance/companyAsaasChargeRepository';
import type { CompanyAsaasChargeResponse } from '@/lib/finance/companyAsaasChargeTypes';
import {
  resolveFinancialAccountForInstallment,
  resolveFinancialAccountForSaleOptional,
} from '@/lib/finance/companyFinancialAccountResolver';
import { bulkUpdateCompanyChargeStatuses } from '@/lib/finance/companyAsaasBulkStatusUpdate';
import { formatSaleLotsLabel } from '@/lib/saleBlockLotLabel';
import {
  getCompanyFinancialAccountById,
  loadAsaasApiKeyForFinancialAccount,
} from '@/lib/finance/companyFinancialAccountRepository';
import {
  asaasCompanyEnrichPaymentArtifacts,
  asaasCompanyFetchCommercialInfo,
  asaasRateLimitRetryAfterMs,
} from '@/lib/finance/asaasCompanyClient';
import { isOfficialDigitableLine } from '@/lib/finance/asaasCompanyLateFees';
import {
  resolveSaleCarneBeneficiaryFromSources,
  type SaleCarneBeneficiaryResolved,
} from '@/lib/finance/saleCarneBeneficiary';
import { formatPayerAddressForCarne } from '@/lib/finance/saleCarnePayerAddress';
import {
  SALE_CHARGES_AUDIT_GENERATE,
  SALE_CHARGES_AUDIT_SYNC,
  SALE_CHARGES_GENERATE_BATCH_LIMIT,
  buildSaleChargesSummaryFromRows,
  chargeHasOfficialBoletoLine,
  isPrintablePendingCharge,
  type SaleChargeInstallmentRow,
  type SaleChargesSummary,
} from '@/lib/finance/saleChargesShared';

export * from '@/lib/finance/saleChargesShared';

export type GenerateMissingSaleChargesResult = {
  saleId: string;
  batchLimit: number;
  requested: number;
  processed: number;
  created: number;
  reused: number;
  skipped: number;
  errors: Array<{ installmentId: string; message: string }>;
  remainingMissing: number;
  awaitingConfirmation: number;
  /** Lote encerrado antes do limite para não estourar o tempo da função. */
  stoppedByTimeBudget: boolean;
  /** Asaas respondeu HTTP 429: lote interrompido; retomar depois da espera. */
  rateLimited: { retryAfterMs: number } | null;
  progressDone: number;
  progressTotal: number;
};

/** Nenhuma parcela nova começa depois disso. A rota tem maxDuration 300 s; cada chamada Asaas tem 20 s. */
export const SALE_CHARGES_BATCH_TIME_BUDGET_MS = 40_000;
export const SALE_CHARGES_RECOVERY_TIME_BUDGET_MS = 60_000;

export type SaleChargesRecoveryResult = {
  pending: number;
  linked: number;
  released: number;
  settling: number;
  divergent: number;
  divergentMessages: string[];
  lookupFailed: number;
  inFlight: number;
  errors: number;
  notProcessed: number;
  retryAfterMs: number | null;
  rateLimitedRetryAfterMs: number | null;
};

export async function loadSaleScopedInstallments(
  admin: SupabaseClient,
  companyId: string,
  saleId: string,
): Promise<SaleChargeInstallmentRow[]> {
  const { data, error } = await admin
    .from('finance_receipts')
    .select(
      'id, sale_id, company_id, tenant_id, customer_id, project_id, block_id, financial_account_id, installment_number, due_date, amount, status, paid_at',
    )
    .eq('sale_id', saleId)
    .or(`company_id.eq.${companyId},tenant_id.eq.${companyId}`)
    .order('installment_number', { ascending: true });

  if (error) throw new Error(error.message);
  const rows = (data || []) as SaleChargeInstallmentRow[];
  const grouped = await admin
    .from('finance_receipts')
    .select('id, schedule_group')
    .eq('sale_id', saleId)
    .or(`company_id.eq.${companyId},tenant_id.eq.${companyId}`);
  if (isMissingScheduleGroupColumn(grouped.error)) return rows;
  if (grouped.error) throw new Error(grouped.error.message);
  return mergeScheduleGroups(
    rows,
    (grouped.data || []) as unknown as Array<{ id: string; schedule_group: string | null }>,
  );
}

export async function loadSaleContext(
  admin: SupabaseClient,
  companyId: string,
  saleId: string,
): Promise<{
  customerName: string | null;
  customerEmail: string | null;
  customerPhone: string | null;
  projectName: string | null;
  quadra: string | null;
  lote: string | null;
  lotLabel: string | null;
  contractNumber: string | null;
  financialAccountId: string | null;
  installmentCorrectionType: string | null;
}> {
  const { data: sale, error } = await admin
    .from('sales')
    .select(
      'id, company_id, tenant_id, customer_id, project_id, block_id, lot_id, financial_account_id, contract_id, installment_correction_type',
    )
    .eq('id', saleId)
    .maybeSingle();

  let saleRow = sale as Record<string, unknown> | null;
  if (error?.message?.match(/installment_correction_type/i)) {
    const fallback = await admin
      .from('sales')
      .select(
        'id, company_id, tenant_id, customer_id, project_id, block_id, lot_id, financial_account_id, contract_id',
      )
      .eq('id', saleId)
      .maybeSingle();
    if (fallback.error) throw new Error(fallback.error.message);
    saleRow = fallback.data as Record<string, unknown> | null;
  } else if (error) {
    throw new Error(error.message);
  }

  if (!saleRow) throw new Error('Venda não encontrada.');

  const saleCompany = String(saleRow.company_id || saleRow.tenant_id || '');
  if (saleCompany && saleCompany !== companyId) {
    throw new Error('Venda não pertence a esta empresa.');
  }

  const customerId = saleRow.customer_id ? String(saleRow.customer_id) : null;
  const projectId = saleRow.project_id ? String(saleRow.project_id) : null;
  const blockId = saleRow.block_id ? String(saleRow.block_id) : null;

  const [customerRes, projectRes, blockRes, contractRes] = await Promise.all([
    customerId
      ? admin
          .from('customers')
          .select('name, email, phone')
          .eq('id', customerId)
          .maybeSingle()
      : Promise.resolve({ data: null, error: null }),
    projectId
      ? admin.from('projects').select('id, name').eq('id', projectId).maybeSingle()
      : Promise.resolve({ data: null, error: null }),
    blockId
      ? admin
          .from('blocks')
          .select('id, block_name, name, number, lot_number')
          .eq('id', blockId)
          .maybeSingle()
      : Promise.resolve({ data: null, error: null }),
    admin
      .from('contracts')
      .select('contract_number, sale_id')
      .eq('sale_id', saleId)
      .order('is_current', { ascending: false, nullsFirst: false })
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle(),
  ]);

  const block = blockRes.data as {
    block_name?: string;
    name?: string;
    number?: string;
    lot_number?: string;
  } | null;

  const quadra = block?.block_name || block?.name || null;
  const lote = block?.number || block?.lot_number || null;
  const lotLabel =
    formatSaleLotsLabel(
      {
        id: saleId,
        block_id: blockId,
        lot_id: (saleRow.lot_id as string | null) ?? null,
      },
      blockRes.data ? [blockRes.data] : [],
    ) || (quadra && lote ? `QD ${quadra} — LT ${lote}` : null);

  return {
    customerName: customerRes.data?.name ? String(customerRes.data.name) : null,
    customerEmail: customerRes.data?.email ? String(customerRes.data.email) : null,
    customerPhone: customerRes.data?.phone ? String(customerRes.data.phone) : null,
    projectName: projectRes.data?.name ? String(projectRes.data.name) : null,
    quadra,
    lote,
    lotLabel,
    contractNumber: contractRes.data?.contract_number
      ? String(contractRes.data.contract_number)
      : null,
    financialAccountId: saleRow.financial_account_id
      ? String(saleRow.financial_account_id)
      : null,
    installmentCorrectionType: saleRow.installment_correction_type
      ? String(saleRow.installment_correction_type)
      : null,
  };
}

export async function getSaleChargesSummary(
  admin: SupabaseClient,
  companyId: string,
  saleId: string,
): Promise<SaleChargesSummary> {
  const context = await loadSaleContext(admin, companyId, saleId);
  const installments = await loadSaleScopedInstallments(admin, companyId, saleId);
  const installmentIds = installments.map((r) => String(r.id));
  let charges = await listCompanyAsaasChargesForInstallments(
    admin,
    companyId,
    installmentIds,
  );

  let hasFinancialAccount = false;
  let financialAccountName: string | null = null;
  let financialAccountBlockReason: string | null = null;
  let resolvedAccountId: string | null = context.financialAccountId;
  let resolvedProvider: string | null = null;

  const resolvedSale = await resolveFinancialAccountForSaleOptional(admin, companyId, {
    financialAccountId: context.financialAccountId,
    projectId: null,
  });
  if (resolvedSale?.account) {
    hasFinancialAccount = true;
    financialAccountName = resolvedSale.account.name || null;
    resolvedAccountId = resolvedSale.account.id || resolvedAccountId;
    resolvedProvider = resolvedSale.account.provider || null;
  }

  if (!hasFinancialAccount && installments.length > 0) {
    try {
      const first = installments[0];
      const resolved = await resolveFinancialAccountForInstallment(admin, companyId, {
        financial_account_id: first.financial_account_id,
        sale_id: saleId,
        project_id: first.project_id,
        sales: { financial_account_id: context.financialAccountId },
      });
      hasFinancialAccount = true;
      financialAccountName = resolved.account.name || null;
      resolvedAccountId = resolved.account.id || resolvedAccountId;
      resolvedProvider = resolved.account.provider || resolvedProvider;
    } catch (err) {
      financialAccountBlockReason =
        err instanceof Error
          ? err.message
          : 'Configure uma conta financeira recebedora na venda ou no empreendimento antes de gerar cobranças.';
    }
  }

  if (!hasFinancialAccount && !financialAccountBlockReason) {
    financialAccountBlockReason =
      'Esta venda não possui conta financeira configurada. Defina a conta recebedora na aba Dados (ou conta padrão da empresa) antes de gerar cobranças.';
  }

  if (!isC6ProviderCode(resolvedProvider)) {
    try {
      const identified = await resolveSaleChargesProvider(admin, companyId, saleId);
      if (identified.provider === 'C6') {
        resolvedProvider = 'C6';
        financialAccountName = financialAccountName || identified.financialAccountName;
        resolvedAccountId = resolvedAccountId || identified.financialAccountId;
        hasFinancialAccount = hasFinancialAccount || Boolean(identified.financialAccountId);
      }
    } catch {
      // Conta Asaas ou Inter já resolvida acima. A falha de identificação não apaga a leitura.
    }
  }

  if (isC6ProviderCode(resolvedProvider)) {
    charges = await listC6ChargesForInstallments(admin, companyId, installmentIds);
  }

  const pendingAttemptInstallmentIds = new Set<string>();
  const isInterProvider = String(resolvedProvider || '').trim().toUpperCase() === 'INTER';
  if (!isC6ProviderCode(resolvedProvider) && !isInterProvider) {
    const attempts = await listAsaasChargeAttemptsForInstallments(admin, companyId, installmentIds);
    for (const attempt of attempts.values()) {
      if (isAsaasChargeAttemptPending(attempt)) pendingAttemptInstallmentIds.add(attempt.installmentId);
    }
  }

  const beneficiary = resolvedAccountId
    ? await resolveSaleCarneBeneficiary(admin, companyId, resolvedAccountId)
    : resolveSaleCarneBeneficiaryFromSources({});

  if (beneficiary.warnings.length) {
    console.warn('[sale-charges] beneficiary cadastral', {
      sale_id: saleId,
      company_id: companyId,
      document_source: beneficiary.documentSource,
      missing_document: beneficiary.missingDocument,
      divergence: beneficiary.companyDocumentDivergence,
    });
  }

  const legacyGroupedSchedule = groupedScheduleFollowsLegacyRules({
    saleScheduleMode: await loadSaleSignalScheduleMode(admin, saleId),
    receipts: installments,
  });

  return buildSaleChargesSummaryFromRows({
    saleId,
    companyId,
    installments,
    charges,
    separateScheduleAuthorized: (row) =>
      legacyGroupedSchedule ||
      isRecantoSeparateSignalAllowed(
        row.company_id || row.tenant_id || companyId,
        row.project_id,
      ),
    context,
    financialAccountName,
    hasFinancialAccount,
    financialAccountBlockReason,
    pendingAttemptInstallmentIds,
    beneficiaryDocumentMissing: beneficiary.missingDocument,
    beneficiaryDocumentDivergence: beneficiary.companyDocumentDivergence,
    beneficiaryWarnings: beneficiary.warnings,
    beneficiaryDocumentSource: beneficiary.documentSource,
    installmentCorrectionType: context.installmentCorrectionType,
  });
}

/**
 * Resolve nome/CPF-CNPJ do beneficiário (Asaas commercialInfo → conta → empresa).
 * Não persiste retorno do Asaas. Uma chamada commercialInfo por conta/request.
 */
export async function resolveSaleCarneBeneficiary(
  admin: SupabaseClient,
  companyId: string,
  financialAccountId: string,
): Promise<SaleCarneBeneficiaryResolved> {
  let asaas: { cpfCnpj?: string | null; companyName?: string | null } | null = null;
  let financialAccount: {
    document?: string | null;
    beneficiaryName?: string | null;
    name?: string | null;
  } | null = null;

  try {
    const account = await getCompanyFinancialAccountById(
      admin,
      companyId,
      financialAccountId,
    );
    if (account) {
      financialAccount = {
        document: account.document,
        beneficiaryName: account.beneficiaryName,
        name: account.name,
      };
      if (!isC6ProviderCode(account.provider)) try {
        const { apiKey, environment } = await loadAsaasApiKeyForFinancialAccount(
          admin,
          financialAccountId,
          companyId,
        );
        const commercial = await asaasCompanyFetchCommercialInfo(apiKey, environment);
        if (commercial) {
          asaas = {
            cpfCnpj: commercial.cpfCnpj || null,
            companyName: commercial.companyName || commercial.name || null,
          };
        }
      } catch (err) {
        console.warn(
          '[sale-charges] commercialInfo fallback',
          err instanceof Error ? err.message : 'erro',
        );
      }
    }
  } catch (err) {
    console.warn(
      '[sale-charges] financial account load',
      err instanceof Error ? err.message : 'erro',
    );
  }

  const { data: company } = await admin
    .from('companies')
    .select('id, cnpj, razao_social, fantasy_name, name')
    .eq('id', companyId)
    .maybeSingle();

  return resolveSaleCarneBeneficiaryFromSources({
    asaas,
    financialAccount,
    company: company
      ? {
          cnpj: company.cnpj ? String(company.cnpj) : null,
          razaoSocial: company.razao_social
            ? String(company.razao_social)
            : company.name
              ? String(company.name)
              : null,
          fantasyName: company.fantasy_name ? String(company.fantasy_name) : null,
        }
      : null,
  });
}

export async function generateMissingSaleChargesBatch(
  admin: SupabaseClient,
  params: {
    companyId: string;
    saleId: string;
    userId?: string | null;
    limit?: number;
    confirmed: boolean;
  },
): Promise<GenerateMissingSaleChargesResult> {
  if (!params.confirmed) {
    throw new Error('Confirmação obrigatória para gerar cobranças faltantes.');
  }

  const limit = Math.min(
    Math.max(1, Number(params.limit) || SALE_CHARGES_GENERATE_BATCH_LIMIT),
    SALE_CHARGES_GENERATE_BATCH_LIMIT,
  );

  const summary = await getSaleChargesSummary(admin, params.companyId, params.saleId);
  if (!summary.hasFinancialAccount) {
    throw new Error(
      summary.financialAccountBlockReason ||
        'Conta financeira não configurada para esta venda.',
    );
  }

  const providerInfo = await resolveSaleChargesProvider(admin, params.companyId, params.saleId);
  const missing = summary.missingInstallmentIds;
  const batch = missing.slice(0, limit);
  const progressTotal =
    summary.chargesMissing + summary.chargesGenerated + summary.chargesAwaitingConfirmation;
  let created = 0;
  let reused = 0;
  let skipped = 0;
  let processed = 0;
  let stoppedByTimeBudget = false;
  let rateLimited: { retryAfterMs: number } | null = null;
  const errors: Array<{ installmentId: string; message: string }> = [];

  if (providerInfo.provider === 'C6') {
    processed = batch.length;
    if (!(await isC6EmissionActivated(admin, params.companyId))) {
      throw new Error(c6PendingBoletoBatchRefusal());
    }
    const existingCharges = await listC6ChargesForInstallments(admin, params.companyId, batch);
    const alreadyIssuedIds = existingCharges
      .filter((charge) => Boolean(charge.asaasPaymentId))
      .map((charge) => String(charge.installmentId));
    const planned = planC6PendingBoletoInstallments({
      installmentIds: batch,
      alreadyIssuedIds,
    });
    skipped += batch.length - planned.length;
    await assertC6PayersReadyForInstallments(admin, params.companyId, planned);
    const batchResult = await emitC6PendingBoletosWhenReleased({
      admin,
      companyId: params.companyId,
      installmentIds: planned,
      userId: params.userId,
    });
    created += batchResult.created;
    reused += batchResult.reused;
    errors.push(...batchResult.errors);
  } else {
    const startedAt = Date.now();
    for (const installmentId of batch) {
      if (processed > 0 && Date.now() - startedAt > SALE_CHARGES_BATCH_TIME_BUDGET_MS) {
        stoppedByTimeBudget = true;
        break;
      }
      processed += 1;
      try {
        const before = await listCompanyAsaasChargesForInstallments(admin, params.companyId, [
          installmentId,
        ]);
        const existing = before[0] || null;
        const charge = await createCompanyInstallmentCharge(admin, {
          companyId: params.companyId,
          installmentId,
          billingType: 'BOLETO',
          userId: params.userId,
        });
        if (
          existing &&
          (existing.id === charge.id ||
            existing.asaasPaymentId === charge.asaasPaymentId)
        ) {
          reused += 1;
        } else {
          created += 1;
        }
      } catch (err) {
        if (err instanceof CompanyAsaasChargePaidError) {
          skipped += 1;
          continue;
        }
        if (err instanceof CompanyAsaasIntegrationInactiveError) {
          throw err;
        }
        const retryAfterMs = asaasRateLimitRetryAfterMs(err);
        if (retryAfterMs != null) {
          rateLimited = { retryAfterMs };
          errors.push({
            installmentId,
            message: `Asaas limitou as requisições (HTTP 429). Aguarde ${Math.ceil(retryAfterMs / 1000)} s e gere novamente.`,
          });
          break;
        }
        const message =
          err instanceof CompanyAsaasCustomerDocumentMissingError
            ? err.message
            : err instanceof Error
              ? err.message
              : 'Erro ao gerar cobrança';
        errors.push({ installmentId, message });
      }
    }
  }

  const after = await getSaleChargesSummary(admin, params.companyId, params.saleId);

  try {
    await admin.from('audit_logs').insert({
      tenant_id: params.companyId,
      company_id: params.companyId,
      user_id: params.userId || null,
      module: 'FINANCE',
      action: SALE_CHARGES_AUDIT_GENERATE,
      reference_id: params.saleId,
      description: JSON.stringify({
        sale_id: params.saleId,
        batch_limit: limit,
        requested: processed,
        created,
        reused,
        skipped,
        errors: errors.length,
        remaining_missing: after.chargesMissing,
        awaiting_confirmation: after.chargesAwaitingConfirmation,
        stopped_by_time_budget: stoppedByTimeBudget,
        rate_limited: rateLimited,
      }),
    });
  } catch (auditErr) {
    console.warn('[sale-charges] audit', auditErr);
  }

  return {
    saleId: params.saleId,
    batchLimit: limit,
    requested: processed,
    processed,
    created,
    reused,
    skipped,
    errors,
    remainingMissing: after.chargesMissing,
    awaitingConfirmation: after.chargesAwaitingConfirmation,
    stoppedByTimeBudget,
    rateLimited,
    progressDone: after.chargesGenerated,
    progressTotal: Math.max(progressTotal, after.eligibleInstallments),
  };
}

/**
 * Para cada parcela aguardando confirmação: consulta o Asaas pela referência,
 * vincula a cobrança encontrada ou libera nova emissão quando a ausência é confirmada.
 */
export async function recoverPendingSaleChargeAttempts(
  admin: SupabaseClient,
  params: { companyId: string; saleId: string; userId?: string | null },
  deps: {
    recover: typeof recoverCompanyInstallmentCharge;
    now: () => number;
  } = { recover: recoverCompanyInstallmentCharge, now: Date.now },
): Promise<SaleChargesRecoveryResult> {
  const summary = await getSaleChargesSummary(admin, params.companyId, params.saleId);
  const pending = summary.awaitingConfirmationInstallments.map((row) => row.id);
  const result: SaleChargesRecoveryResult = {
    pending: pending.length,
    linked: 0,
    released: 0,
    settling: 0,
    divergent: 0,
    divergentMessages: [],
    lookupFailed: 0,
    inFlight: 0,
    errors: 0,
    notProcessed: 0,
    retryAfterMs: null,
    rateLimitedRetryAfterMs: null,
  };
  const startedAt = deps.now();
  for (const installmentId of pending) {
    if (
      result.rateLimitedRetryAfterMs != null ||
      deps.now() - startedAt > SALE_CHARGES_RECOVERY_TIME_BUDGET_MS
    ) {
      result.notProcessed += 1;
      continue;
    }
    try {
      await deps.recover(admin, { companyId: params.companyId, installmentId, userId: params.userId });
      result.linked += 1;
    } catch (err) {
      if (!(err instanceof CompanyAsaasChargeRecoveryPendingError)) {
        console.warn('[sale-charges] recovery', installmentId, err instanceof Error ? err.message : err);
        result.errors += 1;
        result.rateLimitedRetryAfterMs = asaasRateLimitRetryAfterMs(err);
        continue;
      }
      const outcome = err.outcome;
      if (outcome.kind === 'absent_confirmed' || outcome.kind === 'not_pending') result.released += 1;
      else if (outcome.kind === 'settling') {
        result.settling += 1;
        result.retryAfterMs = Math.max(result.retryAfterMs ?? 0, outcome.retryAfterMs);
      } else if (outcome.kind === 'divergent') {
        result.divergent += 1;
        result.divergentMessages.push(outcome.reason);
      } else if (outcome.kind === 'lookup_failed') {
        result.lookupFailed += 1;
        result.rateLimitedRetryAfterMs = asaasRateLimitRetryAfterMs(outcome.error);
      } else result.inFlight += 1;
    }
  }
  return result;
}

export async function syncSaleChargesStatuses(
  admin: SupabaseClient,
  params: { companyId: string; saleId: string; userId?: string | null },
) {
  const providerInfo = await resolveSaleChargesProvider(admin, params.companyId, params.saleId);
  const recovery =
    providerInfo.provider === 'C6' ? null : await recoverPendingSaleChargeAttempts(admin, params);

  const installments = await loadSaleScopedInstallments(
    admin,
    params.companyId,
    params.saleId,
  );
  const ids = installments.map((r) => String(r.id));
  const result = await bulkUpdateCompanyChargeStatuses(admin, params.companyId, ids);

  try {
    await admin.from('audit_logs').insert({
      tenant_id: params.companyId,
      company_id: params.companyId,
      user_id: params.userId || null,
      module: 'FINANCE',
      action: SALE_CHARGES_AUDIT_SYNC,
      reference_id: params.saleId,
      description: JSON.stringify({
        sale_id: params.saleId,
        paid: result.paid,
        pending: result.pending,
        failed: result.failed,
        skipped: result.skipped,
        recovery,
      }),
    });
  } catch (auditErr) {
    console.warn('[sale-charges] sync audit', auditErr);
  }

  const summary = await getSaleChargesSummary(admin, params.companyId, params.saleId);
  return { sync: result, recovery, summary };
}

export async function listPrintableSaleCharges(
  admin: SupabaseClient,
  companyId: string,
  saleId: string,
): Promise<{
  summary: SaleChargesSummary;
  charges: CompanyAsaasChargeResponse[];
  installments: SaleChargeInstallmentRow[];
}> {
  const summary = await getSaleChargesSummary(admin, companyId, saleId);
  const installments = await loadSaleScopedInstallments(admin, companyId, saleId);
  const charges = await listCompanyAsaasChargesForInstallments(
    admin,
    companyId,
    installments.map((r) => String(r.id)),
  );
  const printable = charges.filter(isPrintablePendingCharge);
  return { summary, charges: printable, installments };
}

/**
 * Garante linha digitável / barcode / nosso número oficiais via
 * GET /payments/{id}/identificationField antes de montar o carnê.
 */
export async function enrichSaleChargesForCarnePdf(
  admin: SupabaseClient,
  companyId: string,
  charges: CompanyAsaasChargeResponse[],
): Promise<CompanyAsaasChargeResponse[]> {
  const out: CompanyAsaasChargeResponse[] = [];

  for (const charge of charges) {
    if (chargeHasOfficialBoletoLine(charge) && charge.nossoNumero) {
      out.push(charge);
      continue;
    }

    const accountId = charge.financialAccountId;
    if (!accountId || !charge.asaasPaymentId) {
      out.push(charge);
      continue;
    }

    try {
      const { apiKey, environment } = await loadAsaasApiKeyForFinancialAccount(
        admin,
        accountId,
        companyId,
      );
      const enriched = await asaasCompanyEnrichPaymentArtifacts(
        apiKey,
        environment,
        charge.asaasPaymentId,
        {
          billingType: charge.billingType,
          existingPixCopy: charge.pixCopyPaste,
        },
      );

      const digitable =
        enriched.bankSlipIdentification ||
        (isOfficialDigitableLine(charge.bankSlipIdentification)
          ? charge.bankSlipIdentification
          : null);

      const rawPayload = {
        ...(enriched.payment as Record<string, unknown>),
        identificationField: enriched.payment.identificationField,
        nossoNumero: enriched.payment.nossoNumero,
        barCode: enriched.payment.barCode,
        invoiceNumber: enriched.payment.invoiceNumber,
      };

      const updated = await updateCompanyAsaasCharge(admin, charge.id, companyId, {
        bankSlipIdentification: digitable,
        bankSlipUrl: enriched.payment.bankSlipUrl ?? charge.bankSlipUrl,
        invoiceUrl: enriched.payment.invoiceUrl ?? charge.invoiceUrl,
        pixQrCode: enriched.pixQrCode || charge.pixQrCode,
        pixCopyPaste: enriched.pixCopyPaste || charge.pixCopyPaste,
        rawPayload,
      });
      out.push(updated);
    } catch (err) {
      console.warn('[sale-charges] enrich carne', charge.id, err);
      out.push(charge);
    }
  }

  return out.filter(chargeHasOfficialBoletoLine);
}

export async function loadSaleCarnePayerInfo(
  admin: SupabaseClient,
  _companyId: string,
  customerId: string | null | undefined,
): Promise<{
  name: string;
  document: string;
  address?: string | null;
  neighborhood?: string | null;
  city?: string | null;
  state?: string | null;
  zip?: string | null;
  formattedAddress?: string;
} | null> {
  if (!customerId) return null;
  const { data, error } = await admin
    .from('customers')
    .select(
      'name, cpf_cnpj, document, address, neighborhood, city, state, state_uf, cep, zip_code',
    )
    .eq('id', customerId)
    .maybeSingle();

  if (error || !data) return null;
  const row = data as Record<string, unknown>;
  const address = row.address ? String(row.address) : null;
  const neighborhood = row.neighborhood ? String(row.neighborhood) : null;
  const city = row.city ? String(row.city) : null;
  const state = String(row.state_uf || row.state || '') || null;
  const zip = String(row.cep || row.zip_code || '') || null;
  return {
    name: String(row.name || '').trim(),
    document: String(row.cpf_cnpj || row.document || '').trim(),
    address,
    neighborhood,
    city,
    state,
    zip,
    formattedAddress: formatPayerAddressForCarne({
      address,
      neighborhood,
      city,
      state,
      stateUf: row.state_uf ? String(row.state_uf) : state,
      cep: zip,
      zipCode: row.zip_code ? String(row.zip_code) : zip,
    }),
  };
}
