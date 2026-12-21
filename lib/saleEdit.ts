/**
 * Carregar e atualizar vendas concluídas (lote vendido no mapa GIS).
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import {
  customerToFormValues,
  mergeCustomerData,
  mergeCustomerPatchFromForm,
  normalizeDocument,
  type CustomerFormValues,
  type CustomerRecord,
} from '@/lib/customerIdentity';
import { logCustomerAudit } from '@/lib/customerAudit';
import {
  customerChangeLooksLikeTitleTransfer,
  customerDocumentDigitsChanged,
  SALE_CADASTRAL_EDIT_CPF_LOCKED_MESSAGE,
  SALE_CADASTRAL_EDIT_TITLE_TRANSFER_MESSAGE,
  type SaleCadastralFormLike,
} from '@/lib/saleCadastralEdit';
import {
  formatCurrencyBRL,
  logLotAuditEvent,
  lotAuditContextFromBlock,
} from '@/lib/lotAudit';
import type { LotFormConfirmPayload } from '@/components/map/CustomerLotFormModal';
import { buyerSnapshotFromForm, isBuyerLegalEntity } from '@/lib/buyerLegalEntity';
import {
  classifyLegacySchedule,
  LEGACY_CLASSIFICATION_SAVED_MESSAGE,
  LegacySchedulePreviewError,
  legacyClassificationPreviewMessage,
} from '@/lib/finance/legacyScheduleClassification';
import {
  isMissingScheduleGroupColumn,
  mergeScheduleGroups,
  SEPARATE_SIGNAL_RECALC_BLOCKED_MESSAGE,
} from '@/lib/finance/recantoReceiptSchedule';
import { readPersistedSeparateSignalForm } from '@/lib/recantoSeparateSignalForm';
import { addMonthsKeepingEndOfMonth, splitCents } from '@/lib/recantoBrokerageInstallments';
import { buildOfficialSalesUpdatePatch } from '@/lib/salesWriteSchema';
import { saleSpouseFormFieldsFromSale } from '@/lib/saleSpouseFields';
import {
  buildSaleEditFinancePayloads,
  isLotScheduleReceipt,
  isPaidFinanceReceipt,
  isPendingFinanceReceipt,
  isSignalScheduleReceipt,
  LEGACY_SIGNAL_EDIT_BLOCKED_MESSAGE,
  LEGACY_SIGNAL_SEPARATED_SAVE_MESSAGE,
  legacySignalPlanConflicts,
  lotPayloadsWithoutEmbeddedSignal,
  planExplicitSeparateSignalEdit,
  planInPlaceScheduleEdit,
  planSeparatedSignalScheduleEdit,
  planFullFinanceRecalc,
  planPartialFinanceRecalc,
  resolveFinanceScheduleEditLock,
  saleEditShouldRewriteReceipts,
} from '@/lib/saleEditFinanceRecalc';
import { parseCurrencyBRLNumber } from '@/lib/currencyBrl';
import {
  SALE_EDIT_ACCOUNT_ONLY_NO_REGEN_MESSAGE,
  SALE_EDIT_SIGNED_CONTRACT_PRESERVE_MESSAGE,
  saleEditIsFinancialAccountOnlyChange,
  shouldMarkContractNeedsRegenerateAfterSaleEdit,
} from '@/lib/saleEditContractIntegrity';
import {
  DEFAULT_INSTALLMENT_CORRECTION_TYPE,
  normalizeInstallmentCorrectionType,
} from '@/lib/installmentCorrectionType';
import { resolveSaleContractModelFromContext } from '@/lib/contractModel';
import {
  assertLfEstrelaCorrectionCoherentWithHardcodedLegal,
  resolvePersistInstallmentCorrectionType,
  usesSplitDownPaymentFinance,
} from '@/lib/saleFinanceConfig';
import { buildSplitDownPaymentPersistFields } from '@/lib/recantoSignalRemaining';

import { isPartnerPanelAdmin } from '@/lib/partnerPanelAdmin';
import { cpfCnpjIlikePatterns, matchesCpfCnpj } from '@/lib/inputMasks';
import {
  BALLOON_EDIT_LOCKED_MESSAGE,
  BALLOON_MIGRATION_REQUIRED_MESSAGE,
  emptyBalloonFormConfig,
  resolveSaleBalloonPlan,
  validateSaleBalloonConfiguration,
  type SaleBalloonFormConfig,
} from '@/lib/saleBalloonInstallments';
import {
  balloonSalesPatchFromPlan,
  loadSaleBalloonRows,
  probeBalloonSchemaAvailable,
  replaceSaleBalloonInstallments,
  saleHasGeneratedCharges,
} from '@/lib/saleBalloonRepository';
import {
  downPaymentReducesInstallmentBase,
  resolveInstallmentPrincipal,
} from '@/lib/saleInstallmentCalc';
import { resolveSalePaymentMode } from '@/lib/salePaymentMode';
import {
  buildRecantoInstallmentSalesSnapshot,
  normalizeRecantoInstallmentDefinitionMode,
} from '@/lib/recantoFixedInstallmentPlan';
import {
  classifyDueDateOnlyEdit,
  DUE_DATE_EDIT_CHARGES_BLOCKED_MESSAGE,
  withEffectiveSaleDueDates,
  type DueDateReceiptRef,
} from '@/lib/saleDueDateEdit';

export function canEditCompletedSale(role?: string | null): boolean {
  return isPartnerPanelAdmin(role);
}

export { DUE_DATE_EDIT_CHARGES_BLOCKED_MESSAGE };

export const DUE_DATE_EDIT_USE_API_MESSAGE =
  'Alteração de vencimentos deve usar POST /api/sales/[saleId]/due-date-edit.';

export type SaleEditLoadedContext = {
  saleId: string;
  contractId: string | null;
  customerId: string;
  lotPrice: number;
  form: CustomerFormValues & {
    payment_type: string;
    discount_value: string;
    down_payment: string;
    down_payment_due_date: string;
    installments_count: string;
    first_installment_due_date: string;
    broker_id: string;
    notes: string;
    financial_account_id?: string;
    signal_contract_value?: string;
    signal_paid_at_sale?: string;
    signal_remaining_payment_mode?: 'FIRST_INSTALLMENTS' | 'ALL_INSTALLMENTS' | '';
    signal_remaining_installments?: string;
    installment_definition_mode?: string;
    regular_installment_amount?: string;
    generate_residual_installment?: boolean;
    use_balloon_installments?: boolean;
    balloon_config?: SaleBalloonFormConfig | null;
    balloon_locked?: boolean;
  };
  saleBefore: Record<string, unknown>;
  customerBefore: Record<string, unknown>;
};

const isPaidReceipt = isPaidFinanceReceipt;

export async function loadSaleEditContext(
  supabase: SupabaseClient,
  params: { blockId: string; saleId?: string | null },
): Promise<SaleEditLoadedContext> {
  console.log('EDIT_SALE_CLICK', { blockId: params.blockId, saleId: params.saleId });

  let sale: Record<string, unknown> | null = null;

  if (params.saleId) {
    const { data } = await supabase
      .from('sales')
      .select('*')
      .eq('id', params.saleId)
      .maybeSingle();
    sale = data;
  }

  if (!sale) {
    const { data } = await supabase
      .from('sales')
      .select('*')
      .eq('block_id', params.blockId)
      .in('status', ['ACTIVE', 'ativo', 'active'])
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    sale = data;
  }

  if (!sale?.id) {
    const { data } = await supabase
      .from('sales')
      .select('*')
      .eq('block_id', params.blockId)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    sale = data;
  }

  if (!sale?.id) {
    throw new Error('Venda ativa não encontrada para este lote.');
  }

  const saleId = sale.id as string;
  console.log('EDIT_SALE_LOADED', { saleId });

  const customerId = sale.customer_id as string;
  if (!customerId) {
    throw new Error('Cliente da venda não encontrado.');
  }

  const { data: customer, error: custErr } = await supabase
    .from('customers')
    .select('*')
    .eq('id', customerId)
    .single();

  if (custErr || !customer) {
    throw new Error('Não foi possível carregar o cliente da venda.');
  }

  let customerMerged = customer as CustomerRecord;
  const doc = normalizeDocument(
    String(customer.cpf_cnpj || customer.document || ''),
  );
  if (doc.length >= 11) {
    const patterns = cpfCnpjIlikePatterns(doc);
    const orParts = patterns.map((p) => `cpf_cnpj.ilike.%${p}%`);
    const { data: clientRows } = await supabase
      .from('clients')
      .select('*')
      .or(orParts.join(','))
      .limit(5);
    const clientRow = (clientRows || []).find((row) =>
      matchesCpfCnpj(doc, row.cpf_cnpj),
    );
    if (clientRow) {
      customerMerged = mergeCustomerData(
        customer,
        clientRow,
      ) as CustomerRecord;
    }
  }

  console.log('EDIT_SALE_CUSTOMER_LOADED', { customerId });

  const { data: receipts } = await supabase
    .from('finance_receipts')
    .select('*')
    .eq('sale_id', saleId)
    .neq('status', 'cancelled')
    .order('installment_number', { ascending: true });

  console.log('EDIT_SALE_FINANCE_LOADED', {
    saleId,
    receipts: receipts?.length ?? 0,
  });

  const balloonRows = await loadSaleBalloonRows(supabase, saleId);
  const balloonLocked = await saleHasGeneratedCharges(supabase, saleId);
  const useBalloon =
    Boolean(sale.use_balloon_installments) || balloonRows.length > 0;
  const balloonConfig =
    (sale.balloon_config as SaleBalloonFormConfig | null) ||
    (useBalloon
      ? {
          ...emptyBalloonFormConfig(),
          mode: (sale.balloon_mode as SaleBalloonFormConfig['mode']) || 'MANUAL',
          manualCount: balloonRows.length || 1,
          manualRows: balloonRows.map((r) => ({
            installmentNumber: String(r.installment_number),
            additionalAmount: String(r.additional_amount ?? ''),
            dueDate: r.due_date ? String(r.due_date).split('T')[0] : '',
          })),
        }
      : emptyBalloonFormConfig());

  const paidSignal = (receipts || []).find(
    (r) => Number(r.installment_number) === -1 && isPaidReceipt(r),
  );
  const entryReceipt = (receipts || []).find((r) => Number(r.installment_number) === 0);
  const separateSignal = readPersistedSeparateSignalForm({ sale, receipts: receipts || [] });
  const lotReceipts = (receipts || []).filter((row) => isLotScheduleReceipt(row));
  const firstParcel = lotReceipts.find((row) => Number(row.installment_number) === 1);
  const cashReceipt =
    lotReceipts.find((row) => Number(row.installment_number) === 1 && isPaidReceipt(row)) ||
    lotReceipts[0] ||
    (receipts || [])[0];

  const paymentType = String(sale.payment_type || 'À vista');
  const paymentMode = resolveSalePaymentMode({
    payment_type: paymentType,
    installments_count: sale.installments_count,
    down_payment: sale.down_payment,
  });
  const lotPrice = Number(sale.lot_price ?? sale.agreed_price ?? 0) || 0;
  const discountVal = Number(sale.discount ?? sale.discount_value ?? 0) || 0;

  let downPaymentDue =
    (sale.down_payment_due_date as string) ||
    entryReceipt?.due_date ||
    (paymentMode.isImmediateCash || paymentMode.isSingleFuture
      ? cashReceipt?.due_date
      : null) ||
    '';
  let firstInstDue =
    separateSignal?.lot_schedule_first_due_date ||
    (sale.first_installment_due_date as string) ||
    firstParcel?.due_date ||
    '';

  if (downPaymentDue && String(downPaymentDue).includes('T')) {
    downPaymentDue = String(downPaymentDue).split('T')[0];
  }
  if (firstInstDue && String(firstInstDue).includes('T')) {
    firstInstDue = String(firstInstDue).split('T')[0];
  }

  const { data: contract } = await supabase
    .from('contracts')
    .select('id, contract_number, status, needs_regenerar')
    .eq('sale_id', saleId)
    .in('status', ['ativo', 'active', 'assinado'])
    .order('is_current', { ascending: false, nullsFirst: false })
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  const form = {
    ...customerToFormValues(customerMerged),
    ...saleSpouseFormFieldsFromSale(sale),
    payment_type: paymentType,
    discount_value: discountVal > 0 ? formatCurrencyBRL(discountVal) : '',
    down_payment: formatCurrencyBRL(
      Number(
        sale.signal_contract_value ??
          sale.down_payment ??
          entryReceipt?.amount ??
          0,
      ) || 0,
    ),
    signal_contract_value: formatCurrencyBRL(
      Number(
        sale.signal_contract_value ??
          sale.down_payment ??
          entryReceipt?.amount ??
          0,
      ) || 0,
    ),
    signal_paid_at_sale:
      sale.signal_paid_at_sale != null
        ? formatCurrencyBRL(Number(sale.signal_paid_at_sale) || 0)
        : entryReceipt && isPaidReceipt(entryReceipt)
          ? formatCurrencyBRL(Number(entryReceipt.amount) || 0)
          : '',
    signal_remaining_payment_mode:
      (sale.signal_remaining_payment_mode as
        | 'FIRST_INSTALLMENTS'
        | 'ALL_INSTALLMENTS'
        | '') || 'FIRST_INSTALLMENTS',
    signal_remaining_installments:
      sale.signal_remaining_installments != null
        ? String(sale.signal_remaining_installments)
        : '',
    installment_definition_mode: normalizeRecantoInstallmentDefinitionMode(
      sale.installment_definition_mode as string | null | undefined,
    ),
    regular_installment_amount:
      sale.regular_installment_amount != null &&
      Number(sale.regular_installment_amount) > 0
        ? formatCurrencyBRL(Number(sale.regular_installment_amount) || 0)
        : '',
    generate_residual_installment:
      sale.has_residual_installment === true ||
      (sale.residual_installment_amount != null &&
        Number(sale.residual_installment_amount) > 0),
    down_payment_due_date: downPaymentDue ? String(downPaymentDue) : '',
    installments_count: String(sale.installments_count ?? 1),
    first_installment_due_date: firstInstDue ? String(firstInstDue) : '',
    broker_id: String(sale.broker_id || ''),
    financial_account_id: String(sale.financial_account_id || ''),
    notes: String(sale.notes || ''),
    installment_correction_type: normalizeInstallmentCorrectionType(
      sale.installment_correction_type ?? DEFAULT_INSTALLMENT_CORRECTION_TYPE,
    ),
    reservation_signal_paid: paidSignal ? Number(paidSignal.amount) || 0 : 0,
    signal_amount: paidSignal ? String(paidSignal.amount) : '',
    signal_date: paidSignal?.due_date ? String(paidSignal.due_date).split('T')[0] : '',
    use_balloon_installments: useBalloon,
    balloon_config: balloonConfig,
    balloon_locked: balloonLocked,
    ...(separateSignal
      ? {
          signal_schedule_mode: separateSignal.signal_schedule_mode,
          signal_installment_count: separateSignal.signal_installment_count,
          signal_first_due_date: separateSignal.signal_first_due_date,
          lot_schedule_start_mode: separateSignal.lot_schedule_start_mode,
          hold_lot_charges_until_signal_settled:
            separateSignal.hold_lot_charges_until_signal_settled,
        }
      : {}),
  };

  return {
    saleId,
    contractId: (contract?.id as string) || null,
    customerId,
    lotPrice,
    form,
    saleBefore: withEffectiveSaleDueDates({ ...sale }, (receipts || []) as DueDateReceiptRef[]),
    customerBefore: { ...customerMerged },
  };
}

export async function updateSaleFromEdit(
  supabase: SupabaseClient,
  params: {
    lot: {
      id: string;
      project_id?: string | null;
      price?: number;
      saleId: string;
      contractId?: string | null;
    };
    tenantId: string;
    userId: string;
    data: LotFormConfirmPayload;
    saleBefore: Record<string, unknown>;
    customerBefore: Record<string, unknown>;
    customerId: string;
  },
): Promise<{
  contractId: string | null;
  financeChanged: boolean;
  dueDateOnly?: boolean;
  needsRegenerarMarked?: boolean;
  legacyClassificationApplied?: boolean;
  financialAccountOnly?: boolean;
  contractMarkedForRegen?: boolean;
  preserveSignedDocument?: boolean;
  message?: string | null;
}> {
  const { lot, tenantId, userId, data, saleBefore, customerBefore, customerId } =
    params;
  const saleId = lot.saleId;
  const finalPrice = data.lot_value;
  const brokerId = data.broker_id?.trim() ? data.broker_id : null;

  // Caminho due-date-only: bloqueia escrita pelo cliente browser (B1).
  // Persistência autorizada somente em POST /api/sales/[saleId]/due-date-edit.
  const dueOnlyClass = classifyDueDateOnlyEdit({
    saleBefore,
    form: data as unknown as Record<string, unknown>,
  });
  if (dueOnlyClass.isDueDateOnly) {
    const saleCompany = String(
      saleBefore.company_id || saleBefore.tenant_id || '',
    ).trim();
    if (saleCompany && saleCompany !== tenantId) {
      throw new Error('Venda não pertence à empresa da sessão.');
    }
    throw new Error(DUE_DATE_EDIT_USE_API_MESSAGE);
  }

  const { data: companyRow } = await supabase
    .from('companies')
    .select('contract_model')
    .eq('id', tenantId)
    .maybeSingle();

  const projectId =
    String(lot.projectId || lot.project_id || saleBefore.project_id || '').trim() ||
    null;
  let projectModel: unknown = null;
  let projectName: unknown = null;
  if (projectId) {
    const { data: projectRow } = await supabase
      .from('projects')
      .select('contract_model, name')
      .eq('id', projectId)
      .maybeSingle();
    projectModel = projectRow?.contract_model;
    projectName = projectRow?.name;
  }

  const contractModel = resolveSaleContractModelFromContext({
    saleModel: saleBefore.contract_model,
    projectModel,
    projectName,
    companyModel: companyRow?.contract_model,
  }).model;
  const financeOptions = {
    contractModel,
    grossDownPayment: parseCurrencyBRLNumber(data.down_payment),
    paymentType: data.payment_type,
  };

  const customerPatch = mergeCustomerPatchFromForm(customerBefore, data);
  // Gravado só depois do financeiro: recusa não deixa cliente alterado pela metade.
  const persistCustomerPatch = async () => {
    await logCustomerAudit(supabase, {
      customerId,
      oldData: customerBefore,
      newData: { ...customerBefore, ...customerPatch },
      changedBy: userId,
      source: 'sale_edit',
    });
    const { error: custUpdErr } = await supabase
      .from('customers')
      .update(customerPatch)
      .eq('id', customerId);
    if (custUpdErr) {
      throw new Error(`Erro ao atualizar cliente: ${custUpdErr.message}`);
    }
  };

  const isRecanto = usesSplitDownPaymentFinance(contractModel);
  const signalContractValue = isRecanto
    ? parseCurrencyBRLNumber(
        data.signal_contract_value || data.down_payment || '',
      )
    : null;
  const signalPaidAtSale =
    isRecanto &&
    data.signal_paid_at_sale != null &&
    String(data.signal_paid_at_sale).trim() !== ''
      ? parseCurrencyBRLNumber(String(data.signal_paid_at_sale))
      : null;
  const paymentMode = resolveSalePaymentMode({
    payment_type: data.payment_type,
    installments_count: data.installments_count,
    down_payment: data.down_payment,
  });
  const installmentsCount = paymentMode.isInstallment
    ? Number(data.installments_count) || 1
    : 1;
  const splitPersist = buildSplitDownPaymentPersistFields({
    enabled: isRecanto,
    contractValue: signalContractValue,
    paidAtSale: signalPaidAtSale,
    paymentMode: data.signal_remaining_payment_mode || '',
    remainingInstallments: Number(data.signal_remaining_installments) || null,
    installmentsCount,
  });
  const signalRemainingValue = splitPersist.signalRemainingValue;
  let signalRemainingMode = splitPersist.signalRemainingPaymentMode;
  let signalRemainingInstallments = splitPersist.signalRemainingInstallments;
  let signalRemainingInstallmentValue =
    splitPersist.signalRemainingInstallmentValue;
  if (data.persist_separate_signal_schedule === true) {
    signalRemainingMode = null;
    signalRemainingInstallments = null;
    signalRemainingInstallmentValue = null;
  }

  const financialAccountId =
    String(data.financial_account_id || saleBefore.financial_account_id || '').trim() || null;

  const balloonPlan = resolveSaleBalloonPlan({
    useBalloon: Boolean(data.use_balloon_installments),
    installmentsCount,
    contractValue: data.final_value,
    config: (data.balloon_config as SaleBalloonFormConfig | null | undefined) ?? null,
  });
  const balloonLocked = await saleHasGeneratedCharges(supabase, saleId);
  const previousUseBalloon = Boolean(saleBefore.use_balloon_installments);
  const balloonChanged =
    previousUseBalloon !== balloonPlan.enabled ||
    JSON.stringify(saleBefore.balloon_config ?? null) !==
      JSON.stringify(balloonPlan.config ?? null) ||
    JSON.stringify(saleBefore.balloon_mode ?? null) !==
      JSON.stringify(balloonPlan.enabled ? balloonPlan.mode : null);

  if (balloonPlan.enabled) {
    const schemaOk = await probeBalloonSchemaAvailable(supabase);
    if (!schemaOk) {
      throw new Error(BALLOON_MIGRATION_REQUIRED_MESSAGE);
    }
    const entryAmount = parseCurrencyBRLNumber(data.down_payment);
    const principal = resolveInstallmentPrincipal({
      totalValue: data.final_value,
      downPayment: isRecanto ? signalContractValue ?? entryAmount : entryAmount,
      contractModel,
    });
    const balloonValidation = validateSaleBalloonConfiguration({
      plan: balloonPlan,
      paymentType: data.payment_type || 'Parcelado',
      installmentsCount,
      principal,
      finalValue: data.final_value,
      entryAmount:
        isRecanto || !downPaymentReducesInstallmentBase(contractModel)
          ? 0
          : parseCurrencyBRLNumber(data.down_payment),
      firstInstallmentDueDate: data.first_installment_due_date,
      entryReducesPrincipal:
        !isRecanto && downPaymentReducesInstallmentBase(contractModel),
    });
    if (!balloonValidation.valid) {
      throw new Error(balloonValidation.message);
    }
  }

  const previousBalloonRows = await loadSaleBalloonRows(supabase, saleId);
  const balloonSalesFields = balloonSalesPatchFromPlan(balloonPlan);

  const recantoInstallmentSnapshot = buildRecantoInstallmentSalesSnapshot({
    contractModel,
    mode: data.installment_definition_mode,
    lotValue: resolveInstallmentPrincipal({
      totalValue: data.final_value,
      downPayment: isRecanto
        ? signalContractValue ?? parseCurrencyBRLNumber(data.down_payment)
        : parseCurrencyBRLNumber(data.down_payment),
      contractModel,
    }),
    regularCount: installmentsCount,
    regularAmount: parseCurrencyBRLNumber(
      String(data.regular_installment_amount || ''),
    ),
    generateResidual: data.generate_residual_installment !== false,
    useBalloon: balloonPlan.enabled,
  });
  if (recantoInstallmentSnapshot.error) {
    throw new Error(recantoInstallmentSnapshot.error);
  }

  const previousInstallmentMode = normalizeRecantoInstallmentDefinitionMode(
    saleBefore.installment_definition_mode as string | null | undefined,
  );
  const nextInstallmentMode =
    recantoInstallmentSnapshot.installment_definition_mode || 'BY_COUNT';

  const financePlanChanged =
    String(saleBefore.payment_type || '') !== String(data.payment_type || '') ||
    Number(saleBefore.installments_count || 0) !== installmentsCount ||
    Math.abs(
      Number(saleBefore.total_value || saleBefore.agreed_price || 0) -
        Number(data.final_value || 0),
    ) > 0.009 ||
    Math.abs(
      Number(saleBefore.down_payment || 0) -
        Number(
          signalContractValue ?? parseCurrencyBRLNumber(data.down_payment),
        ),
    ) > 0.009 ||
    Math.abs(
      Number(saleBefore.discount || 0) -
        parseCurrencyBRLNumber(data.discount_value),
    ) > 0.009 ||
    previousInstallmentMode !== nextInstallmentMode ||
    Math.abs(
      Number(saleBefore.regular_installment_amount || 0) -
        Number(recantoInstallmentSnapshot.regular_installment_amount || 0),
    ) > 0.009 ||
    Boolean(saleBefore.has_residual_installment) !==
      recantoInstallmentSnapshot.has_residual_installment ||
    Math.abs(
      Number(saleBefore.residual_installment_amount || 0) -
        Number(recantoInstallmentSnapshot.residual_installment_amount || 0),
    ) > 0.009;

  if (balloonLocked && balloonChanged) {
    throw new Error(BALLOON_EDIT_LOCKED_MESSAGE);
  }

  if ((financePlanChanged || balloonChanged) && await saleHasSignedContract(supabase, saleId)) {
    throw new Error(SALE_EDIT_SIGNED_FINANCE_LOCKED_MESSAGE);
  }

  const { data: existingReceipts, error: existingReceiptsErr } = await supabase
    .from('finance_receipts')
    .select('id, status, paid_at, installment_number, amount, due_date')
    .eq('sale_id', saleId);

  if (existingReceiptsErr) {
    throw new Error(`Erro ao carregar parcelas: ${existingReceiptsErr.message}`);
  }

  const receiptRows = (existingReceipts || []) as Array<{
    id: string;
    status?: string | null;
    paid_at?: string | null;
    installment_number: number | string;
    amount?: number | string | null;
    due_date?: string | null;
    schedule_group?: string | null;
  }>;

  const groupedRows = await receiptRowsWithScheduleGroup(supabase, saleId, receiptRows);

  const cadastralForm = data as unknown as SaleCadastralFormLike;
  if (customerChangeLooksLikeTitleTransfer(customerBefore, cadastralForm)) {
    throw new Error(SALE_CADASTRAL_EDIT_TITLE_TRANSFER_MESSAGE);
  }
  if (customerDocumentDigitsChanged(customerBefore, cadastralForm)) {
    const linked = groupedRows.some((row) => isPaidReceipt(row))
      || (await protectedFinanceReceiptIds(supabase, saleId, groupedRows.map((row) => row.id))).size > 0;
    if (linked) throw new Error(SALE_CADASTRAL_EDIT_CPF_LOCKED_MESSAGE);
  }

  const proposedSignalCents = (value: unknown) => {
    const amount = Number(value);
    return Number.isFinite(amount) ? Math.round(amount * 100) : null;
  };
  const persistSeparateSignal = data.persist_separate_signal_schedule === true;
  if (!persistSeparateSignal && legacySignalPlanConflicts(groupedRows, {
    signalContractCents: proposedSignalCents(signalContractValue ?? data.down_payment),
    paidAtSaleCents: signalPaidAtSale == null ? null : proposedSignalCents(signalPaidAtSale),
  })) {
    throw new Error(LEGACY_SIGNAL_EDIT_BLOCKED_MESSAGE);
  }
  const rewriteReceipts = persistSeparateSignal || saleEditShouldRewriteReceipts({
    financePlanChanged,
    previousFirstDue: saleBefore.first_installment_due_date as string | null,
    nextFirstDue: data.first_installment_due_date,
    previousEntryDue: saleBefore.down_payment_due_date as string | null,
    nextEntryDue: data.down_payment_due_date,
  });
  if (
    String(saleBefore.signal_schedule_mode || '').trim().toUpperCase() === 'SEPARATE'
    && rewriteReceipts
  ) {
    throw new Error(SEPARATE_SIGNAL_RECALC_BLOCKED_MESSAGE);
  }
  // Identificação SIGNAL/LOT só no modelo de sinal dividido; os demais editam no lugar.
  if (rewriteReceipts && isRecanto) {
    const classification = classifyLegacySchedule({
      totalCents: Math.round(Number(saleBefore.total_value ?? saleBefore.agreed_price ?? 0) * 100),
      downPaymentCents: Math.round(Number(saleBefore.down_payment ?? 0) * 100),
      signalPaidAtSaleCents: saleBefore.signal_paid_at_sale == null || String(saleBefore.signal_paid_at_sale).trim() === ''
        ? null
        : Math.round(Number(saleBefore.signal_paid_at_sale) * 100),
      signalContractCents: saleBefore.signal_contract_value == null || String(saleBefore.signal_contract_value).trim() === ''
        ? null
        : Math.round(Number(saleBefore.signal_contract_value) * 100),
      receipts: groupedRows.map((row) => ({
        id: row.id,
        installmentNumber: Number(row.installment_number),
        amountCents: Math.round(Number(row.amount ?? 0) * 100),
        scheduleGroup: row.schedule_group ?? null,
        status: row.status ?? null,
      })),
    });
    if (classification.status === 'blocked') {
      throw new Error(classification.message);
    }
    if (classification.status === 'ready') {
      if (data.confirm_legacy_schedule_classification !== true) {
        throw new LegacySchedulePreviewError(
          legacyClassificationPreviewMessage(classification),
          classification.assignments,
        );
      }
      const atomic = await supabase.rpc('apply_sale_edit_finance', {
        p_sale_id: saleId,
        p_sale_patch: {},
        p_updates: classification.assignments.map((row) => ({
          id: row.id,
          schedule_group: row.group,
        })),
        p_delete_ids: [],
        p_inserts: [],
      });
      const payload = (atomic.data || {}) as { ok?: boolean; message?: string };
      const rawError = String(atomic.error?.message || '');
      const errorCode = String((atomic.error as { code?: string } | null)?.code || '');
      const missing = errorCode === 'PGRST202' || /schema cache|could not find the function/i.test(rawError);
      if (atomic.error || payload.ok !== true) {
        throw new Error(
          missing
            ? 'A gravação segura da edição ainda não está visível para o aplicativo. Nenhuma parcela foi alterada.'
            : String(payload.message || rawError || 'A identificação das parcelas não foi concluída. Nenhuma parcela foi alterada.'),
        );
      }
      return {
        contractId: lot.contractId || null,
        financeChanged: false,
        legacyClassificationApplied: true,
        contractMarkedForRegen: false,
        preserveSignedDocument: false,
        message: LEGACY_CLASSIFICATION_SAVED_MESSAGE,
      };
    }
  }
  let separatedPlan: ReturnType<typeof planSeparatedSignalScheduleEdit> | null = null;
  let preparedPayloads: ReturnType<typeof buildSaleEditFinancePayloads> | null = null;
  if (persistSeparateSignal && rewriteReceipts) {
    const paidAtAct = signalPaidAtSale ?? 0;
    const contracted = signalContractValue ?? parseCurrencyBRLNumber(data.down_payment);
    const remainingCents = Math.round((contracted - paidAtAct) * 100);
    const balanceCount = Number(data.signal_installment_count) || 0;
    const firstDue = String(data.signal_first_due_date || '').slice(0, 10);
    if (remainingCents > 0 && (balanceCount < 1 || !firstDue)) {
      throw new Error('Informe a quantidade e o primeiro vencimento das parcelas do sinal.');
    }
    const balance = remainingCents > 0
      ? splitCents(remainingCents, balanceCount).map((cents, index) => ({
          amount: cents / 100,
          dueDate: addMonthsKeepingEndOfMonth(firstDue, index),
        }))
      : [];
    preparedPayloads = buildSaleEditFinancePayloads(
      tenantId,
      saleId,
      customerId,
      brokerId,
      lot,
      data,
      { contractModel, financialAccountId: data.financial_account_id || null },
    );
    const lotPayloads = lotPayloadsWithoutEmbeddedSignal(preparedPayloads);
    const signalTemplate = lotPayloads[0] || preparedPayloads[0] || {
      tenant_id: tenantId,
      company_id: tenantId,
      sale_id: saleId,
      customer_id: customerId,
      broker_id: brokerId,
      project_id: lot.project_id || null,
      block_id: lot.id,
      installment_number: 0,
      amount: paidAtAct,
      due_date: String(data.down_payment_due_date || firstDue || '').slice(0, 10),
      status: 'pendente',
    };
    separatedPlan = planExplicitSeparateSignalEdit({
      receipts: groupedRows,
      protectedIds: await protectedFinanceReceiptIds(supabase, saleId, groupedRows.map((row) => row.id)),
      lotPayloads,
      signalTemplate,
      paidAtAct,
      actDueDate: String(data.down_payment_due_date || '').slice(0, 10),
      balance,
    });
    if (separatedPlan.blocked) throw new Error(separatedPlan.blocked);
  } else if (!isRecanto && rewriteReceipts) {
    preparedPayloads = buildSaleEditFinancePayloads(
      tenantId,
      saleId,
      customerId,
      brokerId,
      lot,
      data,
      { contractModel, financialAccountId: data.financial_account_id || null },
    );
    if (groupedRows.some((row) => isPaidReceipt(row))) {
      const partial = planPartialFinanceRecalc(groupedRows, preparedPayloads, data.final_value, financeOptions);
      if (
        partial.needsConfirm
        && !(typeof window !== 'undefined' && window.confirm(
          'Existem parcelas já pagas. As parcelas em aberto serão recalculadas. Deseja continuar?',
        ))
      ) {
        throw new Error('Alteração financeira cancelada pelo usuário.');
      }
    }
    separatedPlan = planInPlaceScheduleEdit({
      receipts: groupedRows,
      protectedIds: await protectedFinanceReceiptIds(supabase, saleId, groupedRows.map((row) => row.id)),
      payloads: preparedPayloads,
    });
    if (separatedPlan.blocked) throw new Error(separatedPlan.blocked);
  } else if (groupedRows.some((row) => isSignalScheduleReceipt(row)) && rewriteReceipts) {
    preparedPayloads = buildSaleEditFinancePayloads(
      tenantId,
      saleId,
      customerId,
      brokerId,
      lot,
      data,
      { contractModel, financialAccountId: data.financial_account_id || null },
    );
    separatedPlan = planSeparatedSignalScheduleEdit({
      receipts: groupedRows,
      protectedIds: await protectedFinanceReceiptIds(supabase, saleId, groupedRows.map((row) => row.id)),
      lotPayloads: lotPayloadsWithoutEmbeddedSignal(preparedPayloads),
      signalDueDates: data.legacy_signal_due_dates || null,
    });
    if (separatedPlan.blocked) throw new Error(separatedPlan.blocked);
  }

  const scheduleLock = resolveFinanceScheduleEditLock({
    financePlanChanged,
    hasAsaasCharges: balloonLocked,
    receipts: groupedRows,
  });
  if (scheduleLock.blocked && !separatedPlan) {
    throw new Error(scheduleLock.message || BALLOON_EDIT_LOCKED_MESSAGE);
  }

  const installmentCorrectionType = resolvePersistInstallmentCorrectionType({
    contractModel,
    selected: data.installment_correction_type,
  });
  assertLfEstrelaCorrectionCoherentWithHardcodedLegal(
    contractModel,
    installmentCorrectionType,
  );

  const salePatch = buildOfficialSalesUpdatePatch({
    customerId,
    agreedPrice: data.final_value,
    lotPrice: finalPrice,
    discount: parseCurrencyBRLNumber(data.discount_value),
    totalValue: data.final_value,
    paymentType: data.payment_type,
    downPayment: signalContractValue ?? parseCurrencyBRLNumber(data.down_payment),
    installmentsCount,
    installmentCorrectionType,
    brokerId,
    financialAccountId,
    signalContractValue,
    signalPaidAtSale,
    signalRemainingValue,
    signalRemainingPaymentMode: signalRemainingMode,
    signalRemainingInstallments,
    signalRemainingInstallmentValue,
    useBalloonInstallments: balloonSalesFields.use_balloon_installments,
    balloonMode: balloonSalesFields.balloon_mode,
    balloonConfig: balloonSalesFields.balloon_config as Record<string, unknown> | null,
    installmentDefinitionMode:
      recantoInstallmentSnapshot.installment_definition_mode,
    regularInstallmentAmount:
      recantoInstallmentSnapshot.regular_installment_amount,
    hasResidualInstallment:
      recantoInstallmentSnapshot.has_residual_installment,
    residualInstallmentAmount:
      recantoInstallmentSnapshot.residual_installment_amount,
    spouse: {
      has_spouse: data.has_spouse,
      sale_spouse_name: data.sale_spouse_name,
      sale_spouse_nationality: data.sale_spouse_nationality,
      sale_spouse_marital_status: data.sale_spouse_marital_status,
      sale_spouse_profession: data.sale_spouse_profession,
      sale_spouse_rg: data.sale_spouse_rg,
      sale_spouse_rg_issuer: data.sale_spouse_rg_issuer,
      sale_spouse_cpf: data.sale_spouse_cpf,
      sale_spouse_phone: data.sale_spouse_phone,
      sale_spouse_email: data.sale_spouse_email,
      sale_spouse_address: data.sale_spouse_address,
    },
  });
  if (isBuyerLegalEntity({ cpf_cnpj: data.cpf_cnpj, person_type: data.person_type })) {
    Object.assign(salePatch, {
      has_spouse: false,
      sale_spouse_name: null,
      sale_spouse_nationality: null,
      sale_spouse_marital_status: null,
      sale_spouse_profession: null,
      sale_spouse_rg: null,
      sale_spouse_rg_issuer: null,
      sale_spouse_cpf: null,
      sale_spouse_phone: null,
      sale_spouse_email: null,
      sale_spouse_address: null,
    });
  }
  // notes permanece apenas no formulário; coluna ausente em produção (20260608120000 não aplicada).

  let atomicFinanceApplied = false;
  if (separatedPlan) {
    const atomic = await supabase.rpc('apply_sale_edit_finance', {
      p_sale_id: saleId,
      p_sale_patch: salePatch,
      p_updates: separatedPlan.updates,
      p_delete_ids: separatedPlan.deleteIds,
      p_inserts: separatedPlan.inserts,
    });
    const payload = (atomic.data || {}) as { ok?: boolean; message?: string };
    const rawError = String(atomic.error?.message || '');
    const errorCode = String((atomic.error as { code?: string } | null)?.code || '');
    const missing = errorCode === 'PGRST202' || /schema cache|could not find the function/i.test(rawError);
    if (atomic.error || payload.ok !== true) {
      throw new Error(
        missing
          ? 'A gravação segura da edição ainda não está visível para o aplicativo. Nenhuma parcela foi alterada.'
          : String(payload.message || rawError || 'A edição financeira não foi concluída. Nenhuma parcela foi alterada.'),
      );
    }
    atomicFinanceApplied = true;
  }

  if (!atomicFinanceApplied) {
    let patchToApply: Record<string, unknown> = { ...salePatch };
    let saleUpdErr: { message?: string } | null = null;
    for (let attempt = 0; attempt < 8; attempt++) {
      const { error } = await supabase
        .from('sales')
        .update(patchToApply)
        .eq('id', saleId);
      if (!error) {
        saleUpdErr = null;
        break;
      }
      saleUpdErr = error;
      const missing = String(error.message || '').match(
        /Could not find the '(\w+)' column/i,
      )?.[1];
      if (
        missing &&
        (missing === 'use_balloon_installments' ||
          missing === 'balloon_mode' ||
          missing === 'balloon_config') &&
        balloonPlan.enabled
      ) {
        throw new Error(BALLOON_MIGRATION_REQUIRED_MESSAGE);
      }
      if (
        missing &&
        (missing === 'use_balloon_installments' ||
          missing === 'balloon_mode' ||
          missing === 'balloon_config' ||
          missing === 'financial_account_id' ||
          missing === 'installment_definition_mode' ||
          missing === 'regular_installment_amount' ||
          missing === 'has_residual_installment' ||
          missing === 'residual_installment_amount') &&
        missing in patchToApply
      ) {
        const { [missing]: _drop, ...rest } = patchToApply;
        patchToApply = rest;
        continue;
      }
      break;
    }
    if (saleUpdErr) {
      throw new Error(`Erro ao atualizar venda: ${saleUpdErr.message}`);
    }
  }

  {
    const buyerIsPj = isBuyerLegalEntity({
      cpf_cnpj: data.cpf_cnpj,
      person_type: data.person_type,
    });
    let snapshot: Record<string, unknown> = buyerSnapshotFromForm(data);
    if (buyerIsPj) {
      snapshot = {
        ...snapshot,
        has_spouse: false,
      };
    }
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const { error } = await supabase.from('sales').update(snapshot).eq('id', saleId);
      if (!error) break;
      const missing = String(error.message || '').match(
        /Could not find the '(\w+)' column/i,
      )?.[1];
      if (!missing || !(missing in snapshot)) break;
      const next = { ...snapshot };
      delete next[missing];
      snapshot = next;
    }
  }

  if (salePatch.financial_account_id && !atomicFinanceApplied) {
    const pendingIds = groupedRows
      .filter((row) => !isSignalScheduleReceipt(row) && isPendingFinanceReceipt(row))
      .map((row) => row.id);
    const protectedIds = await protectedFinanceReceiptIds(supabase, saleId, pendingIds);
    const accountIds = pendingIds.filter((id) => !protectedIds.has(id));
    if (accountIds.length > 0) {
      await supabase
        .from('finance_receipts')
        .update({ financial_account_id: salePatch.financial_account_id })
        .in('id', accountIds);
    }
  }

  const newPayloads = preparedPayloads ?? buildSaleEditFinancePayloads(
    tenantId,
    saleId,
    customerId,
    brokerId,
    lot,
    data,
    {
      contractModel,
      financialAccountId: salePatch.financial_account_id as string,
    },
  );

  let financeChanged = atomicFinanceApplied;

  const paid = groupedRows.filter(isPaidReceipt);

  if (!rewriteReceipts) {
    console.log('EDIT_SALE_FINANCE_PRESERVED', { saleId, receipts: groupedRows.length });
  } else if (separatedPlan) {
    if (!atomicFinanceApplied) {
      throw new Error('A edição financeira precisa da função transacional. Nenhuma parcela foi alterada.');
    }
  } else if (paid.length > 0) {
    const plan = planPartialFinanceRecalc(
      groupedRows,
      newPayloads,
      data.final_value,
      financeOptions,
    );

    if (plan.needsConfirm) {
      const ok =
        typeof window !== 'undefined' &&
        window.confirm(
          'Existem parcelas já pagas. As parcelas em aberto serão recalculadas. Deseja continuar?',
        );
      if (!ok) {
        throw new Error('Alteração financeira cancelada pelo usuário.');
      }
    }

    if (
      (paymentMode.isImmediateCash || paymentMode.isSingleFuture) &&
      plan.paid.length === 1 &&
      plan.pending.length === 0
    ) {
      const paidRec = plan.paid[0];
      const { error: updErr } = await supabase
        .from('finance_receipts')
        .update({
          amount: data.final_value,
          due_date: data.down_payment_due_date || paidRec.due_date,
        })
        .eq('id', paidRec.id);
      if (updErr) {
        throw new Error(`Erro ao atualizar parcela paga: ${updErr.message}`);
      }
      financeChanged = true;
    } else {
      if (plan.toDeleteIds.length > 0) {
        const { error: delErr } = await supabase
          .from('finance_receipts')
          .delete()
          .in('id', plan.toDeleteIds);
        if (delErr) {
          throw new Error(`Erro ao remover parcelas pendentes: ${delErr.message}`);
        }
        financeChanged = true;
      }
      if (plan.toInsert.length > 0) {
        const { error: finErr } = await supabase
          .from('finance_receipts')
          .insert(plan.toInsert);
        if (finErr) {
          throw new Error(`Erro ao recriar parcelas: ${finErr.message}`);
        }
        financeChanged = true;
      }
    }
    console.log('EDIT_SALE_FINANCE_PARTIAL_RECALC', {
      saleId,
      paidKept: plan.paid.length,
      deleted: plan.toDeleteIds.length,
      inserted: plan.toInsert.length,
    });
  } else {
    const hasPreservedSignal = groupedRows.some((row) => isSignalScheduleReceipt(row));
    const fullPlan = planFullFinanceRecalc(
      hasPreservedSignal
        ? newPayloads.filter((payload) => Number(payload.installment_number) > 0)
        : newPayloads,
    );
    const removableIds = groupedRows
      .filter((row) => !isSignalScheduleReceipt(row))
      .map((row) => row.id);
    const { error: delErr } = removableIds.length === 0
      ? { error: null }
      : await supabase.from('finance_receipts').delete().in('id', removableIds);
    if (delErr) {
      throw new Error(`Erro ao limpar parcelas antigas: ${delErr.message}`);
    }
    if (fullPlan.toInsert.length > 0) {
      const { error: finErr } = await supabase
        .from('finance_receipts')
        .insert(fullPlan.toInsert);
      if (finErr) {
        throw new Error(`Erro ao atualizar financeiro: ${finErr.message}`);
      }
    }
    financeChanged = true;
    console.log('EDIT_SALE_FINANCE_FULL_RECALC', {
      saleId,
      inserted: fullPlan.toInsert.length,
    });
  }

  await persistCustomerPatch();

async function protectedFinanceReceiptIds(
  supabase: SupabaseClient,
  saleId: string,
  receiptIds: string[],
): Promise<Set<string>> {
  const protectedIds = new Set<string>();
  const open = (status: unknown) => {
    const value = String(status || '').trim().toUpperCase();
    return value !== 'CANCELLED' && value !== 'CANCELED' && value !== 'CANCELADO';
  };
  if (receiptIds.length > 0) {
    const bank = await supabase
      .from('bank_charges')
      .select('finance_receipt_id, status')
      .in('finance_receipt_id', receiptIds);
    if (!bank.error) {
      for (const row of bank.data || []) {
        if (open(row.status) && row.finance_receipt_id) protectedIds.add(String(row.finance_receipt_id));
      }
    }
  }
  const asaas = await supabase
    .from('company_asaas_charges')
    .select('installment_id, status')
    .eq('sale_id', saleId);
  if (!asaas.error) {
    for (const row of asaas.data || []) {
      if (!open(row.status)) continue;
      if (!row.installment_id) throw new Error(LEGACY_SIGNAL_SEPARATED_SAVE_MESSAGE);
      protectedIds.add(String(row.installment_id));
    }
  }
  return protectedIds;
}

  if (!balloonLocked) {
    try {
      await replaceSaleBalloonInstallments(supabase, saleId, balloonPlan);
    } catch (balloonErr) {
      // Compensação: tenta restaurar balões anteriores se a gravação falhar após o financeiro.
      if (previousBalloonRows.length > 0) {
        try {
          await supabase.from('sale_balloon_installments').delete().eq('sale_id', saleId);
          await supabase.from('sale_balloon_installments').insert(
            previousBalloonRows.map((r) => ({
              sale_id: saleId,
              installment_number: r.installment_number,
              additional_amount: r.additional_amount,
              due_date: r.due_date || null,
            })),
          );
        } catch (restoreErr) {
          console.warn('[EDIT_SALE] balloon restore failed', restoreErr);
        }
      }
      throw balloonErr instanceof Error
        ? balloonErr
        : new Error('Falha ao gravar parcelas balão.');
    }
  }

  let currentContract: {
    id: string;
    status?: string | null;
    signature_status?: string | null;
    pdf_signed_url?: string | null;
    needs_regenerar?: boolean | null;
  } | null = null;
  {
    const current = await supabase
      .from('contracts')
      .select('id, status, signature_status, pdf_signed_url, needs_regenerar')
      .eq('sale_id', saleId)
      .eq('is_current', true)
      .maybeSingle();
    if (!current.error && current.data) {
      currentContract = current.data;
    } else {
      const fallback = await supabase
        .from('contracts')
        .select('id, status, signature_status, pdf_signed_url, needs_regenerar')
        .eq('sale_id', saleId)
        .in('status', ['ativo', 'active', 'assinado', 'signed'])
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      currentContract = fallback.data || null;
    }
  }

  const financialAccountOnly = saleEditIsFinancialAccountOnlyChange({
    saleBefore: saleBefore as Record<string, unknown>,
    form: data as unknown as Record<string, unknown>,
  });
  const markNeedsRegenerar = shouldMarkContractNeedsRegenerateAfterSaleEdit({
    contract: currentContract,
    saleBefore: saleBefore as Record<string, unknown>,
    form: data as unknown as Record<string, unknown>,
  });

  if (markNeedsRegenerar && currentContract?.id) {
    await supabase
      .from('contracts')
      .update({ needs_regenerar: true })
      .eq('id', currentContract.id)
      .eq('sale_id', saleId)
      .in('status', ['ativo', 'active']);
  }

  const { error: blockErr } = await supabase
    .from('blocks')
    .update({
      customer_id: customerId,
      price: finalPrice,
      status: 'Vendido',
      broker_id: brokerId,
    })
    .eq('id', lot.id);

  if (blockErr) {
    console.warn('[EDIT_SALE] block update', blockErr.message);
  }

  const saleAfter = { ...saleBefore, ...salePatch, id: saleId };
  const customerAfter = { ...customerBefore, ...customerPatch, id: customerId };

  try {
    await supabase.from('audit_logs').insert([
      {
        tenant_id: tenantId,
        company_id: tenantId,
        user_id: userId,
        action: 'sale_updated',
        module: 'SALES',
        entity_type: 'sales',
        entity_id: saleId,
        reference_id: saleId,
        description: `Venda do lote ${lot.id} atualizada`,
        old_data: { sale: saleBefore, customer: customerBefore },
        new_data: { sale: saleAfter, customer: customerAfter, financeChanged },
      },
    ]);
  } catch (auditErr) {
    console.warn('[EDIT_SALE] audit log', auditErr);
  }

  try {
    await supabase.from('logs').insert({
      tenant_id: tenantId,
      user_id: userId,
      action: 'sale_updated',
      details: {
        title: 'Venda editada pelo mapa GIS',
        sale_id: saleId,
        block_id: lot.id,
        financeChanged,
      },
    });
  } catch {
    /* optional */
  }

  console.log('EDIT_SALE_SUCCESS', {
    saleId,
    financeChanged,
    financialAccountOnly,
    markNeedsRegenerar,
  });

  const lotCtx = lotAuditContextFromBlock(
    { id: lot.id, project_id: lot.project_id },
    {
      companyId: tenantId,
      saleId,
      contractId: lot.contractId ?? null,
    },
  );

  void logLotAuditEvent(supabase, {
    ...lotCtx,
    userId,
    action: 'sale_edited',
    title: 'Venda editada',
    description: `Valor final ${formatCurrencyBRL(Number(data.final_value) || 0)}`,
    oldData: { sale: saleBefore },
    newData: { sale: saleAfter },
    source: 'sale_flow',
  });

  if (customerAuditHasChanges(customerBefore, customerAfter)) {
    void logLotAuditEvent(supabase, {
      ...lotCtx,
      userId,
      action: 'customer_changed',
      title: 'Dados do cliente alterados',
      description: 'Cadastro do comprador atualizado na edição da venda',
      oldData: { customer: customerBefore },
      newData: { customer: customerAfter },
      source: 'customer_flow',
    });
  }

  if (financeChanged) {
    void logLotAuditEvent(supabase, {
      ...lotCtx,
      userId,
      action: 'finance_created',
      title: 'Parcelas recalculadas',
      description: 'Financeiro atualizado após edição da venda',
      source: 'finance_flow',
    });
  }

  if (
    (data as { update_spouse_registry?: boolean }).update_spouse_registry === true &&
    data.has_spouse &&
    customerId
  ) {
    const { upsertCustomerSpouseFromSaleForm } = await import(
      '@/lib/customerSpousesService'
    );
    await upsertCustomerSpouseFromSaleForm(supabase, {
      companyId: tenantId,
      customerId,
      fields: data,
      saleId,
    });
  }

  return {
    contractId: lot.contractId || currentContract?.id || null,
    financeChanged,
    financialAccountOnly,
    contractMarkedForRegen: markNeedsRegenerar,
    preserveSignedDocument: Boolean(
      currentContract &&
        (String(currentContract.status || '').toLowerCase() === 'assinado' ||
          String(currentContract.signature_status || '').toUpperCase() === 'SIGNED' ||
          String(currentContract.pdf_signed_url || '').trim()),
    ),
    message: financialAccountOnly
      ? currentContract &&
        (String(currentContract.status || '').toLowerCase() === 'assinado' ||
          String(currentContract.pdf_signed_url || '').trim())
        ? SALE_EDIT_SIGNED_CONTRACT_PRESERVE_MESSAGE
        : SALE_EDIT_ACCOUNT_ONLY_NO_REGEN_MESSAGE
      : null,
  };
}

