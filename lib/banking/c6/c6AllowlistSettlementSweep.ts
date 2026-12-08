/**
 * Conciliação complementar restrita à allowlist de liquidação.
 * Não libera a empresa inteira e não mexe em Asaas/Inter.
 * Útil quando o webhook falha ou não chega: consulta oficial + baixa idempotente.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import {
  C6_BOLEPIX_V2_ALLOWLIST_SWEEP_ENABLED,
  C6_BOLEPIX_V2_SETTLEMENT_RELEASED_RECEIPTS,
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

/**
 * Percorre somente receipts liberados na allowlist.
 * Cada item usa a consulta V2/V1 oficial com settle=true (idempotente).
 */
export async function runC6AllowlistSettlementSweep(
  admin: SupabaseClient,
  options?: { settle?: boolean },
): Promise<{ active: boolean; items: C6AllowlistSweepItem[] }> {
  if (!C6_BOLEPIX_V2_ALLOWLIST_SWEEP_ENABLED || !isC6BolepixV2SettlementAllowlistActive()) {
    return { active: false, items: [] };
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
  return { active: true, items };
}
