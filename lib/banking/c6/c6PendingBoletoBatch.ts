/**
 * Emissão C6 em lote. Usa o motor individual (Bolepix V2).
 * Liberada por empresa quando emission_enabled + COMMERCIAL_MODE.
 */

import { emitC6InstallmentBoleto } from '@/lib/banking/c6/c6InstallmentCharge';
import { isC6EmissionActivated } from '@/lib/banking/c6/c6EmissionAuthorization';
import { C6_BOLEPIX_V2_COMMERCIAL_MODE } from '@/lib/banking/c6/c6BolepixV2OpenApi';
import type { SupabaseClient } from '@supabase/supabase-js';

/** Compat: lote comercial depende de ativação por empresa, não de flag global falsa. */
export const C6_BOLEPIX_V2_BATCH_ENABLED = true;

export function c6PendingBoletoBatchRefusal(): string {
  return 'Emissão C6 em lote bloqueada para esta empresa. Ative a emissão comercial da integração C6.';
}

/** Parcelas ainda sem boleto. Não emite. */
export function planC6PendingBoletoInstallments(params: {
  installmentIds: string[];
  alreadyIssuedIds: string[];
}): string[] {
  const issued = new Set(params.alreadyIssuedIds.map((id) => String(id)));
  const selected: string[] = [];
  for (const id of params.installmentIds) {
    const receiptId = String(id || '').trim();
    if (!receiptId || issued.has(receiptId) || selected.includes(receiptId)) continue;
    selected.push(receiptId);
  }
  return selected;
}

export async function emitC6PendingBoletosWhenReleased(params: {
  admin: SupabaseClient;
  companyId: string;
  installmentIds: string[];
  userId?: string | null;
}): Promise<{
  created: number;
  reused: number;
  errors: Array<{ installmentId: string; message: string }>;
}> {
  if (C6_BOLEPIX_V2_COMMERCIAL_MODE !== true) {
    throw new Error(c6PendingBoletoBatchRefusal());
  }
  if (!(await isC6EmissionActivated(params.admin, params.companyId))) {
    throw new Error(c6PendingBoletoBatchRefusal());
  }
  let created = 0;
  let reused = 0;
  const errors: Array<{ installmentId: string; message: string }> = [];
  for (const installmentId of params.installmentIds) {
    try {
      const result = await emitC6InstallmentBoleto(params.admin, params.companyId, installmentId, {
        authorizedByUserId: params.userId || undefined,
      });
      if (result.emitted) created += 1;
      else if (result.reused) reused += 1;
    } catch (error) {
      errors.push({
        installmentId,
        message: error instanceof Error ? error.message : 'Falha ao emitir a parcela.',
      });
    }
  }
  return { created, reused, errors };
}
