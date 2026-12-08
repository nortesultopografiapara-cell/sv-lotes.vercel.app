/**
 * Edição elegível somente de vencimentos (convencional + SEPARATE).
 * Não altera valores/quantidade. Não DELETE/INSERT de recebíveis.
 * Persistência: somente via POST /api/sales/[saleId]/due-date-edit
 * + RPC apply_sale_due_date_edit (service_role). Sem escrita direta no browser.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { addMonthsKeepingEndOfMonth } from '@/lib/recantoBrokerageInstallments';
import { parseCurrencyBRLNumber } from '@/lib/currencyBrl';
import { contractReplacementBlocked } from '@/lib/contractVersionSwap';
import {
  isLotScheduleReceipt,
  isPaidFinanceReceipt,
  isSignalScheduleReceipt,
} from '@/lib/saleEditFinanceRecalc';

export const DUE_DATE_EDIT_CHARGES_BLOCKED_MESSAGE =
  'Não é possível alterar os vencimentos porque existem cobranças bancárias vinculadas a esta venda. Para realizar a alteração, será necessário solicitar autorização e confirmar o cancelamento das cobranças, desde que não existam pagamentos ou contrato assinado.';

export const DUE_DATE_EDIT_PAID_BLOCKED_MESSAGE =
  'Não é possível alterar os vencimentos: existem pagamentos totais ou parciais nesta venda. Use o fluxo de renegociação.';

export const DUE_DATE_EDIT_SIGNED_BLOCKED_MESSAGE =
  'Não é possível alterar os vencimentos: o contrato desta venda já está assinado.';

export const DUE_DATE_EDIT_INCONCLUSIVE_BLOCKED_MESSAGE =
  'Não é possível alterar os vencimentos: a situação bancária ou financeira desta venda está inconclusiva. Nenhuma data foi alterada.';

export const DUE_DATE_EDIT_CROSS_SCHEDULE_CONFIRM_MESSAGE =
  'A alteração afeta os vencimentos do sinal e do lote. Confirme explicitamente para atualizar os dois cronogramas. O sinal e o lote permanecerão com os mesmos valores e UUIDs.';

export const DUE_DATE_EDIT_SUCCESS_REGENERATE_PROMPT =
  'Vencimentos atualizados com sucesso. Deseja regenerar o contrato com as novas datas?';

export const DUE_DATE_EDIT_NOT_DUE_ONLY_MESSAGE =
  'Este caminho aceita apenas alteração de vencimentos. Valores, quantidade de parcelas e modalidade financeira permanecem bloqueados aqui.';

const OPEN_CHARGE_STATUSES = new Set([
  'PENDING',
  'ACTIVE',
  'OPEN',
  'EMITTED',
  'ISSUED',
  'PROCESSING',
  'PROCESSANDO',
  'OVERDUE',
  'RECEIVED',
  'CONFIRMED',
  'AWAITING',
  'WAITING',
  'CREATED',
  'QUEUED',
  'IN_PROGRESS',
  'EM_ANDAMENTO',
  'RESERVED',
  'UNKNOWN',
  'IN_FLIGHT',
]);

const CANCELLED_CHARGE_STATUSES = new Set([
  'CANCELLED',
  'CANCELED',
  'CANCELADO',
  'DELETED',
  'VOID',
  'ANULADO',
]);

/** Terminal de reserva/job que não deve bloquear edição de vencimentos. */
const CLOSED_NON_BLOCKING_CHARGE_STATUSES = new Set([
  'SUCCEEDED',
  'FAILED',
  'COMPLETED',
  'DONE',
  'SUCCESS',
]);

function day(value: unknown): string {
  return String(value || '').trim().slice(0, 10);
}

function sameMoney(a: unknown, b: unknown): boolean {
  const left = Number(
    typeof a === 'string' && /[R$.,]/.test(a) ? parseCurrencyBRLNumber(a) : a,
  );
  const right = Number(
    typeof b === 'string' && /[R$.,]/.test(b) ? parseCurrencyBRLNumber(b) : b,
  );
  if (!Number.isFinite(left) || !Number.isFinite(right)) {
    return String(a ?? '').trim() === String(b ?? '').trim();
  }
  return Math.abs(left - right) <= 0.009;
}

function opt(value: unknown): string {
  return String(value ?? '').trim();
}

function isSeparateSale(sale: Record<string, unknown> | null | undefined): boolean {
  return String(sale?.signal_schedule_mode || '').trim().toUpperCase() === 'SEPARATE';
}

