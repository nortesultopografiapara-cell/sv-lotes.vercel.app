/**
 * Edição elegível somente de vencimentos (convencional + SEPARATE).
 * Não altera valores/quantidade. Não DELETE/INSERT de recebíveis.
 * Persistência: somente via POST /api/sales/[saleId]/due-date-edit
 * + RPC apply_sale_due_date_edit (service_role). Sem escrita direta no browser.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { addMonthsKeepingEndOfMonth } from '@/lib/recantoBrokerageInstallments';
import { parseCurrencyBRLNumber } from '@/lib/currencyBrl';
import {
  classifyBulkRegenerateContract,
  EMPTY_BULK_REGENERATE_SIGNALS,
  loadBulkRegenerateSignals,
  type BulkRegenerateContractRow,
  type BulkRegenerateSignals,
} from '@/lib/bulkContractRegenerateGuard';
import {
  isLotScheduleReceipt,
  isPaidFinanceReceipt,
  isSignalScheduleReceipt,
} from '@/lib/saleEditFinanceRecalc';
import {
  formContractDownPayment,
  normalizeInstallmentDefinitionMode,
  type SaleCadastralFormLike,
} from '@/lib/saleCadastralEdit';

export const DUE_DATE_EDIT_CHARGES_BLOCKED_MESSAGE =
  'Não é possível alterar os vencimentos porque existem cobranças bancárias vinculadas a esta venda. Para realizar a alteração, será necessário solicitar autorização e confirmar o cancelamento das cobranças, desde que não existam pagamentos ou contrato assinado.';

export const DUE_DATE_EDIT_PAID_BLOCKED_MESSAGE =
  'Não é possível alterar os vencimentos: existem pagamentos totais ou parciais nesta venda. Use o fluxo de renegociação.';

export const DUE_DATE_EDIT_SIGNED_BLOCKED_MESSAGE =
  'Não é possível alterar os vencimentos: o contrato desta venda já está assinado.';

export const DUE_DATE_EDIT_PARTIALLY_SIGNED_MESSAGE =
  'Não é possível alterar os vencimentos: o contrato vigente já tem assinatura de uma das partes. Conclua as assinaturas e use a alteração formal do contrato. Nenhuma data foi alterada.';

export const DUE_DATE_EDIT_SIGNATURE_IN_PROGRESS_MESSAGE =
  'Não é possível alterar os vencimentos: há uma solicitação de assinatura em andamento para o contrato vigente. Cancele a solicitação antes de alterar as datas. Nenhuma data foi alterada.';

export type DueDateSignaturePending = 'partially_signed' | 'signature_in_progress';

export const DUE_DATE_EDIT_INCONCLUSIVE_BLOCKED_MESSAGE =
  'Não é possível alterar os vencimentos: a situação bancária ou financeira desta venda está inconclusiva. Nenhuma data foi alterada.';

export const DUE_DATE_EDIT_CROSS_SCHEDULE_CONFIRM_MESSAGE =
  'A alteração afeta os vencimentos do sinal e do lote. Confirme explicitamente para atualizar os dois cronogramas. O sinal e o lote permanecerão com os mesmos valores e UUIDs.';

export const DUE_DATE_EDIT_SUCCESS_REGENERATE_PROMPT =
  'Vencimentos atualizados com sucesso. Deseja regenerar o contrato com as novas datas?';

export const DUE_DATE_EDIT_WITH_CADASTRAL_MESSAGE =
  'Esta gravação mistura dados do cliente e vencimentos. Salve primeiro os dados do cliente e depois altere os vencimentos. Nada foi salvo.';

export const DUE_DATE_EDIT_PAID_ENTRY_MESSAGE =
  'A entrada já foi paga. O vencimento dela permanece como registrado. Nenhuma data foi alterada.';

export const DUE_DATE_EDIT_BALLOON_BLOCKED_MESSAGE =
  'Não é possível alterar o vencimento das parcelas do lote: esta venda tem parcelas balão, cujas datas não são reprogramadas por este fluxo. Nenhuma data foi alterada.';

export const DUE_DATE_EDIT_IRREGULAR_BLOCKED_MESSAGE =
  'Não é possível alterar o vencimento das parcelas do lote: o cronograma atual não é mensal e regular, e este fluxo o reescreveria como mensal. Nenhuma data foi alterada.';

/**
 * Mover a 1ª parcela do lote reescreve todas como série mensal.
 * Bloqueia quando isso perderia informação (balões ou cronograma irregular).
 */
