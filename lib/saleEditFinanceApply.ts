/**
 * Decisão pura da gravação financeira da edição de venda.
 * Espelha o preflight de apply_sale_edit_finance: posse por id, grupo SIGNAL/LOT
 * e reexecução só quando o estado pedido já está gravado.
 * Não acessa banco e não altera recebíveis reais.
 */

export const RECEIPT_FOREIGN_MESSAGE = 'Parcela informada não pertence a esta venda.';
export const RECEIPT_MISSING_MESSAGE =
  'Parcela informada não existe nesta venda. Nenhuma alteração foi salva.';
export const RECEIPT_BOTH_MESSAGE =
  'A mesma parcela não pode ser atualizada e removida na mesma gravação. Nenhuma alteração foi salva.';
export const RECEIPT_GROUP_SWAP_MESSAGE =
  'Parcela de sinal e parcela de lote não podem trocar de grupo. Nenhuma alteração foi salva.';
export const RECEIPT_PROTECTED_DELETE_MESSAGE =
  'Parcela protegida não pode ser removida. Nenhuma alteração foi salva.';
export const RECEIPT_PROTECTED_UPDATE_MESSAGE =
  'Parcela paga ou com cobrança bancária não pode ser alterada. Nenhuma alteração foi salva.';
export const RECEIPT_NO_SETTLEMENT_MESSAGE =
  'A edição da venda não quita parcela. A baixa continua no Financeiro, com autorização do Administrador Principal. Nenhuma alteração foi salva.';
export const RECEIPT_ALREADY_EXISTS_MESSAGE =
  'A parcela já existe. A edição não foi gravada de novo.';
export const RECEIPT_AMBIGUOUS_NUMBER_MESSAGE =
  'Há parcela de sinal e parcela de lote com o mesmo número. Use o id do recebível ou o grupo.';
export const LEGACY_SHARED_NUMBER_MESSAGE =
  'Há parcela antiga sem grupo financeiro com o mesmo número de uma parcela de sinal ou de lote. Nenhuma alteração foi salva. Classifique as parcelas do lote antes de separar o sinal.';
export const RECEIPT_UNIDENTIFIED_GROUP_MESSAGE =
  'Há recebível sem grupo financeiro junto de parcelas de lote já identificadas. Nenhuma parcela sem grupo foi excluída. Nenhuma alteração foi salva.';

export type FinanceApplyReceipt = {
  id: string;
  saleId: string;
  installmentNumber: number;
  scheduleGroup: string | null;
  amount: number;
  dueDate: string;
  status: string;
  paidAt?: string | null;
  charged?: boolean;
};

export type FinanceApplyUpdate = {
  id: string;
  due_date?: string;
  amount?: number;
  status?: string;
  schedule_group?: string | null;
  paid_at?: string | null;
  paid_amount?: number | null;
};

export type FinanceApplyInsert = {
  schedule_group?: string | null;
  installment_number: number;
  amount: number;
  due_date: string;
  status?: string | null;
  paid_at?: string | null;
  paid_amount?: number | null;
};

export type FinanceApplyResult =
  | { ok: true; replayed: boolean; receipts: FinanceApplyReceipt[] }
  | { ok: false; message: string };

function groupOf(value: string | null | undefined): string | null {
  const group = String(value ?? '').trim().toUpperCase();
  return group || null;
}

function dayOf(value: string | null | undefined): string {
  return String(value || '').slice(0, 10);
}

function sameMoney(left: number, right: number): boolean {
  return Math.abs(Number(left) - Number(right)) <= 0.009;
}

function isCancelled(status: string | null | undefined): boolean {
  const value = String(status || '').trim().toLowerCase();
  return value === 'cancelado' || value === 'canceled' || value === 'cancelled' || value === 'cancelada';
}

function isPaid(row: FinanceApplyReceipt): boolean {
  const status = String(row.status || '').trim().toLowerCase();
  return status === 'pago' || status === 'paid' || Boolean(row.paidAt);
}

function activeSlot(
  receipts: FinanceApplyReceipt[],
  saleId: string,
  installmentNumber: number,
  scheduleGroup: string | null,
): FinanceApplyReceipt | null {
  return receipts.find((row) =>
    row.saleId === saleId
    && row.installmentNumber === installmentNumber
    && groupOf(row.scheduleGroup) === groupOf(scheduleGroup)
    && !isCancelled(row.status),
  ) ?? null;
}

