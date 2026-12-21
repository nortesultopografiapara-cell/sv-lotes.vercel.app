/**
 * Regras puras do aditivo de vencimentos (sem I/O).
 * A mesma conferência é repetida no banco (`sale_due_date_amendment_plan_issue`)
 * na criação, antes de cada assinatura e na aplicação.
 */

import { parseInstallmentCorrectionType } from '@/lib/installmentCorrectionType';
import { addMonthsKeepingEndOfMonth } from '@/lib/recantoBrokerageInstallments';
import {
  isCancelledFinanceReceipt,
  isLotScheduleReceipt,
  isSignalScheduleReceipt,
} from '@/lib/saleEditFinanceRecalc';
import {
  DUE_DATE_AMENDMENT_MAX_MONTHS_AHEAD,
  DUE_DATE_AMENDMENT_MESSAGES,
  DUE_DATE_AMENDMENT_PLAN_VERSION,
  DUE_DATE_AMENDMENT_REASON_MAX,
  DUE_DATE_AMENDMENT_REASON_MIN,
  type DueDateAmendmentBlockCode,
  type DueDateAmendmentPlan,
  type DueDateAmendmentPreserved,
  type DueDateAmendmentSigner,
  type DueDateAmendmentUpdate,
} from '@/lib/saleDueDateAmendment/types';

export type AmendmentReceiptRow = {
  id: string;
  installment_number?: number | string | null;
  amount?: number | string | null;
  due_date?: string | null;
  status?: string | null;
  paid_at?: string | null;
  paid_amount?: number | string | null;
  schedule_group?: string | null;
};

export type AmendmentSaleRow = {
  id: string;
  company_id?: string | null;
  tenant_id?: string | null;
  status?: string | null;
  total_value?: number | string | null;
  agreed_price?: number | string | null;
  sale_value?: number | string | null;
  value?: number | string | null;
  use_balloon_installments?: boolean | null;
  installment_correction_type?: string | null;
};

export type AmendmentEligibilityInput = {
  sale: AmendmentSaleRow;
  companyId: string;
  contract: {
    id: string;
    number: string;
    signed: boolean;
    current: boolean;
    cancelled: boolean;
  } | null;
  receipts: AmendmentReceiptRow[];
  balloonCount: number;
  chargeBlockReason: string | null;
  inFlight: boolean;
  signers: DueDateAmendmentSigner[];
};

export type AmendmentBlock = {
  ok: false;
  code: DueDateAmendmentBlockCode;
  message: string;
  detail?: string;
};

export type AmendmentEligibility =
  | {
      ok: true;
      lot: Array<{
        id: string;
        installment_number: number;
        amount: number;
        due_date: string;
      }>;
      preserved: DueDateAmendmentPreserved[];
      oldFirstDueDate: string;
      oldLastDueDate: string;
      installmentAmount: number;
      residualLastAmount: number | null;
    }
  | AmendmentBlock;

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function block(code: DueDateAmendmentBlockCode, detail?: string): AmendmentBlock {
  return { ok: false, code, message: DUE_DATE_AMENDMENT_MESSAGES[code], detail };
}