export function isOpenBankChargeStatus(status: unknown): boolean {
  const raw = String(status || '').trim().toUpperCase();
  if (!raw) return true; // status vazio → fail-closed (trata como potencialmente aberto)
  if (CANCELLED_CHARGE_STATUSES.has(raw)) return false;
  if (CLOSED_NON_BLOCKING_CHARGE_STATUSES.has(raw)) return false;
  if (OPEN_CHARGE_STATUSES.has(raw)) return true;
  // Status desconhecido → inconclusivo / aberto
  return true;
}

export function isCancelledBankChargeStatus(status: unknown): boolean {
  return CANCELLED_CHARGE_STATUSES.has(String(status || '').trim().toUpperCase());
}

export type DueDateOnlyClassification = {
  isDueDateOnly: boolean;
  signalDueChanged: boolean;
  lotDueChanged: boolean;
  entryDueChanged: boolean;
  bothSchedulesChanged: boolean;
  reason?: string;
};

/**
 * Classifica se o formulário altera somente datas de vencimento.
 * Qualquer mudança de valor/qtd/modo/broker/conta → não é due-only.
 */
export function classifyDueDateOnlyEdit(input: {
  saleBefore: Record<string, unknown>;
  form: Record<string, unknown>;
}): DueDateOnlyClassification {
  const sale = input.saleBefore || {};
  const form = input.form || {};
  const separate = isSeparateSale(sale);

  const signalDueChanged =
    Boolean(day(sale.signal_first_due_date)) &&
    Boolean(day(form.signal_first_due_date)) &&
    day(sale.signal_first_due_date) !== day(form.signal_first_due_date);

  const lotDueChanged =
    Boolean(day(sale.first_installment_due_date)) &&
    Boolean(day(form.first_installment_due_date)) &&
    day(sale.first_installment_due_date) !== day(form.first_installment_due_date);

  const entryDueChanged =
    Boolean(day(sale.down_payment_due_date)) &&
    Boolean(day(form.down_payment_due_date)) &&
    day(sale.down_payment_due_date) !== day(form.down_payment_due_date);

  const anyDue =
    signalDueChanged || lotDueChanged || entryDueChanged;

  if (!anyDue) {
    return {
      isDueDateOnly: false,
      signalDueChanged,
      lotDueChanged,
      entryDueChanged,
      bothSchedulesChanged: false,
      reason: 'no_due_change',
    };
  }

  const formFinal = form.final_value ?? form.lot_value;
  const formDown = form.signal_contract_value ?? form.down_payment;
  const moneyOrPlanChanged =
    (opt(form.payment_type) !== '' && opt(sale.payment_type) !== opt(form.payment_type)) ||
    (
      form.installments_count != null &&
      opt(form.installments_count) !== '' &&
      Number(sale.installments_count || 0) !== Number(form.installments_count || 0)
    ) ||
    (
      formFinal != null &&
      opt(formFinal) !== '' &&
      !sameMoney(sale.total_value ?? sale.agreed_price, formFinal)
    ) ||
    (
      formDown != null &&
      opt(formDown) !== '' &&
      !sameMoney(sale.down_payment ?? sale.signal_contract_value, formDown)
    ) ||
    (
      form.discount_value != null &&
      opt(form.discount_value) !== '' &&
      !sameMoney(sale.discount, form.discount_value)
    ) ||
    (
      form.signal_contract_value != null &&
      opt(form.signal_contract_value) !== '' &&
      !sameMoney(sale.signal_contract_value, form.signal_contract_value)
    ) ||
    (
      form.signal_paid_at_sale != null &&
      opt(form.signal_paid_at_sale) !== '' &&
      !sameMoney(sale.signal_paid_at_sale, form.signal_paid_at_sale)
    ) ||
    (
      form.signal_installment_count != null &&
      opt(form.signal_installment_count) !== '' &&
      opt(sale.signal_installment_count) !== opt(form.signal_installment_count)
    ) ||
    (
      opt(form.installment_definition_mode) !== '' &&
      opt(sale.installment_definition_mode) !== opt(form.installment_definition_mode)
    ) ||
    (
      form.regular_installment_amount != null &&
      opt(form.regular_installment_amount) !== '' &&
      !sameMoney(sale.regular_installment_amount, form.regular_installment_amount)
    ) ||
    (
      typeof form.generate_residual_installment === 'boolean' &&
      Boolean(sale.has_residual_installment) !== form.generate_residual_installment
    ) ||
    (
      typeof form.use_balloon_installments === 'boolean' &&
      Boolean(sale.use_balloon_installments) !== form.use_balloon_installments
    ) ||
    (
      opt(form.lot_schedule_start_mode) !== '' &&
      opt(sale.lot_schedule_start_mode) !== opt(form.lot_schedule_start_mode)
    ) ||
    (
      typeof form.hold_lot_charges_until_signal_settled === 'boolean' &&
      Boolean(sale.hold_lot_charges_until_signal_settled) !==
        form.hold_lot_charges_until_signal_settled
    ) ||
    (
      form.broker_id != null &&
      opt(sale.broker_id) !== opt(form.broker_id)
    ) ||
    (
      opt(form.financial_account_id) !== '' &&
      opt(sale.financial_account_id) !== opt(form.financial_account_id)
    );

  if (moneyOrPlanChanged) {
    return {
      isDueDateOnly: false,
      signalDueChanged,
      lotDueChanged,
      entryDueChanged,
      bothSchedulesChanged: false,
      reason: 'non_due_fields_changed',
    };
  }

  const bothSchedulesChanged = separate
    ? (signalDueChanged || entryDueChanged) && lotDueChanged
    : entryDueChanged && lotDueChanged;

  return {
    isDueDateOnly: true,
    signalDueChanged: separate ? signalDueChanged || entryDueChanged : entryDueChanged,
    lotDueChanged,
    entryDueChanged,
    bothSchedulesChanged,
  };
}

