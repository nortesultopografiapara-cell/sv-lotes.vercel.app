/**
 * Integridade documental na edição de venda.
 * Conta recebedora / financeiro ≠ regeneração silenciosa de contrato.
 */

export function isContractDocumentSigned(contract: {
  status?: string | null;
  signature_status?: string | null;
  pdf_signed_url?: string | null;
  pdfSignedUrl?: string | null;
}): boolean {
  const status = String(contract?.status || '').trim().toLowerCase();
  const signature = String(contract?.signature_status || '').trim().toUpperCase();
  const pdf = String(contract?.pdf_signed_url || contract?.pdfSignedUrl || '').trim();
  return status === 'assinado' || status === 'signed' || signature === 'SIGNED' || pdf.length > 0;
}

function text(value: unknown): string {
  return String(value ?? '').trim();
}

function moneyCents(value: unknown): number | null {
  if (value == null || value === '') return null;
  if (typeof value === 'number' && Number.isFinite(value)) return Math.round(value * 100);
  const raw = String(value).trim();
  if (!raw) return null;
  const normalized = raw.includes(',')
    ? raw.replace(/\./g, '').replace(',', '.')
    : raw;
  const n = Number(normalized.replace(/[^\d.-]/g, ''));
  return Number.isFinite(n) ? Math.round(n * 100) : null;
}

function dateDay(value: unknown): string {
  return text(value).slice(0, 10);
}

function changedText(before: unknown, after: unknown): boolean {
  const a = text(before);
  const b = text(after);
  if (!a && !b) return false;
  return a !== b;
}

function changedMoney(before: unknown, after: unknown): boolean {
  const a = moneyCents(before);
  const b = moneyCents(after);
  if (a == null && b == null) return false;
  if (a == null || b == null) return text(before) !== text(after);
  return a !== b;
}

function changedDate(before: unknown, after: unknown): boolean {
  const a = dateDay(before);
  const b = dateDay(after);
  if (!a && !b) return false;
  return a !== b;
}

/**
 * Campos que afetam o texto contratual.
 * Conta recebedora e metadados só de cobrança NÃO entram aqui.
 */
export function saleEditHasContractualDocumentChanges(input: {
  saleBefore: Record<string, unknown>;
  form: Record<string, unknown>;
}): boolean {
  const before = input.saleBefore || {};
  const form = input.form || {};

  if (
    changedMoney(
      before.total_value ?? before.agreed_price ?? before.final_value,
      form.final_value ?? form.lot_value,
    )
  ) {
    return true;
  }
  if (changedMoney(before.down_payment, form.down_payment)) return true;
  if (changedText(before.installments_count, form.installments_count)) return true;
  if (changedText(before.payment_type, form.payment_type)) return true;
  if (changedDate(before.first_installment_due_date, form.first_installment_due_date)) return true;
  if (changedDate(before.entry_due_date, form.entry_due_date)) return true;
  if (changedText(before.contract_model, form.contract_model)) return true;
  if (changedMoney(before.signal_contract_value, form.signal_contract_value)) return true;
  if (changedMoney(before.signal_paid_at_sale, form.signal_paid_at_sale)) return true;
  if (changedText(before.signal_remaining_payment_mode, form.signal_remaining_payment_mode)) {
    return true;
  }
  if (changedText(before.signal_remaining_installments, form.signal_remaining_installments)) {
    return true;
  }
  if (changedText(before.installment_definition_mode, form.installment_definition_mode)) {
    return true;
  }
  if (changedMoney(before.regular_installment_amount, form.regular_installment_amount)) return true;
  if (changedText(before.has_residual_installment, form.has_residual_installment)) return true;
  if (changedMoney(before.residual_installment_amount, form.residual_installment_amount)) {
    return true;
  }
  if (changedText(before.use_balloon_installments, form.use_balloon_installments)) return true;
  if (
    JSON.stringify(before.balloon_config ?? null) !== JSON.stringify(form.balloon_config ?? null)
  ) {
    return true;
  }
  if (changedText(before.broker_id, form.broker_id)) return true;

  return false;
}

export function saleEditIsFinancialAccountOnlyChange(input: {
  saleBefore: Record<string, unknown>;
  form: Record<string, unknown>;
}): boolean {
  const beforeAccount = text(input.saleBefore?.financial_account_id);
  const nextAccount = text(input.form?.financial_account_id || input.saleBefore?.financial_account_id);
  const accountChanged = Boolean(nextAccount) && nextAccount !== beforeAccount;
  if (!accountChanged) return false;
  return !saleEditHasContractualDocumentChanges(input);
}

/**
 * Quando marcar needs_regenerar após edição.
 * Nunca para contrato assinado. Nunca por conta recebedora isolada.
 */
export function shouldMarkContractNeedsRegenerateAfterSaleEdit(input: {
  contract: {
    status?: string | null;
    signature_status?: string | null;
    pdf_signed_url?: string | null;
  } | null;
  saleBefore: Record<string, unknown>;
  form: Record<string, unknown>;
}): boolean {
  if (!input.contract) return false;
  if (isContractDocumentSigned(input.contract)) return false;
  if (saleEditIsFinancialAccountOnlyChange(input)) return false;
  return saleEditHasContractualDocumentChanges(input);
}

export const SALE_EDIT_SIGNED_CONTRACT_PRESERVE_MESSAGE =
  'A conta recebedora / dados financeiros foram atualizados. O contrato assinado permanece intacto. Qualquer atualização documental exige procedimento específico (nova versão ou aditamento), sem sobrescrever o PDF original.';

export const SALE_EDIT_ACCOUNT_ONLY_NO_REGEN_MESSAGE =
  'Conta recebedora atualizada. Parcelas elegíveis sem cobrança anterior poderão usar a nova conta. O contrato existente não foi regenerado.';
