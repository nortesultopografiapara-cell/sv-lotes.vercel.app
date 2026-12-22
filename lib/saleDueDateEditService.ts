/**
 * Serviço server-side — alteração exclusiva de vencimentos.
 * Exige admin Supabase (service role) + RPC apply_sale_due_date_edit.
 * Sem fallback inseguro para o browser / apply_sale_edit_finance.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { isPartnerPanelAdmin } from '@/lib/partnerPanelAdmin';
import {
  assessDueDateEditEligibility,
  classifyDueDateOnlyEdit,
  DUE_DATE_EDIT_INCONCLUSIVE_BLOCKED_MESSAGE,
  DUE_DATE_EDIT_NOT_DUE_ONLY_MESSAGE,
  DUE_DATE_EDIT_SIGNED_BLOCKED_MESSAGE,
  lotScheduleShiftBlockReason,
  planDueDateOnlyUpdates,
  probeDueDateEditBankAndFinanceState,
  withEffectiveSaleDueDates,
  type DueDateReceiptRef,
} from '@/lib/saleDueDateEdit';
import { ContractRevisionError, previewContractRevision } from '@/lib/saleContractRevision/service';
import {
  CONTRACT_REVISION_MESSAGES,
  isContractRevisionFeatureEnabled,
  type ContractRevisionPlan,
} from '@/lib/saleContractRevision/types';

export class SaleDueDateEditError extends Error {
  code: string;
  status: number;
  revisionPreview?: ContractRevisionPlan;

  constructor(message: string, code: string, status = 400, revisionPreview?: ContractRevisionPlan) {
    super(message);
    this.name = 'SaleDueDateEditError';
    this.code = code;
    this.status = status;
    this.revisionPreview = revisionPreview;
  }
}

export const SIGNED_REVISION_AVAILABLE_CODE = 'SIGNED_REVISION_AVAILABLE';

/**
 * Contrato assinado: em vez de bloquear, prepara a prévia da nova versão
 * integral do contrato. Nada é gravado aqui.
 */
async function signedContractRevisionOffer(
  admin: SupabaseClient,
  input: {
    saleId: string;
    tenantId: string;
    classification: { lotDueChanged: boolean; signalDueChanged: boolean; entryDueChanged: boolean };
    newFirstDueDate: string;
  },
): Promise<SaleDueDateEditError> {
  if (!isContractRevisionFeatureEnabled()) {
    return new SaleDueDateEditError(DUE_DATE_EDIT_SIGNED_BLOCKED_MESSAGE, 'SIGNED', 409);
  }
  const { classification } = input;
  if (!classification.lotDueChanged || classification.signalDueChanged || classification.entryDueChanged) {
    return new SaleDueDateEditError(
      CONTRACT_REVISION_MESSAGES.other_fields_changed,
      'SIGNED_ONLY_LOT_FIRST_DUE',
      409,
    );
  }
  try {
    const plan = await previewContractRevision(admin, {
      saleId: input.saleId,
      companyId: input.tenantId,
      newFirstDueDate: input.newFirstDueDate,
    });
    return new SaleDueDateEditError(
      'O contrato desta venda já está assinado. A alteração gera uma nova versão integral do contrato, com os novos vencimentos, que precisa ser assinada por todas as partes. O contrato assinado continua vigente até lá.',
      SIGNED_REVISION_AVAILABLE_CODE,
      409,
      plan,
    );
  } catch (err) {
    if (err instanceof ContractRevisionError) {
      return new SaleDueDateEditError(err.message, err.code, err.status);
    }
    throw err;
  }
}

export type SaleDueDateEditResult = {
  ok: true;
  financeChanged: boolean;
  dueDateOnly: true;
  updatedReceiptIds: string[];
  salePatch: Record<string, string | null>;
  needsRegenerarMarked: boolean;
  rpc: 'apply_sale_due_date_edit';
};

function isSeparateSale(sale: Record<string, unknown>): boolean {
  return String(sale.signal_schedule_mode || '').trim().toUpperCase() === 'SEPARATE';
}