export type DueDateEligibilitySnapshot = {
  eligible: boolean;
  blockedReason: string | null;
  code:
    | 'ok'
    | 'charges'
    | 'paid'
    | 'signed'
    | 'inconclusive'
    | 'cross_confirm'
    | 'not_due_only';
  openCharges: number;
  cancelledCharges: number;
  paidReceipts: number;
  signedContract: boolean;
  inconclusive: boolean;
};

export function assessDueDateEditEligibility(input: {
  classification: DueDateOnlyClassification;
  confirmCrossSchedule?: boolean;
  openCharges: number;
  cancelledCharges?: number;
  paidReceipts: number;
  signedContract: boolean;
  inconclusive?: boolean;
}): DueDateEligibilitySnapshot {
  if (!input.classification.isDueDateOnly) {
    return {
      eligible: false,
      blockedReason: DUE_DATE_EDIT_NOT_DUE_ONLY_MESSAGE,
      code: 'not_due_only',
      openCharges: input.openCharges,
      cancelledCharges: input.cancelledCharges || 0,
      paidReceipts: input.paidReceipts,
      signedContract: input.signedContract,
      inconclusive: Boolean(input.inconclusive),
    };
  }
  if (input.inconclusive) {
    return {
      eligible: false,
      blockedReason: DUE_DATE_EDIT_INCONCLUSIVE_BLOCKED_MESSAGE,
      code: 'inconclusive',
      openCharges: input.openCharges,
      cancelledCharges: input.cancelledCharges || 0,
      paidReceipts: input.paidReceipts,
      signedContract: input.signedContract,
      inconclusive: true,
    };
  }
  if (input.signedContract) {
    return {
      eligible: false,
      blockedReason: DUE_DATE_EDIT_SIGNED_BLOCKED_MESSAGE,
      code: 'signed',
      openCharges: input.openCharges,
      cancelledCharges: input.cancelledCharges || 0,
      paidReceipts: input.paidReceipts,
      signedContract: true,
      inconclusive: false,
    };
  }
  if (input.paidReceipts > 0) {
    return {
      eligible: false,
      blockedReason: DUE_DATE_EDIT_PAID_BLOCKED_MESSAGE,
      code: 'paid',
      openCharges: input.openCharges,
      cancelledCharges: input.cancelledCharges || 0,
      paidReceipts: input.paidReceipts,
      signedContract: false,
      inconclusive: false,
    };
  }
  if (input.openCharges > 0) {
    return {
      eligible: false,
      blockedReason: DUE_DATE_EDIT_CHARGES_BLOCKED_MESSAGE,
      code: 'charges',
      openCharges: input.openCharges,
      cancelledCharges: input.cancelledCharges || 0,
      paidReceipts: 0,
      signedContract: false,
      inconclusive: false,
    };
  }
  if (input.classification.bothSchedulesChanged && !input.confirmCrossSchedule) {
    return {
      eligible: false,
      blockedReason: DUE_DATE_EDIT_CROSS_SCHEDULE_CONFIRM_MESSAGE,
      code: 'cross_confirm',
      openCharges: 0,
      cancelledCharges: input.cancelledCharges || 0,
      paidReceipts: 0,
      signedContract: false,
      inconclusive: false,
    };
  }
  return {
    eligible: true,
    blockedReason: null,
    code: 'ok',
    openCharges: 0,
    cancelledCharges: input.cancelledCharges || 0,
    paidReceipts: 0,
    signedContract: false,
    inconclusive: false,
  };
}

