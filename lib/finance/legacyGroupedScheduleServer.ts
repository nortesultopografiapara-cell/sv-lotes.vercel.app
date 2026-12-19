import type { SupabaseClient } from '@supabase/supabase-js';
import {
  groupedScheduleFollowsLegacyRules,
  isMissingScheduleGroupColumn,
  type ScheduleReceiptRef,
} from '@/lib/finance/recantoReceiptSchedule';

/** Lê o modo do sinal da venda; sem a coluna, a venda é antiga. */
export async function loadSaleSignalScheduleMode(
  admin: SupabaseClient,
  saleId: string,
): Promise<string | null> {
  const { data, error } = await admin
    .from('sales')
    .select('signal_schedule_mode')
    .eq('id', saleId)
    .maybeSingle();
  if (error) {
    if (/signal_schedule_mode/i.test(error.message || '')) return null;
    throw new Error(error.message);
  }
  return ((data as { signal_schedule_mode?: string | null } | null)?.signal_schedule_mode ?? null);
}

/**
 * Venda com SIGNAL/LOT gravados só pela identificação das parcelas antigas.
 * Consulta a venda inteira: um número repetido em qualquer grupo mantém a trava.
 */
export async function saleGroupedScheduleFollowsLegacyRules(
  admin: SupabaseClient,
  input: { saleId: string | null | undefined; companyId: string; receipts?: ScheduleReceiptRef[] },
): Promise<boolean> {
  const saleId = String(input.saleId || '').trim();
  if (!saleId) return false;
  let receipts = input.receipts;
  if (!receipts) {
    const { data, error } = await admin
      .from('finance_receipts')
      .select('id, installment_number, status, schedule_group')
      .eq('sale_id', saleId)
      .or(`company_id.eq.${input.companyId},tenant_id.eq.${input.companyId}`);
    if (error) {
      if (isMissingScheduleGroupColumn(error)) return true;
      throw new Error(error.message);
    }
    receipts = (data || []) as ScheduleReceiptRef[];
  }
  const saleScheduleMode = await loadSaleSignalScheduleMode(admin, saleId);
  return groupedScheduleFollowsLegacyRules({ saleScheduleMode, receipts });
}
