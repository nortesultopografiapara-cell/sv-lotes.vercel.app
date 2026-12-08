/**
 * Lista OpenAPI GET /v2/bank_slips com payments[].
 * O GET por referência não documenta payments; a listagem sim.
 */

import type { C6BolepixV2Payment } from '@/lib/banking/c6/c6BolepixV2Status';
import { readC6BolepixV2Payments } from '@/lib/banking/c6/c6BolepixV2Reconcile';

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export type C6BolepixV2ListQuery = {
  externalReferenceId: string;
  paymentDateFrom?: string | null;
  paymentDateTo?: string | null;
  dueDateFrom?: string | null;
  dueDateTo?: string | null;
  status?: 'CREATED' | 'PAID' | 'CANCELED' | 'WAITING_CONFIRMATION' | null;
  page?: number;
  size?: number;
};

export function buildC6BolepixV2ListQuery(input: C6BolepixV2ListQuery): string {
  const params = new URLSearchParams();
  const reference = String(input.externalReferenceId || '').trim().toUpperCase();
  params.set('external_reference_id', reference);
  if (input.paymentDateFrom) params.set('payment_date_from', String(input.paymentDateFrom).slice(0, 10));
  if (input.paymentDateTo) params.set('payment_date_to', String(input.paymentDateTo).slice(0, 10));
  if (input.dueDateFrom) params.set('due_date_from', String(input.dueDateFrom).slice(0, 10));
  if (input.dueDateTo) params.set('due_date_to', String(input.dueDateTo).slice(0, 10));
  if (input.status) params.set('status', input.status);
  params.set('page', String(Math.max(0, Math.floor(input.page ?? 0))));
  params.set('size', String(Math.min(50, Math.max(1, Math.floor(input.size ?? 20)))));
  return params.toString();
}

/** Janela curta em torno do pagamento conhecido ou do vencimento. */
export function planC6BolepixV2PaymentListWindow(input: {
  paymentDateHint?: string | null;
  dueDate?: string | null;
  today?: Date;
}): Pick<C6BolepixV2ListQuery, 'paymentDateFrom' | 'paymentDateTo' | 'dueDateFrom' | 'dueDateTo'> {
  const today = input.today || new Date();
  const iso = (d: Date) => d.toISOString().slice(0, 10);
  const hint = String(input.paymentDateHint || '').trim().slice(0, 10);
  if (/^\d{4}-\d{2}-\d{2}$/.test(hint)) {
    const day = new Date(`${hint}T12:00:00.000Z`);
    const from = new Date(day);
    from.setUTCDate(from.getUTCDate() - 3);
    const to = new Date(day);
    to.setUTCDate(to.getUTCDate() + 3);
    return { paymentDateFrom: iso(from), paymentDateTo: iso(to) };
  }
  const due = String(input.dueDate || '').trim().slice(0, 10);
  if (/^\d{4}-\d{2}-\d{2}$/.test(due)) {
    return { dueDateFrom: due, dueDateTo: due };
  }
  const from = new Date(today);
  from.setUTCDate(from.getUTCDate() - 7);
  return { paymentDateFrom: iso(from), paymentDateTo: iso(today) };
}

export function pickC6BolepixV2ListedItem(
  body: unknown,
  externalReferenceId: string,
): { item: Record<string, unknown> | null; payments: Array<C6BolepixV2Payment & { externalPaymentId: string | null }> } {
  const row = asRecord(body);
  const content = Array.isArray(row?.content) ? row.content : [];
  const reference = String(externalReferenceId || '').trim().toUpperCase();
  const match = content
    .map((item) => asRecord(item))
    .find((item) => String(item?.external_reference_id || '').trim().toUpperCase() === reference);
  if (!match) {
    return { item: null, payments: [] };
  }
  return {
    item: match,
    payments: readC6BolepixV2Payments(match),
  };
}

export function c6BolepixV2PaymentsToV1SlipShape(input: {
  id: string;
  amount?: number | null;
  status: string;
  payments: Array<C6BolepixV2Payment & { externalPaymentId?: string | null }>;
}): {
  id: string;
  amount?: number;
  status: string;
  payments: Array<{ date?: string; amount?: number }>;
  payment_amount?: number;
  payment_date?: string;
} {
  const payments = (input.payments || []).map((item) => ({
    date: String(item.paymentDate || '').slice(0, 10) || undefined,
    amount: Number(item.amount),
  }));
  const first = payments[0];
  return {
    id: input.id,
    amount: input.amount == null ? undefined : Number(input.amount),
    status: String(input.status || '').toUpperCase(),
    payments,
    payment_amount: first?.amount,
    payment_date: first?.date,
  };
}