export type DueDateReceiptRef = {
  id: string;
  schedule_group?: string | null;
  scheduleGroup?: string | null;
  installment_number?: number | string | null;
  amount?: number | string | null;
  paid_amount?: number | string | null;
  status?: string | null;
  paid_at?: string | null;
  due_date?: string | null;
};

export type DueDateReceiptUpdate = { id: string; due_date: string };

/**
 * Planeja apenas UPDATEs de due_date. Sem delete/insert. Preserva UUIDs e valores.
 */
export function planDueDateOnlyUpdates(input: {
  receipts: DueDateReceiptRef[];
  classification: DueDateOnlyClassification;
  signalFirstDueDate?: string | null;
  entryDueDate?: string | null;
  lotFirstDueDate?: string | null;
  separate: boolean;
}): {
  updates: DueDateReceiptUpdate[];
  salePatch: Record<string, string | null>;
  blocked: string | null;
} {
  const updates: DueDateReceiptUpdate[] = [];
  const salePatch: Record<string, string | null> = {};
  const active = input.receipts.filter(
    (row) => !/cancel/i.test(String(row.status || '')),
  );

  for (const row of active) {
    if (isPaidFinanceReceipt(row)) {
      return {
        updates: [],
        salePatch: {},
        blocked: DUE_DATE_EDIT_PAID_BLOCKED_MESSAGE,
      };
    }
  }

  if (input.classification.signalDueChanged || input.classification.entryDueChanged) {
    const signalRows = active.filter((row) =>
      input.separate
        ? isSignalScheduleReceipt(row)
        : Number(row.installment_number) <= 0,
    );
    const entryDue = day(input.entryDueDate) || day(input.signalFirstDueDate);
    const signalFirst = day(input.signalFirstDueDate) || entryDue;

    if (input.separate && signalFirst) {
      salePatch.signal_first_due_date = signalFirst;
    }
    if (entryDue) {
      salePatch.down_payment_due_date = entryDue;
    }

    for (const row of signalRows) {
      const number = Number(row.installment_number);
      if (!Number.isFinite(number)) continue;
      let nextDue = '';
      if (number <= 0) {
        nextDue = entryDue || signalFirst;
      } else if (signalFirst) {
        nextDue = addMonthsKeepingEndOfMonth(signalFirst, number - 1);
      }
      if (!nextDue) continue;
      if (day(row.due_date) === nextDue) continue;
      updates.push({ id: String(row.id), due_date: nextDue });
    }
  }

  if (input.classification.lotDueChanged) {
    const lotFirst = day(input.lotFirstDueDate);
    if (lotFirst) {
      salePatch.first_installment_due_date = lotFirst;
    }
    const lotRows = active.filter((row) => {
      if (input.separate) return isLotScheduleReceipt(row) && Number(row.installment_number) >= 1;
      return Number(row.installment_number) >= 1;
    });
    // Ordena por número para mapear índice mensal a partir do primeiro vencimento informado
    const sorted = [...lotRows].sort(
      (a, b) => Number(a.installment_number) - Number(b.installment_number),
    );
    const baseNumber = sorted.length ? Number(sorted[0]!.installment_number) : 1;
    for (const row of sorted) {
      if (!lotFirst) continue;
      const number = Number(row.installment_number);
      const offset = Math.max(0, number - baseNumber);
      const nextDue = addMonthsKeepingEndOfMonth(lotFirst, offset);
      if (day(row.due_date) === nextDue) continue;
      updates.push({ id: String(row.id), due_date: nextDue });
    }
  }

  if (updates.length === 0 && Object.keys(salePatch).length === 0) {
    return {
      updates: [],
      salePatch: {},
      blocked: 'Nenhuma data de vencimento elegível foi alterada.',
    };
  }

  return { updates, salePatch, blocked: null };
}

