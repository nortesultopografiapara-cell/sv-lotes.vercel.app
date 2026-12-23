import type { SupabaseClient } from '@supabase/supabase-js';
import { logCustomerAudit } from '@/lib/customerAudit';
import { assertSaleCustomerOwned } from '@/lib/customerIdentity';
import {
  buildCadastralCustomerPatch,
  buildCadastralSaleSpousePatch,
  classifySaleCadastralEdit,
  customerDocumentDigitsChanged,
  financePreservationEqual,
  SALE_CADASTRAL_EDIT_CPF_LOCKED_MESSAGE,
  SALE_CADASTRAL_EDIT_FINANCIAL_MESSAGE,
  shouldRequestUnsignedContractDocumentUpdate,
  type FinancePreservationFingerprint,
  type SaleCadastralFormLike,
} from '@/lib/saleCadastralEdit';
import { assessContractProtection, CONTRACT_PROTECTION_MESSAGES } from '@/lib/bulkContractRegenerateGuard';
import { isPartnerPanelAdmin } from '@/lib/partnerPanelAdmin';
import { isPaidFinanceReceipt } from '@/lib/saleEditFinanceRecalc';
import { withEffectiveSaleDueDates, type DueDateReceiptRef } from '@/lib/saleDueDateEdit';

export class SaleCadastralEditError extends Error {
  code: string;
  status: number;

  constructor(message: string, code: string, status = 400) {
    super(message);
    this.name = 'SaleCadastralEditError';
    this.code = code;
    this.status = status;
  }
}

export type SaleCadastralEditResult = {
  ok: true;
  intent: 'noop' | 'cadastral';
  customerId: string;
  saleId: string;
  documentUpdateRequested: boolean;
  documentUpdateApplied: boolean;
  /** Motivo de não marcar `needs_regenerar` (contrato em assinatura, histórico, revisão...). */
  documentUpdateBlockedMessage?: string | null;
  signedContractPreserved: boolean;
  financeBefore: FinancePreservationFingerprint;
  financeAfter: FinancePreservationFingerprint;
  financePreserved: boolean;
};


async function loadContractsSafe(admin: SupabaseClient, saleId: string) {
  const full = await admin
    .from('contracts')
    .select('id, status, signature_status, needs_regenerar, is_current, generated_html')
    .eq('sale_id', saleId);
  if (!full.error) return full.data || [];
  if (!/needs_regenerar/i.test(full.error.message || '')) {
    throw new SaleCadastralEditError(full.error.message, 'CONTRACT_LOAD_FAILED', 500);
  }
  const basic = await admin
    .from('contracts')
    .select('id, status, signature_status, is_current, generated_html')
    .eq('sale_id', saleId);
  if (basic.error) {
    throw new SaleCadastralEditError(basic.error.message, 'CONTRACT_LOAD_FAILED', 500);
  }
  return (basic.data || []).map((row) => ({ ...row, needs_regenerar: false }));
}

async function loadFinanceFingerprint(
  admin: SupabaseClient,
  saleId: string,
): Promise<FinancePreservationFingerprint> {
  const { data: receipts } = await admin
    .from('finance_receipts')
    .select('id, amount, due_date, status, schedule_group')
    .eq('sale_id', saleId)
    .order('id');
  const receiptRows = receipts || [];
  const receiptIds = receiptRows.map((row) => String(row.id));

  let chargeRows: Array<{ id: string }> = [];
  if (receiptIds.length > 0) {
    const bank = await admin
      .from('bank_charges')
      .select('id')
      .in('finance_receipt_id', receiptIds)
      .order('id');
    if (!bank.error) chargeRows = bank.data || [];
  }

  const asaas = await admin
    .from('company_asaas_charges')
    .select('id')
    .eq('sale_id', saleId)
    .order('id');
  if (!asaas.error) {
    chargeRows = [...chargeRows, ...(asaas.data || [])];
  }

  const cash = await admin
    .from('cash_movements')
    .select('id')
    .eq('sale_id', saleId)
    .order('id');
  const cashRows = cash.error ? [] : cash.data || [];

  const contractRows = await loadContractsSafe(admin, saleId);

  return {
    receiptIds,
    amounts: receiptRows.map((row) => Number(row.amount || 0)),
    dueDates: receiptRows.map((row) => String(row.due_date || '').slice(0, 10)),
    statuses: receiptRows.map((row) => String(row.status || '')),
    scheduleGroups: receiptRows.map((row) => String(row.schedule_group || '')),
    chargeIds: chargeRows.map((row) => String(row.id)),
    cashIds: cashRows.map((row) => String(row.id)),
    contractIds: contractRows.map((row) => String(row.id)),
    contractStatuses: contractRows.map((row) => String(row.status || '')),
    needsRegenerar: contractRows.map((row) => Boolean(row.needs_regenerar)),
  };
}

