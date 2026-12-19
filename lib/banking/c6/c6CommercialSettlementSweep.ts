/**
 * Recuperação periódica C6 para empresas com settlement_enabled.
 * Complementa a allowlist de homologação. Não libera empresas sem flag.
 * Mesmo motor: queryC6InstallmentBoleto + settlementSource=sweep.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import {
  C6_BOLEPIX_V2_COMMERCIAL_MODE,
  C6_BOLEPIX_V2_ALLOWLIST_SWEEP_ENABLED,
} from '@/lib/banking/c6/c6BolepixV2OpenApi';
import { isC6SettlementActivated } from '@/lib/banking/c6/c6EmissionAuthorization';
import { queryC6InstallmentBoleto } from '@/lib/banking/c6/c6InstallmentCharge';

export const C6_COMMERCIAL_SWEEP_BATCH_LIMIT = 40;

export type C6CommercialSweepItem = {
  companyId: string;
  integrationId: string;
  receiptId: string;
  paid: boolean;
  duplicate: boolean;
  unchanged: boolean;
  message: string;
  cashMovementId: string | null;
};

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function readSettlementEnabled(metadata: unknown): boolean {
  return asRecord(asRecord(metadata)?.c6)?.settlement_enabled === true;
}

/** Lista recebíveis C6 abertos de empresas com settlement comercial. */
export async function listC6CommercialPendingReceipts(
  admin: SupabaseClient,
  options?: { limit?: number; companyId?: string },
): Promise<Array<{ companyId: string; integrationId: string; receiptId: string }>> {
  if (C6_BOLEPIX_V2_COMMERCIAL_MODE !== true) return [];
  const limit = Math.min(
    Math.max(1, Number(options?.limit) || C6_COMMERCIAL_SWEEP_BATCH_LIMIT),
    C6_COMMERCIAL_SWEEP_BATCH_LIMIT,
  );

  let integrationsQuery = admin
    .from('bank_integrations')
    .select('id, company_id, provider, status, metadata')
    .eq('provider', 'C6');
  if (options?.companyId) {
    integrationsQuery = integrationsQuery.eq('company_id', options.companyId);
  }
  const { data: integrations, error: intError } = await integrationsQuery;
  if (intError) throw new Error(intError.message);

  const eligible = (integrations || []).filter((row) => {
    if (String(row.status || '').toUpperCase() === 'DISABLED') return false;
    return readSettlementEnabled(row.metadata);
  });

  const out: Array<{ companyId: string; integrationId: string; receiptId: string }> = [];
  for (const integration of eligible) {
    const companyId = String(integration.company_id || '').trim();
    const integrationId = String(integration.id || '').trim();
    if (!companyId || !integrationId) continue;
    if (!(await isC6SettlementActivated(admin, companyId))) continue;

    const { data: charges, error: chargeError } = await admin
      .from('bank_charges')
      .select('id, finance_receipt_id, company_id, integration_id, provider, status, external_id')
      .eq('company_id', companyId)
      .eq('integration_id', integrationId)
      .eq('provider', 'C6')
      .not('external_id', 'is', null)
      .limit(80);
    if (chargeError) throw new Error(chargeError.message);

    const receiptIds = Array.from(
      new Set(
        (charges || [])
          .map((row) => String(row.finance_receipt_id || '').trim())
          .filter(Boolean),
      ),
    );
    if (!receiptIds.length) continue;

    const { data: receipts, error: receiptError } = await admin
      .from('finance_receipts')
      .select('id, company_id, status, paid_at')
      .eq('company_id', companyId)
      .in('id', receiptIds);
    if (receiptError) throw new Error(receiptError.message);

    const unpaid = new Set(
      (receipts || [])
        .filter((row) => {
          const status = String(row.status || '').toLowerCase();
          return status !== 'pago' && status !== 'paid' && !row.paid_at;
        })
        .map((row) => String(row.id)),
    );

    for (const charge of charges || []) {
      const receiptId = String(charge.finance_receipt_id || '').trim();
      if (!receiptId || !unpaid.has(receiptId)) continue;
      if (!String(charge.external_id || '').trim()) continue;
      const chargeStatus = String(charge.status || '').toUpperCase();
      if (chargeStatus === 'CANCELLED' || chargeStatus === 'CANCELED') continue;
      out.push({ companyId, integrationId, receiptId });
      if (out.length >= limit) return out;
    }
  }
  return out;
}

export async function runC6CommercialSettlementSweep(
  admin: SupabaseClient,
  options?: { settle?: boolean; companyId?: string; limit?: number },
): Promise<{
  active: boolean;
  skipped: boolean;
  reason: string | null;
  startedAt: string;
  finishedAt: string;
  items: C6CommercialSweepItem[];
  planned: number;
}> {
  const startedAt = new Date().toISOString();
  if (C6_BOLEPIX_V2_COMMERCIAL_MODE !== true) {
    return {
      active: false,
      skipped: true,
      reason: 'COMMERCIAL_MODE desligado.',
      startedAt,
      finishedAt: new Date().toISOString(),
      items: [],
      planned: 0,
    };
  }
  if (C6_BOLEPIX_V2_ALLOWLIST_SWEEP_ENABLED !== true) {
    return {
      active: false,
      skipped: true,
      reason: 'Sweep periódico desligado.',
      startedAt,
      finishedAt: new Date().toISOString(),
      items: [],
      planned: 0,
    };
  }

  const plannedRows = await listC6CommercialPendingReceipts(admin, {
    limit: options?.limit,
    companyId: options?.companyId,
  });
  const settle = options?.settle !== false;
  const items: C6CommercialSweepItem[] = [];

  for (const row of plannedRows) {
    try {
      const result = await queryC6InstallmentBoleto(admin, row.companyId, row.receiptId, {
        settle,
        settlementSource: 'sweep',
      });
      const paid = result.settlement?.paid === true;
      const duplicate = result.settlement?.duplicate === true;
      items.push({
        companyId: row.companyId,
        integrationId: row.integrationId,
        receiptId: row.receiptId,
        paid,
        duplicate,
        unchanged: !paid && !duplicate,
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
        unchanged: true,
        message: error instanceof Error ? error.message : 'Falha na conciliação comercial.',
        cashMovementId: null,
      });
    }
  }

  return {
    active: plannedRows.length > 0,
    skipped: plannedRows.length === 0,
    reason: plannedRows.length === 0 ? 'Nenhum recebível comercial pendente.' : null,
    startedAt,
    finishedAt: new Date().toISOString(),
    items,
    planned: plannedRows.length,
  };
}