function updateIsPending(row: FinanceApplyReceipt, patch: FinanceApplyUpdate): boolean {
  if (patch.amount != null && !sameMoney(Number(patch.amount), Number(row.amount))) return true;
  if (patch.due_date != null && dayOf(patch.due_date) !== dayOf(row.dueDate)) return true;
  if (patch.schedule_group != null && groupOf(patch.schedule_group) !== groupOf(row.scheduleGroup)) return true;
  if (patch.status != null && String(patch.status).trim().toLowerCase() !== String(row.status || '').trim().toLowerCase()) {
    return true;
  }
  return false;
}

function insertAlreadyApplied(
  receipts: FinanceApplyReceipt[],
  saleId: string,
  row: FinanceApplyInsert,
): boolean {
  const current = activeSlot(receipts, saleId, Number(row.installment_number), row.schedule_group ?? null);
  if (!current) return false;
  return sameMoney(current.amount, Number(row.amount)) && dayOf(current.dueDate) === dayOf(row.due_date);
}

export function applySaleEditFinanceOperations(input: {
  saleId: string;
  receipts: FinanceApplyReceipt[];
  updates?: FinanceApplyUpdate[] | null;
  deleteIds?: string[] | null;
  inserts?: FinanceApplyInsert[] | null;
}): FinanceApplyResult {
  const updates = input.updates ?? [];
  const deleteIds = input.deleteIds ?? [];
  const inserts = input.inserts ?? [];
  const updateIds = new Set(updates.map((row) => row.id));
  if (deleteIds.some((id) => updateIds.has(id))) {
    return { ok: false, message: RECEIPT_BOTH_MESSAGE };
  }

  const byId = new Map(input.receipts.map((row) => [row.id, row]));
  let missingDelete = 0;
  let missingUpdate = 0;
  let pendingUpdate = 0;

  for (const id of deleteIds) {
    const row = byId.get(id);
    if (!row) {
      missingDelete += 1;
      continue;
    }
    if (row.saleId !== input.saleId) return { ok: false, message: RECEIPT_FOREIGN_MESSAGE };
  }

  for (const patch of updates) {
    if (!patch.id) return { ok: false, message: RECEIPT_MISSING_MESSAGE };
    const row = byId.get(patch.id);
    if (!row) {
      missingUpdate += 1;
      continue;
    }
    if (row.saleId !== input.saleId) return { ok: false, message: RECEIPT_FOREIGN_MESSAGE };
    const nextGroup = patch.schedule_group == null ? null : groupOf(patch.schedule_group);
    const currentGroup = groupOf(row.scheduleGroup);
    if (
      nextGroup
      && (currentGroup === 'SIGNAL' || currentGroup === 'LOT')
      && nextGroup !== currentGroup
    ) {
      return { ok: false, message: RECEIPT_GROUP_SWAP_MESSAGE };
    }
    if (updateIsPending(row, patch)) pendingUpdate += 1;
  }

  const saleReceipts = input.receipts.filter(
    (row) => row.saleId === input.saleId && !isCancelled(row.status),
  );
  const hasIdentifiedLot = saleReceipts.some((row) => groupOf(row.scheduleGroup) === 'LOT');
  if (hasIdentifiedLot) {
    const unidentifiedDelete = deleteIds.some((id) => {
      const row = byId.get(id);
      return Boolean(
        row
        && row.saleId === input.saleId
        && !isCancelled(row.status)
        && !isPaid(row)
        && !row.charged
        && !groupOf(row.scheduleGroup),
      );
    });
    const unidentifiedRetag = updates.some((patch) => {
      const row = byId.get(patch.id);
      return Boolean(
        row
        && row.saleId === input.saleId
        && !groupOf(row.scheduleGroup)
        && patch.schedule_group != null
        && groupOf(patch.schedule_group),
      );
    });
    if (unidentifiedDelete || unidentifiedRetag) {
      return { ok: false, message: RECEIPT_UNIDENTIFIED_GROUP_MESSAGE };
    }
  }

  const insertsAlready = inserts.filter((row) => insertAlreadyApplied(input.receipts, input.saleId, row)).length;
  if (missingDelete > 0 || missingUpdate > 0) {
    if (missingUpdate === 0 && pendingUpdate === 0 && insertsAlready === inserts.length) {
      return { ok: true, replayed: true, receipts: input.receipts.map((row) => ({ ...row })) };
    }
    return { ok: false, message: RECEIPT_MISSING_MESSAGE };
  }

  const next = input.receipts.map((row) => ({ ...row }));
  const index = new Map(next.map((row) => [row.id, row]));

  for (const id of deleteIds) {
    const row = index.get(id);
    if (!row || row.saleId !== input.saleId) {
      return { ok: false, message: row ? RECEIPT_FOREIGN_MESSAGE : RECEIPT_MISSING_MESSAGE };
    }
    if (isPaid(row) || row.charged) return { ok: false, message: RECEIPT_PROTECTED_DELETE_MESSAGE };
    index.delete(id);
  }

  for (const patch of updates) {
    const row = index.get(patch.id);
    if (!row || row.saleId !== input.saleId) {
      return { ok: false, message: row ? RECEIPT_FOREIGN_MESSAGE : RECEIPT_MISSING_MESSAGE };
    }
    const paid = isPaid(row) || Boolean(row.charged);
    const changesValue = patch.amount != null && !sameMoney(Number(patch.amount), row.amount);
    const changesDue = patch.due_date != null && dayOf(patch.due_date) !== dayOf(row.dueDate);
    const nextStatus = String(patch.status || '').trim().toLowerCase();
    const clearsPayment = patch.status != null && nextStatus !== 'pago' && nextStatus !== 'paid';
    if (paid && (changesValue || changesDue || clearsPayment)) {
      return { ok: false, message: RECEIPT_PROTECTED_UPDATE_MESSAGE };
    }
    if (!paid && (
      nextStatus === 'pago' || nextStatus === 'paid' || nextStatus === 'paga'
      || (patch.paid_at != null && String(patch.paid_at).trim() !== '')
      || (patch.paid_amount != null && Number(patch.paid_amount) !== 0)
    )) {
      return { ok: false, message: RECEIPT_NO_SETTLEMENT_MESSAGE };
    }
    if (patch.due_date) row.dueDate = dayOf(patch.due_date);
    if (patch.amount != null) row.amount = Number(patch.amount);
    if (patch.schedule_group != null) row.scheduleGroup = groupOf(patch.schedule_group);
    if (patch.status && ['pendente', 'atrasado', 'cancelado'].includes(nextStatus)) row.status = nextStatus;
  }

  for (const row of inserts) {
    const group = groupOf(row.schedule_group);
    if (group && group !== 'SIGNAL' && group !== 'LOT') {
      return { ok: false, message: 'Grupo de parcela inválido.' };
    }
    const sameNumber = [...index.values()].filter((current) =>
      current.saleId === input.saleId
      && current.installmentNumber === Number(row.installment_number)
      && !isCancelled(current.status),
    );
    if (!group && sameNumber.length > 0) {
      return { ok: false, message: LEGACY_SHARED_NUMBER_MESSAGE };
    }
    if (group && sameNumber.some((current) => !groupOf(current.scheduleGroup))) {
      return { ok: false, message: LEGACY_SHARED_NUMBER_MESSAGE };
    }
    if (sameNumber.some((current) => groupOf(current.scheduleGroup) === group)) {
      return { ok: false, message: RECEIPT_ALREADY_EXISTS_MESSAGE };
    }
    const status = String(row.status || 'pendente').trim().toLowerCase();
    if (
      status === 'pago' || status === 'paid' || status === 'paga'
      || (row.paid_at != null && String(row.paid_at).trim() !== '')
      || (row.paid_amount != null && Number(row.paid_amount) !== 0)
    ) {
      return { ok: false, message: RECEIPT_NO_SETTLEMENT_MESSAGE };
    }
    const id = `new-${group || 'LEGACY'}-${row.installment_number}-${index.size + 1}`;
    const created: FinanceApplyReceipt = {
      id,
      saleId: input.saleId,
      installmentNumber: Number(row.installment_number),
      scheduleGroup: group,
      amount: Number(row.amount),
      dueDate: dayOf(row.due_date),
      status: 'pendente',
      paidAt: null,
      charged: false,
    };
    index.set(created.id, created);
  }

  return { ok: true, replayed: false, receipts: [...index.values()] };
}