async function probeTableCharges(
  supabase: SupabaseClient,
  table: string,
  saleId: string,
  companyId: string,
): Promise<{ open: number; cancelled: number; inconclusive: boolean; missing: boolean }> {
  const attempts: Array<Record<string, string>> = [
    { sale_id: saleId, company_id: companyId },
    { sale_id: saleId, tenant_id: companyId },
    { sale_id: saleId },
  ];
  let lastError: string | null = null;
  for (const filters of attempts) {
    let query = supabase.from(table).select('id, status');
    for (const [key, value] of Object.entries(filters)) {
      query = query.eq(key, value);
    }
    const { data, error } = await query;
    if (error) {
      lastError = error.message || String(error);
      if (/relation|does not exist|schema cache|Could not find/i.test(lastError)) {
        return { open: 0, cancelled: 0, inconclusive: false, missing: true };
      }
      continue;
    }
    let open = 0;
    let cancelled = 0;
    for (const row of data || []) {
      if (isCancelledBankChargeStatus((row as { status?: string }).status)) cancelled += 1;
      else if (isOpenBankChargeStatus((row as { status?: string }).status)) open += 1;
    }
    return { open, cancelled, inconclusive: false, missing: false };
  }
  // Falha de leitura em tabela existente → inconclusivo
  return {
    open: 0,
    cancelled: 0,
    inconclusive: Boolean(lastError),
    missing: false,
  };
}

export async function probeDueDateEditBankAndFinanceState(
  supabase: SupabaseClient,
  input: { saleId: string; companyId: string },
): Promise<{
  openCharges: number;
  cancelledCharges: number;
  paidReceipts: number;
  signedContract: boolean;
  inconclusive: boolean;
  providersChecked: string[];
}> {
  const saleId = String(input.saleId || '').trim();
  const companyId = String(input.companyId || '').trim();
  const providersChecked: string[] = [];
  let openCharges = 0;
  let cancelledCharges = 0;
  let inconclusive = false;

  // bank_charges cobre Inter/C6/Asaas unificado quando presente
  for (const table of [
    'bank_charges',
    'company_asaas_charges',
    'asaas_charges',
    'inter_charges',
    'c6_charges',
    'c6_bolepix_charges',
  ]) {
    const result = await probeTableCharges(supabase, table, saleId, companyId);
    if (result.missing) continue;
    providersChecked.push(table);
    openCharges += result.open;
    cancelledCharges += result.cancelled;
    if (result.inconclusive) inconclusive = true;
  }

  // Filas / jobs de emissão (se existirem)
  for (const table of [
    'charge_emission_jobs',
    'bank_charge_jobs',
    'asaas_charge_jobs',
  ]) {
    const result = await probeTableCharges(supabase, table, saleId, companyId);
    if (result.missing) continue;
    providersChecked.push(table);
    openCharges += result.open;
    if (result.inconclusive || result.open > 0) {
      // job aberto ou ilegível → bloqueio
      if (result.open > 0) openCharges += result.open;
      if (result.inconclusive) inconclusive = true;
    }
  }

  // Reservas persistidas (Inter/Asaas complementar) e C6/Asaas attempts
  for (const table of [
    'sale_charge_emission_reservations',
    'c6_bolepix_reservations',
    'company_asaas_charge_attempts',
  ]) {
    const result = await probeTableCharges(supabase, table, saleId, companyId);
    if (result.missing) continue;
    providersChecked.push(table);
    openCharges += result.open;
    if (result.inconclusive) inconclusive = true;
  }

  const receipts = await supabase
    .from('finance_receipts')
    .select('id, status, paid_at, paid_amount, amount, installment_number, schedule_group')
    .eq('sale_id', saleId);
  if (receipts.error) {
    inconclusive = true;
  }
  const paidReceipts = (receipts.data || []).filter((row) => isPaidFinanceReceipt(row)).length;

  const contracts = await supabase
    .from('contracts')
    .select('id, status, signature_status, pdf_signed_url, is_current')
    .eq('sale_id', saleId);
  if (contracts.error) {
    inconclusive = true;
  }
  const signedContract = (contracts.data || []).some((row) =>
    contractReplacementBlocked(row),
  );

  return {
    openCharges,
    cancelledCharges,
    paidReceipts,
    signedContract,
    inconclusive,
    providersChecked,
  };
}

/**
 * @deprecated Persistência no browser removida (B1).
 * Use POST /api/sales/[saleId]/due-date-edit → applySaleDueDateEdit.
 */
export function applyEligibleDueDateEdit(
  _supabase: SupabaseClient,
  _input: {
    saleId: string;
    companyId: string;
    saleBefore: Record<string, unknown>;
    form: Record<string, unknown>;
    confirmCrossSchedule?: boolean;
    userId?: string | null;
  },
): never {
  throw new Error(
    'Alteração de vencimentos deve usar POST /api/sales/[saleId]/due-date-edit. Escrita direta pelo navegador foi desabilitada.',
  );
}