function num(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : NaN;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

export function isoDateOnly(value: unknown): string | null {
  const raw = String(value || '').trim().slice(0, 10);
  if (!ISO_DATE.test(raw)) return null;
  const d = new Date(`${raw}T12:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== raw) return null;
  return raw;
}

export function todayIsoSaoPaulo(now = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const get = (type: string) => parts.find((p) => p.type === type)?.value || '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

/** Pagamento total ou parcial registrado (qualquer evidência). */
export function receiptHasPayment(row: AmendmentReceiptRow): boolean {
  const st = String(row.status || '').trim().toLowerCase();
  if (st === 'pago' || st === 'paid' || st === 'paga') return true;
  if (st.includes('parcial') || st.includes('partial')) return true;
  if (String(row.paid_at || '').trim()) return true;
  const paid = num(row.paid_amount);
  return Number.isFinite(paid) && paid > 0.009;
}

export function isSaleClosedStatus(status?: string | null): boolean {
  return /(cancel|distrat|desist|rescind|rescis)/i.test(String(status || ''));
}

export function isIndexedCorrection(raw: unknown): boolean {
  const parsed = parseInstallmentCorrectionType(raw);
  return parsed === 'IPCA' || parsed === 'IGPM' || parsed === 'INCC';
}

function preservedKind(row: AmendmentReceiptRow, n: number): DueDateAmendmentPreserved['kind'] {
  if (isSignalScheduleReceipt(row) && n >= 1) return 'SIGNAL';
  if (n === 0) return 'ENTRY';
  return 'OTHER';
}

/**
 * Classifica a venda para o aditivo V1.
 * Permitido: mensal regular, valor fixo (residual na última), entrada e sinal preservados.
 */
export function assessDueDateAmendmentEligibility(
  input: AmendmentEligibilityInput,
): AmendmentEligibility {
  const { sale, contract } = input;
  const saleCompany = String(sale.company_id || sale.tenant_id || '');
  if (!saleCompany || (saleCompany !== input.companyId && String(sale.tenant_id || '') !== input.companyId)) {
    return block('inconclusive', 'tenant');
  }
  if (isSaleClosedStatus(sale.status)) return block('sale_closed');
  if (!contract) return block('contract_missing');
  if (contract.cancelled || !contract.current) return block('contract_changed');
  if (!contract.signed) return block('contract_not_signed');
  if (input.inFlight) return block('in_flight');
  if (sale.use_balloon_installments === true || input.balloonCount > 0) return block('balloon');
  if (isIndexedCorrection(sale.installment_correction_type)) return block('indexed');
  if (input.chargeBlockReason) return block('charges', input.chargeBlockReason);

  const active = input.receipts.filter((r) => !isCancelledFinanceReceipt(r));
  const lot: Array<{ id: string; installment_number: number; amount: number; due_date: string; row: AmendmentReceiptRow }> = [];
  const preserved: DueDateAmendmentPreserved[] = [];

  for (const row of active) {
    const n = num(row.installment_number);
    if (!Number.isInteger(n) || n < 0) return block('inconclusive', 'installment_number');
    const amount = num(row.amount);
    if (!Number.isFinite(amount) || amount <= 0) return block('inconclusive', 'amount');
    const due = row.due_date ? isoDateOnly(row.due_date) : null;
    if (isLotScheduleReceipt(row) && n >= 1) {
      if (!due) return block('inconclusive', 'due_date');
      lot.push({ id: String(row.id), installment_number: n, amount: round2(amount), due_date: due, row });
    } else {
      preserved.push({
        id: String(row.id),
        installment_number: n,
        amount: round2(amount),
        due_date: due,
        schedule_group: row.schedule_group ? String(row.schedule_group) : null,
        status: String(row.status || ''),
        paid: receiptHasPayment(row),
        kind: preservedKind(row, n),
      });
    }
  }

  if (lot.length === 0) return block('no_installments');
  lot.sort((a, b) => a.installment_number - b.installment_number);

  const base = lot[0].installment_number;
  for (let i = 0; i < lot.length; i += 1) {
    if (lot[i].installment_number !== base + i) return block('inconclusive', 'sequence');
  }
  if (lot.some((p) => receiptHasPayment(p.row))) return block('paid_installments');

  const oldFirst = lot[0].due_date;
  for (const p of lot) {
    if (p.due_date !== addMonthsKeepingEndOfMonth(oldFirst, p.installment_number - base)) {
      return block('irregular_schedule');
    }
  }

  const fixed = lot[0].amount;
  const body = lot.length > 1 ? lot.slice(0, -1) : lot;
  if (body.some((p) => Math.abs(p.amount - fixed) > 0.009)) return block('irregular_amounts');
  const last = lot[lot.length - 1].amount;
  const residual = lot.length > 1 && Math.abs(last - fixed) > 0.009 ? last : null;

  if (input.signers.length === 0 || input.signers.some((s) => !s.name.trim() || s.document.replace(/\D/g, '').length < 11)) {
    return block('signers_incomplete');
  }

  return {
    ok: true,
    lot: lot.map(({ row: _row, ...rest }) => rest),
    preserved: preserved.sort((a, b) => a.installment_number - b.installment_number),
    oldFirstDueDate: oldFirst,
    oldLastDueDate: lot[lot.length - 1].due_date,
    installmentAmount: fixed,
    residualLastAmount: residual,
  };
}

export function validateNewFirstDueDate(input: {
  newFirstDueDate: string;
  oldFirstDueDate: string;
  today: string;
}): AmendmentBlock | null {
  const next = isoDateOnly(input.newFirstDueDate);
  if (!next) return block('invalid_date');
  if (next === input.oldFirstDueDate) return block('same_date');
  if (next < input.today) return block('past_date');
  if (next > addMonthsKeepingEndOfMonth(input.today, DUE_DATE_AMENDMENT_MAX_MONTHS_AHEAD)) {
    return block('too_far');
  }
  return null;
}

export function validateAmendmentReason(reason: string): AmendmentBlock | null {
  const text = String(reason || '').trim();
  if (text.length < DUE_DATE_AMENDMENT_REASON_MIN || text.length > DUE_DATE_AMENDMENT_REASON_MAX) {
    return block('reason_required');
  }
  return null;
}

export function resolveSaleValue(sale: AmendmentSaleRow): number {
  for (const raw of [sale.total_value, sale.agreed_price, sale.sale_value, sale.value]) {
    const n = num(raw);
    if (Number.isFinite(n) && n > 0) return round2(n);
  }
  return 0;
}

export function buildDueDateAmendmentPlan(input: {
  eligibility: Extract<AmendmentEligibility, { ok: true }>;
  sale: AmendmentSaleRow;
  companyId: string;
  contract: { id: string; number: string };
  newFirstDueDate: string;
  signers: DueDateAmendmentSigner[];
}): DueDateAmendmentPlan {
  const { eligibility } = input;
  const base = eligibility.lot[0].installment_number;
  const updates: DueDateAmendmentUpdate[] = eligibility.lot.map((p) => ({
    id: p.id,
    installment_number: p.installment_number,
    amount: p.amount,
    old_due_date: p.due_date,
    new_due_date: addMonthsKeepingEndOfMonth(input.newFirstDueDate, p.installment_number - base),
  }));
  const balanceDue = round2(updates.reduce((sum, u) => sum + u.amount, 0));
  const preservedAmount = round2(eligibility.preserved.reduce((sum, p) => sum + p.amount, 0));
  const entry = eligibility.preserved.find((p) => p.kind === 'ENTRY') || null;
  const saleValue = resolveSaleValue(input.sale) || round2(balanceDue + preservedAmount);

  return {
    version: DUE_DATE_AMENDMENT_PLAN_VERSION,
    saleId: input.sale.id,
    companyId: input.companyId,
    contractId: input.contract.id,
    contractNumber: input.contract.number,
    oldFirstDueDate: eligibility.oldFirstDueDate,
    newFirstDueDate: input.newFirstDueDate,
    oldLastDueDate: eligibility.oldLastDueDate,
    newLastDueDate: updates[updates.length - 1].new_due_date,
    installmentsCount: updates.length,
    installmentAmount: eligibility.installmentAmount,
    residualLastAmount: eligibility.residualLastAmount,
    updates,
    preserved: eligibility.preserved,
    signers: input.signers.map((s) => ({
      role: s.role,
      name: s.name.trim(),
      document: s.document.replace(/\D/g, ''),
    })),
    totals: {
      saleValue,
      entryAmount: entry ? entry.amount : 0,
      entryPaid: entry ? entry.paid : false,
      preservedAmount,
      balanceDue,
    },
  };
}
