/**
 * Conciliação complementar restrita à allowlist de liquidação.
 * Caminho de recuperação quando o webhook não chega.
 * Não libera a empresa inteira e não mexe em Asaas/Inter.
 * Usa o mesmo motor queryC6InstallmentBoleto + settleC6PaidSlip (idempotente).
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import {
  C6_BOLEPIX_V2_ALLOWLIST_SWEEP_ENABLED,
  C6_BOLEPIX_V2_SETTLEMENT_RELEASED_RECEIPTS,
  C6_BOLEPIX_V2_SWEEP_INTERVAL_MINUTES,
  isC6BolepixV2SettlementAllowlistActive,
} from '@/lib/banking/c6/c6BolepixV2OpenApi';
import { queryC6InstallmentBoleto } from '@/lib/banking/c6/c6InstallmentCharge';

export type C6AllowlistSweepItem = {
  companyId: string;
  integrationId: string;
  receiptId: string;
  paid: boolean;
  duplicate: boolean;
  message: string;
  cashMovementId: string | null;
};

export type C6AllowlistSweepPlan = {
  enabled: boolean;
  intervalMinutes: number;
  receipts: Array<{
    companyId: string;
    integrationId: string;
    receiptId: string;
  }>;
  settle: boolean;
  note: string;
};

/** Plano somente leitura — não consulta banco nem liquida. */
export function planC6AllowlistSettlementSweep(options?: {
  settle?: boolean;
}): C6AllowlistSweepPlan {
  const settle = options?.settle !== false;
  return {
    enabled: C6_BOLEPIX_V2_ALLOWLIST_SWEEP_ENABLED === true,
    intervalMinutes: C6_BOLEPIX_V2_SWEEP_INTERVAL_MINUTES,
    receipts: [...C6_BOLEPIX_V2_SETTLEMENT_RELEASED_RECEIPTS],
    settle,
    note: C6_BOLEPIX_V2_ALLOWLIST_SWEEP_ENABLED
      ? 'Sweep liberado para a allowlist de liquidação.'
      : 'Sweep preparado e desligado. Não executar em Production sem autorização.',
  };
}

/**
 * Percorre somente receipts liberados na allowlist.
 * Cada item usa a consulta V2/V1 oficial com settlementSource=sweep.
 */
export async function runC6AllowlistSettlementSweep(
  admin: SupabaseClient,
  options?: { settle?: boolean },
): Promise<{ active: boolean; items: C6AllowlistSweepItem[]; plan: C6AllowlistSweepPlan }> {
  const plan = planC6AllowlistSettlementSweep(options);
  if (!plan.enabled || !isC6BolepixV2SettlementAllowlistActive()) {
    return { active: false, items: [], plan };
  }
  const settle = options?.settle !== false;
  const items: C6AllowlistSweepItem[] = [];
  for (const row of C6_BOLEPIX_V2_SETTLEMENT_RELEASED_RECEIPTS) {
    try {
      const result = await queryC6InstallmentBoleto(admin, row.companyId, row.receiptId, {
        settle,
        settlementSource: 'sweep',
      });
      items.push({
        companyId: row.companyId,
        integrationId: row.integrationId,
        receiptId: row.receiptId,
        paid: result.settlement?.paid === true,
        duplicate: result.settlement?.duplicate === true,
        message:
          result.settlement?.message ||
          result.bolepix?.message ||
          (settle ? 'Consulta sem baixa.' : 'Consulta sem settle.'),
        cashMovementId: result.settlement?.cashMovementId || null,
      });
    } catch (error) {
      items.push({
        companyId: row.companyId,
        integrationId: row.integrationId,
        receiptId: row.receiptId,
        paid: false,
        duplicate: false,
        message: error instanceof Error ? error.message : 'Falha na conciliação allowlist.',
        cashMovementId: null,
      });
    }
  }
  return { active: true, items, plan };
}

/** Plano de recuperação controlada de um único receipt (ex.: contrato 018). */
export function planC6SingleReceiptRecovery(receiptId: string): {
  authorizedInAllowlist: boolean;
  /** Cron periódico (ALLOWLIST_SWEEP_ENABLED). Independente do one-shot. */
  sweepEnabled: boolean;
  /** One-shot allowlist: não exige flag periódico; exige receipt liberado. */
  oneShotExecutable: boolean;
  companyId: string | null;
  integrationId: string | null;
  receiptId: string;
  operation: string;
  expected: string;
  blockers: string[];
  notes: string[];
} {
  const receipt = String(receiptId || '').trim();
  const listed = C6_BOLEPIX_V2_SETTLEMENT_RELEASED_RECEIPTS.find(
    (row) => row.receiptId === receipt,
  );
  const blockers: string[] = [];
  const notes: string[] = [];
  if (!listed) blockers.push('Recebível fora da allowlist de liquidação.');
  if (!C6_BOLEPIX_V2_ALLOWLIST_SWEEP_ENABLED) {
    notes.push(
      'Sweep periódico desligado (ALLOWLIST_SWEEP_ENABLED=false). Recuperação pontual allowlist permanece disponível.',
    );
  }
  return {
    authorizedInAllowlist: Boolean(listed),
    sweepEnabled: C6_BOLEPIX_V2_ALLOWLIST_SWEEP_ENABLED === true,
    oneShotExecutable: Boolean(listed),
    companyId: listed?.companyId || null,
    integrationId: listed?.integrationId || null,
    receiptId: receipt,
    operation:
      'queryC6InstallmentBoleto(settle=true, settlementSource=sweep) → settleC6PaidSlip idempotente',
    expected:
      'Parcela pago, charge PAID, exatamente um cash_movement, origem sweep documentada (não equivale a homologação de webhook).',
    blockers,
    notes,
  };
}

/**
 * Recuperação pontual de um único receipt da allowlist.
 * Não liga o sweep periódico global. Origem = sweep (conciliação automática controlada).
 */
export async function runC6SingleReceiptRecovery(
  admin: SupabaseClient,
  receiptId: string,
  options?: { settle?: boolean },
): Promise<{
  ok: boolean;
  plan: ReturnType<typeof planC6SingleReceiptRecovery>;
  item: C6AllowlistSweepItem | null;
}> {
  const plan = planC6SingleReceiptRecovery(receiptId);
  if (!plan.oneShotExecutable || !plan.companyId || !plan.integrationId) {
    return { ok: false, plan, item: null };
  }
  const settle = options?.settle !== false;
  try {
    const result = await queryC6InstallmentBoleto(admin, plan.companyId, plan.receiptId, {
      settle,
      settlementSource: 'sweep',
    });
    return {
      ok: true,
      plan,
      item: {
        companyId: plan.companyId,
        integrationId: plan.integrationId,
        receiptId: plan.receiptId,
        paid: result.settlement?.paid === true,
        duplicate: result.settlement?.duplicate === true,
        message:
          result.settlement?.message ||
          result.bolepix?.message ||
          (settle ? 'Consulta sem baixa.' : 'Consulta sem settle.'),
        cashMovementId: result.settlement?.cashMovementId || null,
      },
    };
  } catch (error) {
    return {
      ok: false,
      plan,
      item: {
        companyId: plan.companyId,
        integrationId: plan.integrationId,
        receiptId: plan.receiptId,
        paid: false,
        duplicate: false,
        message: error instanceof Error ? error.message : 'Falha na recuperação pontual.',
        cashMovementId: null,
      },
    };
  }
}