function customerAuditHasChanges(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): boolean {
  const keys = [
    'rg',
    'profession',
    'civil_state',
    'marital_status',
    'address',
    'neighborhood',
    'city',
    'state',
    'state_uf',
    'zip_code',
    'cep',
    'phone',
    'email',
  ];
  return keys.some(
    (k) => String(before[k] ?? '') !== String(after[k] ?? ''),
  );
}

export const SALE_EDIT_SIGNED_FINANCE_LOCKED_MESSAGE =
  'O contrato desta venda está assinado. Valores, quantidade de parcelas, entrada e forma de pagamento só mudam por aditivo contratual. Nenhuma alteração foi salva. Dados cadastrais, corretor e conta recebedora continuam editáveis.';

/** Mesmo critério de assinatura usado por apply_sale_edit_finance. */
async function saleHasSignedContract(supabase: SupabaseClient, saleId: string): Promise<boolean> {
  const { data, error } = await supabase
    .from('contracts')
    .select('status, signature_status, pdf_signed_url')
    .eq('sale_id', saleId);
  if (error) {
    throw new Error('Não foi possível confirmar a situação do contrato. Nenhuma alteração foi salva.');
  }
  return (data || []).some((row) => {
    const record = row as { status?: string | null; signature_status?: string | null; pdf_signed_url?: string | null };
    return ['assinado', 'signed'].includes(String(record.status || '').trim().toLowerCase())
      || String(record.signature_status || '').trim().toUpperCase() === 'SIGNED'
      || String(record.pdf_signed_url || '').trim() !== '';
  });
}

async function receiptRowsWithScheduleGroup<T extends { id: string }>(
  supabase: SupabaseClient,
  saleId: string,
  rows: T[],
): Promise<Array<T & { schedule_group: string | null }>> {
  const grouped = await supabase
    .from('finance_receipts')
    .select('id, schedule_group')
    .eq('sale_id', saleId);
  if (isMissingScheduleGroupColumn(grouped.error)) return rows.map((row) => ({ ...row, schedule_group: null }));
  if (grouped.error) throw new Error(grouped.error.message);
  return mergeScheduleGroups(
    rows,
    (grouped.data || []) as unknown as Array<{ id: string; schedule_group: string | null }>,
  );
}