export function lotScheduleShiftBlockReason(input: {
  receipts: DueDateReceiptRef[];
  separate: boolean;
  useBalloonInstallments: boolean;
  balloonCount: number;
}): string | null {
  if (input.useBalloonInstallments || input.balloonCount > 0) {
    return DUE_DATE_EDIT_BALLOON_BLOCKED_MESSAGE;
  }
  const lotRows = input.receipts
    .filter((row) => !/cancel/i.test(String(row.status || '')))
    .filter((row) =>
      input.separate
        ? isLotScheduleReceipt(row) && Number(row.installment_number) >= 1
        : Number(row.installment_number) >= 1,
    )
    .sort((a, b) => Number(a.installment_number) - Number(b.installment_number));
  if (lotRows.length < 2) return null;
  const first = day(lotRows[0]!.due_date);
  const base = Number(lotRows[0]!.installment_number);
  if (!first) return DUE_DATE_EDIT_INCONCLUSIVE_BLOCKED_MESSAGE;
  for (const row of lotRows) {
    const offset = Number(row.installment_number) - base;
    if (!Number.isInteger(offset) || offset < 0) return DUE_DATE_EDIT_INCONCLUSIVE_BLOCKED_MESSAGE;
    if (day(row.due_date) !== addMonthsKeepingEndOfMonth(first, offset)) {
      return DUE_DATE_EDIT_IRREGULAR_BLOCKED_MESSAGE;
    }
  }
  return null;
}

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

