/**
 * Reserva persistida antes de HTTP de emissão (Inter / complementar Asaas).
 * Bloqueia edição de vencimentos via sale_finance_charge_activity_block_reason.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { randomUUID } from 'crypto';

export type SaleChargeEmissionProvider = 'INTER' | 'ASAAS' | 'C6';

export class SaleChargeEmissionReservationError extends Error {
  code: string;
  constructor(message: string, code = 'IN_FLIGHT') {
    super(message);
    this.name = 'SaleChargeEmissionReservationError';
    this.code = code;
  }
}

export async function reserveSaleChargeEmission(
  admin: SupabaseClient,
  input: {
    companyId: string;
    saleId: string;
    financeReceiptId: string;
    provider: SaleChargeEmissionProvider;
    leaseMs?: number;
    ownerToken?: string;
  },
): Promise<{ reservationId: string; ownerToken: string; reused: boolean }> {
  const { dueDateAmendmentChargeBlockReason } = await import('@/lib/saleDueDateAmendment/service');
  const amendmentBlock = await dueDateAmendmentChargeBlockReason(admin, input.saleId);
  if (amendmentBlock) {
    throw new SaleChargeEmissionReservationError(amendmentBlock, 'DUE_DATE_AMENDMENT_PENDING');
  }
  const ownerToken = String(input.ownerToken || randomUUID());
  const { data, error } = await admin.rpc('reserve_sale_charge_emission', {
    p_company_id: input.companyId,
    p_sale_id: input.saleId,
    p_finance_receipt_id: input.financeReceiptId,
    p_provider: input.provider,
    p_owner_token: ownerToken,
    p_lease_ms: input.leaseMs ?? 120_000,
  });

  if (error) {
    const missing =
      String((error as { code?: string }).code || '') === 'PGRST202' ||
      /schema cache|could not find the function|does not exist/i.test(error.message || '');
    if (missing) {
      throw new SaleChargeEmissionReservationError(
        'Reserva de emissão ainda não instalada neste ambiente.',
        'MIGRATION_REQUIRED',
      );
    }
    const amendmentRaised = /DUE_DATE_AMENDMENT_PENDING:\s*/.exec(error.message || '');
    if (amendmentRaised) {
      throw new SaleChargeEmissionReservationError(
        (error.message || '').slice(amendmentRaised.index + amendmentRaised[0].length),
        'DUE_DATE_AMENDMENT_PENDING',
      );
    }
    throw new SaleChargeEmissionReservationError(
      error.message || 'Falha ao reservar emissão.',
      'RPC_FAILED',
    );
  }

  const payload = (data || {}) as {
    ok?: boolean;
    code?: string;
    message?: string;
    reservationId?: string;
    reused?: boolean;
  };
  if (payload.ok !== true || !payload.reservationId) {
    throw new SaleChargeEmissionReservationError(
      String(payload.message || 'Emissão já em andamento para esta parcela.'),
      String(payload.code || 'IN_FLIGHT').toUpperCase(),
    );
  }

  return {
    reservationId: String(payload.reservationId),
    ownerToken,
    reused: Boolean(payload.reused),
  };
}

export async function completeSaleChargeEmission(
  admin: SupabaseClient,
  input: {
    reservationId: string;
    ownerToken: string;
    success: boolean;
    error?: string | null;
  },
): Promise<void> {
  const { error } = await admin.rpc('complete_sale_charge_emission', {
    p_reservation_id: input.reservationId,
    p_owner_token: input.ownerToken,
    p_success: input.success,
    p_error: input.error ?? null,
  });
  if (error && !/schema cache|could not find the function|does not exist/i.test(error.message || '')) {
    console.warn('[sale-charge-emission] complete failed', error.message);
  }
}