export async function applySaleDueDateEdit(
  admin: SupabaseClient,
  input: {
    saleId: string;
    tenantId: string;
    userId: string;
    callerRole?: string | null;
    form: Record<string, unknown>;
    confirmCrossSchedule?: boolean;
  },
): Promise<SaleDueDateEditResult> {
  if (!isPartnerPanelAdmin(input.callerRole)) {
    throw new SaleDueDateEditError(
      'Apenas administradores podem alterar vencimentos da venda.',
      'DUE_DATE_EDIT_DENIED',
      403,
    );
  }

  const saleId = String(input.saleId || '').trim();
  const tenantId = String(input.tenantId || '').trim();
  if (!saleId || !tenantId) {
    throw new SaleDueDateEditError('Venda e empresa são obrigatórias.', 'INVALID', 400);
  }

  const { data: sale, error: saleErr } = await admin
    .from('sales')
    .select('*')
    .eq('id', saleId)
    .maybeSingle();
  if (saleErr) {
    throw new SaleDueDateEditError(saleErr.message, 'SALE_LOAD_FAILED', 500);
  }
  if (!sale) {
    throw new SaleDueDateEditError('Venda não encontrada.', 'SALE_NOT_FOUND', 404);
  }

  const saleTenant = String(
    (sale as { tenant_id?: string; company_id?: string }).tenant_id
      || (sale as { company_id?: string }).company_id
      || '',
  ).trim();
  if (!saleTenant || saleTenant !== tenantId) {
    throw new SaleDueDateEditError(
      'A venda não pertence a esta empresa.',
      'TENANT_MISMATCH',
      403,
    );
  }

  const { data: receiptRows, error: receiptErr } = await admin
    .from('finance_receipts')
    .select(
      'id, status, paid_at, paid_amount, amount, installment_number, schedule_group, due_date',
    )
    .eq('sale_id', saleId);
  if (receiptErr) {
    throw new SaleDueDateEditError(
      DUE_DATE_EDIT_INCONCLUSIVE_BLOCKED_MESSAGE,
      'RECEIPTS_INCONCLUSIVE',
      409,
    );
  }

  const saleBefore = withEffectiveSaleDueDates(
    sale as Record<string, unknown>,
    (receiptRows || []) as DueDateReceiptRef[],
  );
  const classification = classifyDueDateOnlyEdit({
    saleBefore,
    form: input.form,
  });
  if (!classification.isDueDateOnly) {
    throw new SaleDueDateEditError(
      DUE_DATE_EDIT_NOT_DUE_ONLY_MESSAGE,
      'NOT_DUE_ONLY',
      400,
    );
  }

  const probe = await probeDueDateEditBankAndFinanceState(admin, {
    saleId,
    companyId: tenantId,
    sale: saleBefore,
  });
  const eligibility = assessDueDateEditEligibility({
    classification,
    confirmCrossSchedule: input.confirmCrossSchedule === true,
    openCharges: probe.openCharges,
    cancelledCharges: probe.cancelledCharges,
    paidReceipts: probe.paidReceipts,
    signedContract: probe.signedContract,
    signaturePending: probe.signaturePending,
    inconclusive: probe.inconclusive,
  });
  if (!eligibility.eligible && eligibility.code === 'signed') {
    throw await signedContractRevisionOffer(admin, {
      saleId,
      tenantId,
      classification,
      newFirstDueDate: String(input.form.first_installment_due_date || '').slice(0, 10),
    });
  }
  if (!eligibility.eligible) {
    throw new SaleDueDateEditError(
      eligibility.blockedReason || DUE_DATE_EDIT_INCONCLUSIVE_BLOCKED_MESSAGE,
      String(eligibility.code || 'blocked').toUpperCase(),
      eligibility.code === 'signed'
        || eligibility.code === 'signature_pending'
        || eligibility.code === 'charges'
        || eligibility.code === 'paid'
        ? 409
        : 400,
    );
  }

  if (classification.lotDueChanged) {
    let balloonCount = 0;
    const balloons = await admin
      .from('sale_balloon_installments')
      .select('id', { count: 'exact', head: true })
      .eq('sale_id', saleId);
    if (balloons.error) {
      if (!/does not exist|schema cache|Could not find the table/i.test(balloons.error.message)) {
        throw new SaleDueDateEditError(
          DUE_DATE_EDIT_INCONCLUSIVE_BLOCKED_MESSAGE,
          'BALLOONS_INCONCLUSIVE',
          409,
        );
      }
    } else {
      balloonCount = Number(balloons.count || 0);
    }
    const shiftBlock = lotScheduleShiftBlockReason({
      receipts: (receiptRows || []) as DueDateReceiptRef[],
      separate: isSeparateSale(saleBefore),
      useBalloonInstallments:
        (saleBefore as { use_balloon_installments?: boolean | null }).use_balloon_installments === true,
      balloonCount,
    });
    if (shiftBlock) {
      throw new SaleDueDateEditError(shiftBlock, 'LOT_SHIFT_BLOCKED', 409);
    }
  }

  const plan = planDueDateOnlyUpdates({
    receipts: (receiptRows || []) as DueDateReceiptRef[],
    classification,
    signalFirstDueDate: String(input.form.signal_first_due_date || ''),
    entryDueDate: String(input.form.down_payment_due_date || ''),
    lotFirstDueDate: String(input.form.first_installment_due_date || ''),
    separate: isSeparateSale(saleBefore),
    sale: saleBefore,
  });
  if (plan.blocked) {
    throw new SaleDueDateEditError(
      plan.blocked,
      plan.blocked === DUE_DATE_EDIT_INCONCLUSIVE_BLOCKED_MESSAGE
        ? 'INCONCLUSIVE'
        : 'PLAN_BLOCKED',
      plan.blocked === DUE_DATE_EDIT_INCONCLUSIVE_BLOCKED_MESSAGE ? 409 : 400,
    );
  }

  // Rechecagem imediata (concorrência).
  const probe2 = await probeDueDateEditBankAndFinanceState(admin, {
    saleId,
    companyId: tenantId,
    sale: saleBefore,
  });
  const eligibility2 = assessDueDateEditEligibility({
    classification,
    confirmCrossSchedule: true,
    openCharges: probe2.openCharges,
    cancelledCharges: probe2.cancelledCharges,
    paidReceipts: probe2.paidReceipts,
    signedContract: probe2.signedContract,
    signaturePending: probe2.signaturePending,
    inconclusive: probe2.inconclusive,
  });
  if (!eligibility2.eligible) {
    throw new SaleDueDateEditError(
      eligibility2.blockedReason || DUE_DATE_EDIT_INCONCLUSIVE_BLOCKED_MESSAGE,
      String(eligibility2.code || 'blocked').toUpperCase(),
      409,
    );
  }

  // Defesa: nenhum UUID preservado pode entrar no payload de update.
  if (
    plan.updates.some((row) =>
      plan.preservedPaidInitialIds.includes(String(row.id)),
    )
  ) {
    throw new SaleDueDateEditError(
      DUE_DATE_EDIT_INCONCLUSIVE_BLOCKED_MESSAGE,
      'PRESERVED_PAID_IN_UPDATES',
      409,
    );
  }

  const salePatch: Record<string, string | null> = {};
  for (const key of [
    'signal_first_due_date',
    'first_installment_due_date',
    'down_payment_due_date',
  ] as const) {
    if (key in plan.salePatch) {
      salePatch[key] = plan.salePatch[key] ?? null;
    }
  }

  const atomic = await admin.rpc('apply_sale_due_date_edit', {
    p_sale_id: saleId,
    p_actor_user_id: input.userId,
    p_expected_tenant_id: tenantId,
    p_sale_patch: salePatch,
    p_updates: plan.updates,
  });

  const rawError = String(atomic.error?.message || '');
  const missingRpc =
    String((atomic.error as { code?: string } | null)?.code || '') === 'PGRST202' ||
    /schema cache|could not find the function|does not exist/i.test(rawError);

  if (missingRpc) {
    throw new SaleDueDateEditError(
      'A função de vencimentos ainda não está instalada neste ambiente. Aplique a migration authorize antes de usar este fluxo.',
      'MIGRATION_REQUIRED',
      503,
    );
  }

  const payload = (atomic.data || {}) as {
    ok?: boolean;
    message?: string;
    code?: string;
    updatedReceiptIds?: string[];
  };

  if (atomic.error || payload.ok !== true) {
    throw new SaleDueDateEditError(
      String(
        payload.message ||
          rawError ||
          'A atualização dos vencimentos não foi concluída. Nenhuma parcela foi alterada.',
      ),
      String(payload.code || 'RPC_FAILED').toUpperCase(),
      409,
    );
  }

  const updatedReceiptIds = (payload.updatedReceiptIds || plan.updates.map((row) => row.id)).map(
    String,
  );

  return {
    ok: true,
    financeChanged: true,
    dueDateOnly: true,
    updatedReceiptIds,
    salePatch,
    needsRegenerarMarked: true,
    rpc: 'apply_sale_due_date_edit',
  };
}