async function countLinkedCharges(
  admin: SupabaseClient,
  saleId: string,
  receiptIds: string[],
): Promise<{ bankChargeCount: number; asaasChargeCount: number }> {
  let bankChargeCount = 0;
  if (receiptIds.length > 0) {
    const bank = await admin
      .from('bank_charges')
      .select('id', { count: 'exact', head: true })
      .in('finance_receipt_id', receiptIds);
    if (!bank.error) bankChargeCount = Number(bank.count || 0);
  }
  const asaas = await admin
    .from('company_asaas_charges')
    .select('id', { count: 'exact', head: true })
    .eq('sale_id', saleId)
    .not('status', 'eq', 'CANCELLED');
  const asaasChargeCount = asaas.error ? 0 : Number(asaas.count || 0);
  return { bankChargeCount, asaasChargeCount };
}


async function countCustomerWideFinancialLocks(
  admin: SupabaseClient,
  input: { customerId: string; tenantId: string; currentSaleId: string },
): Promise<{ paidReceiptCount: number; bankChargeCount: number; asaasChargeCount: number }> {
  const { data: sales } = await admin
    .from('sales')
    .select('id')
    .eq('customer_id', input.customerId)
    .or(`tenant_id.eq.${input.tenantId},company_id.eq.${input.tenantId}`);
  const saleIds = (sales || []).map((row) => String(row.id)).filter(Boolean);
  if (saleIds.length === 0) {
    return { paidReceiptCount: 0, bankChargeCount: 0, asaasChargeCount: 0 };
  }

  const { data: receipts } = await admin
    .from('finance_receipts')
    .select('id, status, paid_at, sale_id')
    .in('sale_id', saleIds);
  const receiptRows = receipts || [];
  const paidReceiptCount = receiptRows.filter((row) => isPaidFinanceReceipt(row)).length;
  const receiptIds = receiptRows.map((row) => String(row.id));

  let bankChargeCount = 0;
  if (receiptIds.length > 0) {
    const bank = await admin
      .from('bank_charges')
      .select('id', { count: 'exact', head: true })
      .in('finance_receipt_id', receiptIds);
    if (!bank.error) bankChargeCount = Number(bank.count || 0);
  }

  const asaas = await admin
    .from('company_asaas_charges')
    .select('id', { count: 'exact', head: true })
    .in('sale_id', saleIds)
    .not('status', 'eq', 'CANCELLED');
  const asaasChargeCount = asaas.error ? 0 : Number(asaas.count || 0);

  return { paidReceiptCount, bankChargeCount, asaasChargeCount };
}