function moneyNumber(value: unknown): number {
  if (typeof value === 'string' && /[R$.,]/.test(value)) {
    return Number(parseCurrencyBRLNumber(value));
  }
  return Number(value);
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

/**
 * Venda antiga sem first_installment_due_date / down_payment_due_date gravados:
 * as datas vigentes estão nos recebíveis. Sem isso a alteração de vencimento
 * não é percebida pelos classificadores. Sinal separado já grava as datas.
 */
export function withEffectiveSaleDueDates<T extends Record<string, unknown>>(
  sale: T,
  receipts: DueDateReceiptRef[] | null | undefined,
): T {
  if (isSeparateSale(sale)) return sale;
  const active = (receipts || []).filter((row) => !/cancel/i.test(String(row.status || '')));
  const patch: Record<string, unknown> = {};
  if (!day(sale.first_installment_due_date)) {
    const first = active
      .filter((row) => Number(row.installment_number) >= 1 && isLotScheduleReceipt(row))
      .filter((row) => Boolean(day(row.due_date)))
      .sort((a, b) => Number(a.installment_number) - Number(b.installment_number))[0];
    if (first) patch.first_installment_due_date = day(first.due_date);
  }
  if (!day(sale.down_payment_due_date)) {
    const entries = active.filter(
      (row) => Number(row.installment_number) === 0 && Boolean(day(row.due_date)),
    );
    if (entries.length === 1) patch.down_payment_due_date = day(entries[0]!.due_date);
  }
  return Object.keys(patch).length ? { ...sale, ...patch } : sale;
}

/** Pagamento integral (não só residual/parcial). */
export function isFullyPaidFinanceReceipt(row: {
  status?: string | null;
  paid_at?: string | null;
  paid_amount?: number | string | null;
  amount?: number | string | null;
}): boolean {
  if (!isPaidFinanceReceipt(row)) return false;
  const amount = moneyNumber(row.amount);
  const paidAmount = moneyNumber(row.paid_amount);
  if (Number.isFinite(amount) && amount > 0.009) {
    if (Number.isFinite(paidAmount) && paidAmount > 0.009) {
      return paidAmount + 0.009 >= amount;
    }
    // status pago/paid_at sem paid_amount → trata o valor contratual como liquidado
    return true;
  }
  return Number.isFinite(paidAmount) && paidAmount > 0.009;
}

export type PreservedPaidInitialSignalResolution =
  | { status: 'none'; preservedIds: string[] }
  | {
      status: 'preserved';
      preservedIds: string[];
      receiptId: string;
    }
  | {
      status: 'inconclusive';
      preservedIds: string[];
      reason: string;
    };

/**
 * Identifica o recebível inicial do sinal/entrada já pago que pode ser preservado
 * em edição due-only. Não usa apenas installment_number: exige natureza financeira
 * (SIGNAL/entrada), pagamento integral e valor alinhado a signal_paid_at_sale.
 * Ambiguidade → inconclusivo (fail-closed).
 */
export function resolvePreservedPaidInitialSignal(input: {
  receipts: DueDateReceiptRef[];
  sale: Record<string, unknown> | null | undefined;
}): PreservedPaidInitialSignalResolution {
  const sale = input.sale || {};
  const separate = isSeparateSale(sale);
  // Fora do sinal separado, a entrada contratual paga é o pagamento inicial.
  const paidAtSale = moneyNumber(sale.signal_paid_at_sale);
  const expectedPaidAtSale = !separate && !(Number.isFinite(paidAtSale) && paidAtSale > 0.009)
    ? moneyNumber(sale.down_payment)
    : paidAtSale;
  if (!Number.isFinite(expectedPaidAtSale) || expectedPaidAtSale <= 0.009) {
    return { status: 'none', preservedIds: [] };
  }

  const active = (input.receipts || []).filter(
    (row) => !/cancel/i.test(String(row.status || '')),
  );

  const candidates = active.filter((row) => {
    if (!isFullyPaidFinanceReceipt(row)) return false;
    const amount = moneyNumber(row.paid_amount ?? row.amount);
    if (!sameMoney(amount, expectedPaidAtSale)) return false;
    if (separate) {
      if (!isSignalScheduleReceipt(row)) return false;
      const number = Number(row.installment_number);
      // Entrada/no ato do sinal separado: tipicamente 0; aceita <=0 se o valor bater.
      return Number.isFinite(number) && number <= 0;
    }
    const number = Number(row.installment_number);
    return Number.isFinite(number) && number <= 0;
  });

  if (candidates.length === 0) {
    return { status: 'none', preservedIds: [] };
  }

  const numberedZero = candidates.filter(
    (row) => Number(row.installment_number) === 0,
  );
  const chosen =
    numberedZero.length === 1
      ? numberedZero[0]
      : candidates.length === 1
        ? candidates[0]
        : null;

  if (!chosen) {
    return {
      status: 'inconclusive',
      preservedIds: [],
      reason:
        'Há mais de um recebível pago compatível com o pagamento inicial do sinal. A alteração de vencimentos permanece bloqueada.',
    };
  }

  // Confirmação adicional: se SEPARATE, precisa ser SIGNAL; se não, não pode ser LOT.
  if (separate && !isSignalScheduleReceipt(chosen)) {
    return {
      status: 'inconclusive',
      preservedIds: [],
      reason:
        'O pagamento inicial não pôde ser classificado de forma inequívoca como sinal separado.',
    };
  }
  // Mesmo critério da RPC: só o grupo LOT explícito descarta a entrada.
  if (!separate && String(chosen.schedule_group ?? chosen.scheduleGroup ?? '').trim().toUpperCase() === 'LOT') {
    return {
      status: 'inconclusive',
      preservedIds: [],
      reason:
        'O pagamento inicial não pôde ser classificado de forma inequívoca como entrada do sinal.',
    };
  }

  return {
    status: 'preserved',
    preservedIds: [String(chosen.id)],
    receiptId: String(chosen.id),
  };
}

/** Pagamento total ou parcial (inclui residual pago sem status 'pago'). */
export function hasBlockingPaymentOnReceipt(row: DueDateReceiptRef): boolean {
  if (/cancel/i.test(String(row.status || ''))) return false;
  if (isPaidFinanceReceipt(row)) return true;
  const paidAmount = moneyNumber(row.paid_amount);
  return Number.isFinite(paidAmount) && paidAmount > 0.009;
}

export function countBlockingPaidReceipts(
  receipts: DueDateReceiptRef[],
  preservedIds: ReadonlySet<string> | string[],
): number {
  const preserved = preservedIds instanceof Set
    ? preservedIds
    : new Set(preservedIds.map(String));
  return (receipts || []).filter((row) => {
    if (!hasBlockingPaymentOnReceipt(row)) return false;
    return !preserved.has(String(row.id));
  }).length;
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
  const formDown = formContractDownPayment(form as SaleCadastralFormLike);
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
      normalizeInstallmentDefinitionMode(sale.installment_definition_mode)
        !== normalizeInstallmentDefinitionMode(form.installment_definition_mode)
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
    | 'signature_pending'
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
  signaturePending?: DueDateSignaturePending | null;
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
  if (input.signaturePending) {
    return {
      eligible: false,
      blockedReason:
        input.signaturePending === 'partially_signed'
          ? DUE_DATE_EDIT_PARTIALLY_SIGNED_MESSAGE
          : DUE_DATE_EDIT_SIGNATURE_IN_PROGRESS_MESSAGE,
      code: 'signature_pending',
      openCharges: input.openCharges,
      cancelledCharges: input.cancelledCharges || 0,
      paidReceipts: input.paidReceipts,
      signedContract: false,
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

export type DueDateReceiptUpdate = { id: string; due_date: string };

/**
 * Planeja apenas UPDATEs de due_date. Sem delete/insert. Preserva UUIDs e valores.
 * SIGNAL/entrada inicial pago (quando inequívoco) é preservado e não entra em updates.
 */
export function planDueDateOnlyUpdates(input: {
  receipts: DueDateReceiptRef[];
  classification: DueDateOnlyClassification;
  signalFirstDueDate?: string | null;
  entryDueDate?: string | null;
  lotFirstDueDate?: string | null;
  separate: boolean;
  sale?: Record<string, unknown> | null;
}): {
  updates: DueDateReceiptUpdate[];
  salePatch: Record<string, string | null>;
  blocked: string | null;
  preservedPaidInitialIds: string[];
} {
  const updates: DueDateReceiptUpdate[] = [];
  const salePatch: Record<string, string | null> = {};
  const active = input.receipts.filter(
    (row) => !/cancel/i.test(String(row.status || '')),
  );

  const preservedResolution = resolvePreservedPaidInitialSignal({
    receipts: active,
    sale: input.sale || {
      signal_schedule_mode: input.separate ? 'SEPARATE' : null,
    },
  });
  if (preservedResolution.status === 'inconclusive') {
    return {
      updates: [],
      salePatch: {},
      blocked: DUE_DATE_EDIT_INCONCLUSIVE_BLOCKED_MESSAGE,
      preservedPaidInitialIds: [],
    };
  }
  const preservedIds = new Set(preservedResolution.preservedIds);

  if (
    !input.separate
    && input.classification.entryDueChanged
    && !input.classification.lotDueChanged
    && preservedResolution.status === 'preserved'
  ) {
    return {
      updates: [],
      salePatch: {},
      blocked: DUE_DATE_EDIT_PAID_ENTRY_MESSAGE,
      preservedPaidInitialIds: [...preservedIds],
    };
  }

  if (countBlockingPaidReceipts(active, preservedIds) > 0) {
    return {
      updates: [],
      salePatch: {},
      blocked: DUE_DATE_EDIT_PAID_BLOCKED_MESSAGE,
      preservedPaidInitialIds: [...preservedIds],
    };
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
    // Não derivar down_payment_due_date a partir do sinal futuro quando o
    // pagamento inicial preservado permanece com a data original.
    if (entryDue && input.classification.entryDueChanged) {
      salePatch.down_payment_due_date = entryDue;
    }

    for (const row of signalRows) {
      const id = String(row.id);
      if (preservedIds.has(id)) continue;
      const number = Number(row.installment_number);
      if (!Number.isFinite(number)) continue;
      let nextDue = '';
      if (number <= 0) {
        // Entrada/sinal inicial aberto: só move se entryDue mudou e não está preservado.
        if (!input.classification.entryDueChanged && input.separate) continue;
        nextDue = entryDue || signalFirst;
      } else if (signalFirst) {
        nextDue = addMonthsKeepingEndOfMonth(signalFirst, number - 1);
      }
      if (!nextDue) continue;
      if (day(row.due_date) === nextDue) continue;
      if (hasBlockingPaymentOnReceipt(row)) {
        return {
          updates: [],
          salePatch: {},
          blocked: DUE_DATE_EDIT_PAID_BLOCKED_MESSAGE,
          preservedPaidInitialIds: [...preservedIds],
        };
      }
      updates.push({ id, due_date: nextDue });
    }
  }

  if (input.classification.lotDueChanged) {
    const lotFirst = day(input.lotFirstDueDate);
    if (lotFirst) {
      salePatch.first_installment_due_date = lotFirst;
    }
    const lotRows = active.filter((row) => {
      if (preservedIds.has(String(row.id))) return false;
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
      if (hasBlockingPaymentOnReceipt(row)) {
        return {
          updates: [],
          salePatch: {},
          blocked: DUE_DATE_EDIT_PAID_BLOCKED_MESSAGE,
          preservedPaidInitialIds: [...preservedIds],
        };
      }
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
      preservedPaidInitialIds: [...preservedIds],
    };
  }

  return {
    updates,
    salePatch,
    blocked: null,
    preservedPaidInitialIds: [...preservedIds],
  };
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

/**
 * Mesma regra da regeneração de contratos. Assinatura concluída em qualquer versão leva à
 * alteração formal (nova versão); assinatura parcial ou em andamento na versão vigente bloqueia.
 * Solicitações em versões substituídas não contam: a assinatura nelas já é recusada.
 */
export function assessDueDateContractProtection(
  contracts: BulkRegenerateContractRow[],
  signals: Map<string, BulkRegenerateSignals>,
): { signedContract: boolean; signaturePending: DueDateSignaturePending | null } {
  let signedContract = false;
  let signaturePending: DueDateSignaturePending | null = null;
  for (const row of contracts) {
    const decision = classifyBulkRegenerateContract(
      row,
      signals.get(String(row.id || '')) || EMPTY_BULK_REGENERATE_SIGNALS,
    );
    if (decision.eligible) continue;
    if (decision.reason === 'signed') {
      signedContract = true;
      continue;
    }
    const status = String(row.status || '').trim().toLowerCase();
    const live =
      row.is_current !== false && !['superseded', 'cancelado', 'cancelled', 'canceled'].includes(status);
    if (!live) continue;
    if (decision.reason === 'partially_signed') signaturePending = 'partially_signed';
    else if (decision.reason === 'signature_in_progress' && !signaturePending) {
      signaturePending = 'signature_in_progress';
    }
  }
  return { signedContract, signaturePending };
}

export async function probeDueDateEditBankAndFinanceState(
  supabase: SupabaseClient,
  input: {
    saleId: string;
    companyId: string;
    sale?: Record<string, unknown> | null;
  },
): Promise<{
  openCharges: number;
  cancelledCharges: number;
  paidReceipts: number;
  preservedPaidInitialIds: string[];
  signedContract: boolean;
  signaturePending: DueDateSignaturePending | null;
  inconclusive: boolean;
  providersChecked: string[];
}> {
  const saleId = String(input.saleId || '').trim();
  const companyId = String(input.companyId || '').trim();
  const providersChecked: string[] = [];
  let openCharges = 0;
  let cancelledCharges = 0;
  let inconclusive = false;
  let preservedPaidInitialIds: string[] = [];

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
    .select('id, status, paid_at, paid_amount, amount, installment_number, schedule_group, due_date')
    .eq('sale_id', saleId);
  if (receipts.error) {
    inconclusive = true;
  }
  const receiptRows = (receipts.data || []) as DueDateReceiptRef[];
  const preserved = resolvePreservedPaidInitialSignal({
    receipts: receiptRows,
    sale: input.sale || null,
  });
  if (preserved.status === 'inconclusive') {
    inconclusive = true;
  } else {
    preservedPaidInitialIds = preserved.preservedIds;
  }
  const paidReceipts = countBlockingPaidReceipts(
    receiptRows,
    preservedPaidInitialIds,
  );

  const contracts = await supabase
    .from('contracts')
    .select('id, status, signature_status, pdf_signed_url, signed_at, is_current')
    .eq('sale_id', saleId);
  if (contracts.error) {
    inconclusive = true;
  }
  const contractRows = (contracts.data || []) as BulkRegenerateContractRow[];
  let signals = new Map<string, BulkRegenerateSignals>();
  try {
    signals = await loadBulkRegenerateSignals(
      supabase,
      contractRows.map((row) => String(row.id || '')),
    );
  } catch {
    inconclusive = true;
  }
  const contractProtection = assessDueDateContractProtection(contractRows, signals);

  return {
    openCharges,
    cancelledCharges,
    paidReceipts,
    preservedPaidInitialIds,
    signedContract: contractProtection.signedContract,
    signaturePending: contractProtection.signaturePending,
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
