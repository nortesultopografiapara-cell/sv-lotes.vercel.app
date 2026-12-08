/**
 * Lock compartilhado venda ↔ financeiro ↔ emissão bancária.
 * A RPC acquire_sale_bank_finance_lock só existe após a migration due-date.
 * Emissores: falha soft se a função ainda não existir (compatibilidade).
 */

import type { SupabaseClient } from '@supabase/supabase-js';

export async function tryAcquireSaleBankFinanceLock(
  admin: SupabaseClient,
  saleId: string,
): Promise<{ acquired: boolean; missingRpc: boolean; error?: string }> {
  const id = String(saleId || '').trim();
  if (!id) return { acquired: false, missingRpc: false, error: 'saleId obrigatório' };

  const { error } = await admin.rpc('acquire_sale_bank_finance_lock', {
    p_sale_id: id,
  });
  if (!error) return { acquired: true, missingRpc: false };

  const message = String(error.message || '');
  const missing =
    String((error as { code?: string }).code || '') === 'PGRST202' ||
    /schema cache|could not find the function|does not exist/i.test(message);
  if (missing) {
    return { acquired: false, missingRpc: true };
  }
  return { acquired: false, missingRpc: false, error: message };
}