export async function applySaleCadastralEdit(
  admin: SupabaseClient,
  input: {
    saleId: string;
    tenantId: string;
    userId: string;
    callerRole?: string | null;
    form: SaleCadastralFormLike;
    requestDocumentUpdate?: boolean;
  },
): Promise<SaleCadastralEditResult> {
  if (!isPartnerPanelAdmin(input.callerRole)) {
    throw new SaleCadastralEditError(
      'Apenas administradores podem editar dados cadastrais da venda.',
      'CADASTRAL_EDIT_DENIED',
      403,
    );
  }

  const { data: sale, error: saleErr } = await admin
    .from('sales')
    .select('*')
    .eq('id', input.saleId)
    .maybeSingle();
  if (saleErr) {
    throw new SaleCadastralEditError(saleErr.message, 'SALE_LOAD_FAILED', 500);
  }
  if (!sale) {
    throw new SaleCadastralEditError('Venda não encontrada.', 'SALE_NOT_FOUND', 404);
  }

  const saleTenant = String(sale.tenant_id || sale.company_id || '').trim();
  if (!saleTenant || saleTenant !== String(input.tenantId).trim()) {
    throw new SaleCadastralEditError(
      'A venda não pertence a esta empresa.',
      'TENANT_MISMATCH',
      403,
    );
  }

  const customerId = String(sale.customer_id || '').trim();
  if (!customerId) {
    throw new SaleCadastralEditError(
      'Venda sem cliente vinculado.',
      'CUSTOMER_MISSING',
      400,
    );
  }

  const { data: customer, error: customerErr } = await admin
    .from('customers')
    .select('*')
    .eq('id', customerId)
    .maybeSingle();
  if (customerErr) {
    throw new SaleCadastralEditError(customerErr.message, 'CUSTOMER_LOAD_FAILED', 500);
  }
  if (!customer) {
    throw new SaleCadastralEditError('Cliente não encontrado.', 'CUSTOMER_NOT_FOUND', 404);
  }

  try {
    assertSaleCustomerOwned(customer, input.tenantId);
  } catch {
    throw new SaleCadastralEditError(
      'O cliente não pertence a esta empresa.',
      'CUSTOMER_TENANT_FORBIDDEN',
      403,
    );
  }

  const { data: receiptRows } = await admin
    .from('finance_receipts')
    .select('id, status, paid_at, installment_number, due_date, schedule_group')
    .eq('sale_id', input.saleId);
  const receiptIds = (receiptRows || []).map((row) => String(row.id));
  const saleLocks = await countLinkedCharges(admin, input.saleId, receiptIds);
  const paidOnSale = (receiptRows || []).filter((row) => isPaidFinanceReceipt(row)).length;

  const cpfChanging = customerDocumentDigitsChanged(
    customer as Record<string, unknown>,
    input.form,
  );
  const customerLocks = cpfChanging
    ? await countCustomerWideFinancialLocks(admin, {
        customerId,
        tenantId: input.tenantId,
        currentSaleId: input.saleId,
      })
    : {
        paidReceiptCount: paidOnSale,
        bankChargeCount: saleLocks.bankChargeCount,
        asaasChargeCount: saleLocks.asaasChargeCount,
      };

  const classification = classifySaleCadastralEdit({
    saleBefore: withEffectiveSaleDueDates(
      sale as Record<string, unknown>,
      (receiptRows || []) as DueDateReceiptRef[],
    ),
    customerBefore: customer as Record<string, unknown>,
    form: input.form,
    paidReceiptCount: customerLocks.paidReceiptCount,
    bankChargeCount: Number(customerLocks.bankChargeCount || 0),
    asaasChargeCount: customerLocks.asaasChargeCount,
  });

  if (classification.intent === 'title_transfer') {
    throw new SaleCadastralEditError(classification.reason, 'TITLE_TRANSFER_REQUIRED', 409);
  }
  if (classification.intent === 'cpf_forbidden') {
    throw new SaleCadastralEditError(
      SALE_CADASTRAL_EDIT_CPF_LOCKED_MESSAGE,
      'CPF_LOCKED',
      409,
    );
  }
  if (classification.intent === 'financial') {
    throw new SaleCadastralEditError(
      SALE_CADASTRAL_EDIT_FINANCIAL_MESSAGE,
      'FINANCIAL_FIELDS_PRESENT',
      409,
    );
  }

  const financeBefore = await loadFinanceFingerprint(admin, input.saleId);

  const contracts = await loadContractsSafe(admin, input.saleId);

  const currentContract =
    (contracts || []).find((row) => row.is_current === true)
    || (contracts || []).find((row) => ['ativo', 'active', 'assinado', 'signed'].includes(String(row.status || '').toLowerCase()))
    || null;

  const signedContractPreserved = Boolean(
    currentContract
    && shouldRequestUnsignedContractDocumentUpdate({
      requestDocumentUpdate: true,
      contractStatus: currentContract.status,
      signatureStatus: currentContract.signature_status,
    }) === false
    && ['assinado', 'signed'].includes(String(currentContract.status || '').toLowerCase()),
  );

  if (classification.intent === 'noop') {
    const financeAfter = await loadFinanceFingerprint(admin, input.saleId);
    return {
      ok: true,
      intent: 'noop',
      customerId,
      saleId: input.saleId,
      documentUpdateRequested: Boolean(input.requestDocumentUpdate),
      documentUpdateApplied: false,
      signedContractPreserved,
      financeBefore,
      financeAfter,
      financePreserved: financePreservationEqual(financeBefore, financeAfter),
    };
  }

  const allowCpfChange = customerDocumentDigitsChanged(
    customer as Record<string, unknown>,
    input.form,
  );
  const customerPatch = buildCadastralCustomerPatch({
    customerBefore: customer as Record<string, unknown>,
    form: input.form,
    allowCpfChange,
  });
  const salePatch = buildCadastralSaleSpousePatch(input.form);

  await logCustomerAudit(admin, {
    customerId,
    oldData: customer as Record<string, unknown>,
    newData: { ...(customer as Record<string, unknown>), ...customerPatch },
    changedBy: input.userId,
    source: 'sale_edit',
  });

  const customerRollback = {
    name: customer.name ?? null,
    phone: customer.phone ?? null,
    email: customer.email ?? null,
    rg: customer.rg ?? null,
    rg_issuer: customer.rg_issuer ?? null,
    rg_issuer_state: customer.rg_issuer_state ?? null,
    profession: customer.profession ?? null,
    nationality: customer.nationality ?? null,
    marital_status: customer.marital_status ?? null,
    civil_state: customer.civil_state ?? null,
    address: customer.address ?? null,
    ...('address_number' in customerPatch ? { address_number: customer.address_number ?? null } : {}),
    neighborhood: customer.neighborhood ?? null,
    city: customer.city ?? null,
    state: customer.state ?? null,
    state_uf: customer.state_uf ?? null,
    zip_code: customer.zip_code ?? null,
    address_complement: customer.address_complement ?? null,
    trade_name: customer.trade_name ?? null,
    cpf_cnpj: customer.cpf_cnpj ?? null,
    document: customer.document ?? null,
  };

  const { data: customerUpdated, error: customerUpdateErr } = await admin
    .from('customers')
    .update(customerPatch)
    .eq('id', customerId)
    .eq('tenant_id', input.tenantId)
    .select('id, address_number');
  if (customerUpdateErr) {
    throw new SaleCadastralEditError(
      customerUpdateErr.message,
      'CUSTOMER_UPDATE_FAILED',
      500,
    );
  }
  const persistedCustomer = (customerUpdated || [])[0] as
    | { id?: string; address_number?: string | null }
    | undefined;
  if (
    (customerUpdated || []).length !== 1
    || (
      'address_number' in customerPatch
      && (persistedCustomer?.address_number ?? null) !== customerPatch.address_number
    )
  ) {
    throw new SaleCadastralEditError(
      'Os dados cadastrais não foram gravados no cadastro do cliente. Nenhuma alteração foi confirmada.',
      'CUSTOMER_UPDATE_NOT_PERSISTED',
      500,
    );
  }

  if (Object.keys(salePatch).length > 0) {
    const { error: saleUpdateErr } = await admin
      .from('sales')
      .update(salePatch)
      .eq('id', input.saleId)
      .eq('tenant_id', input.tenantId);
    if (saleUpdateErr) {
      const { error: saleUpdateErr2 } = await admin
        .from('sales')
        .update(salePatch)
        .eq('id', input.saleId)
        .eq('company_id', input.tenantId);
      if (saleUpdateErr2) {
        await admin
          .from('customers')
          .update(customerRollback)
          .eq('id', customerId)
          .eq('tenant_id', input.tenantId);
        throw new SaleCadastralEditError(
          saleUpdateErr2.message,
          'SALE_UPDATE_FAILED',
          500,
        );
      }
    }
  }

  let documentUpdateApplied = false;
  let documentUpdateBlockedMessage: string | null = null;
  let documentUpdateAllowed = Boolean(
    currentContract
    && shouldRequestUnsignedContractDocumentUpdate({
      requestDocumentUpdate: Boolean(input.requestDocumentUpdate),
      contractStatus: currentContract.status,
      signatureStatus: currentContract.signature_status,
    }),
  );
  if (documentUpdateAllowed && currentContract) {
    // Documento enviado para assinatura fica congelado: a marca só vale para contrato regenerável.
    const protection = await assessContractProtection(admin, String(currentContract.id));
    if (!protection.eligible) {
      documentUpdateAllowed = false;
      documentUpdateBlockedMessage = CONTRACT_PROTECTION_MESSAGES[protection.reason].message;
    }
  }
  if (documentUpdateAllowed && currentContract) {
    const { error: contractErr } = await admin
      .from('contracts')
      .update({ needs_regenerar: true })
      .eq('id', currentContract.id)
      .eq('sale_id', input.saleId);
    if (contractErr) {
      // Cadastro já persistido; não desfaz customer/sale por falha só da flag documental.
      console.warn('[sale-cadastral-edit] needs_regenerar failed', contractErr.message);
    } else {
      documentUpdateApplied = true;
    }
  }

  const financeAfter = await loadFinanceFingerprint(admin, input.saleId);
  if (!financePreservationEqual(financeBefore, financeAfter)) {
    // needs_regenerar pode mudar de propósito; comparar financeiro sem esse campo
    const beforeCore = { ...financeBefore, needsRegenerar: [] as boolean[] };
    const afterCore = { ...financeAfter, needsRegenerar: [] as boolean[] };
    if (!financePreservationEqual(beforeCore, afterCore)) {
      await admin
        .from('customers')
        .update(customerRollback)
        .eq('id', customerId)
        .eq('tenant_id', input.tenantId);
      if (Object.keys(salePatch).length > 0) {
        await admin
          .from('sales')
          .update(
            Object.fromEntries(
              Object.keys(salePatch).map((key) => [key, (sale as Record<string, unknown>)[key] ?? null]),
            ),
          )
          .eq('id', input.saleId)
          .eq('tenant_id', input.tenantId);
      }
      throw new SaleCadastralEditError(
        'Abortado: a edição cadastral alterou dados financeiros ou contratuais protegidos.',
        'FINANCE_PRESERVATION_FAILED',
        500,
      );
    }
  }

  try {
    await admin.from('audit_logs').insert({
      tenant_id: input.tenantId,
      company_id: input.tenantId,
      user_id: input.userId,
      action: 'sale_cadastral_updated',
      module: 'SALES',
      entity_type: 'sales',
      entity_id: input.saleId,
      reference_id: input.saleId,
      description: 'Edição exclusivamente cadastral da venda',
      old_data: { customer, sale_spouse: salePatch },
      new_data: {
        customerPatch,
        salePatch,
        documentUpdateApplied,
      },
    });
  } catch {
    /* optional */
  }

  return {
    ok: true,
    intent: 'cadastral',
    customerId,
    saleId: input.saleId,
    documentUpdateRequested: Boolean(input.requestDocumentUpdate),
    documentUpdateApplied,
    documentUpdateBlockedMessage,
    signedContractPreserved,
    financeBefore,
    financeAfter,
    financePreserved: true,
  };
}
