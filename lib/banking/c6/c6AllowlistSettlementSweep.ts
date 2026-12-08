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

export type C6AllowlistSweepRun = {
  active: boolean;
  skipped: boolean;
  reason: string | null;
  startedAt: string;
  finishedAt: string;
  items: C6AllowlistSweepItem[];
  plan: C6AllowlistSweepPlan;
};

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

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
      ? 'Sweep liberado para a allowlist de liquidação da S.V Topografia.'
      : 'Sweep preparado e desligado. Não executar em Production sem autorização.',
  };
}

async function claimSweepLock(
  admin: SupabaseClient,
  integrationId: string,
  companyId: string,
): Promise<{ ok: boolean; reason?: string }> {
  const { data, error } = await admin
    .from('bank_integrations')
    .select('id, metadata')
    .eq('id', integrationId)
    .eq('company_id', companyId)
    .eq('provider', 'C6')
    .maybeSingle();
  if (error || !data?.id) return { ok: false, reason: 'Integração C6 não encontrada para o lock.' };
  const base = { ...(asRecord(data.metadata) || {}) };
  const c6 = { ...(asRecord(base.c6) || {}) };
  const sweep = { ...(asRecord(c6.allowlist_sweep) || {}) };
  const runningUntil = Date.parse(String(sweep.running_until || ''));
  if (Number.isFinite(runningUntil) && runningUntil > Date.now()) {
    return { ok: false, reason: 'Sweep allowlist já em execução (lock ativo).' };
  }
  const startedAt = new Date().toISOString();
  sweep.running_until = new Date(Date.now() + 55_000).toISOString();
  sweep.last_started_at = startedAt;
  c6.allowlist_sweep = sweep;
  base.c6 = c6;
  const { data: updated, error: updateError } = await admin
    .from('bank_integrations')
    .update({ metadata: base, updated_at: startedAt })
    .eq('id', integrationId)
    .eq('company_id', companyId)
    .select('id');
  if (updateError || !updated?.length) {
    return { ok: false, reason: 'Não foi possível obter o lock do sweep.' };
  }
  return { ok: true };
}

async function releaseSweepLock(
  admin: SupabaseClient,
  integrationId: string,
  companyId: string,
  summary: {
    finishedAt: string;
    items: C6AllowlistSweepItem[];
    ok: boolean;
  },
): Promise<void> {
  const { data } = await admin
    .from('bank_integrations')
    .select('metadata')
    .eq('id', integrationId)
    .eq('company_id', companyId)
    .eq('provider', 'C6')
    .maybeSingle();
  const base = { ...(asRecord(data?.metadata) || {}) };
  const c6 = { ...(asRecord(base.c6) || {}) };
  const sweep = { ...(asRecord(c6.allowlist_sweep) || {}) };
  delete sweep.running_until;
  sweep.last_finished_at = summary.finishedAt;
  sweep.last_ok = summary.ok;
  sweep.last_item_count = summary.items.length;
  sweep.last_duplicate_count = summary.items.filter((item) => item.duplicate).length;
  sweep.last_paid_count = summary.items.filter((item) => item.paid).length;
  const lastCash = summary.items.find((item) => item.cashMovementId)?.cashMovementId || null;
  if (lastCash) sweep.last_cash_movement_id = lastCash;
  c6.allowlist_sweep = sweep;
  base.c6 = c6;
  await admin
    .from('bank_integrations')
    .update({ metadata: base, updated_at: summary.finishedAt })
    .eq('id', integrationId)
    .eq('company_id', companyId);
}

/** Lê o painel público do sweep a partir do metadata da integração. */
export function readC6AllowlistSweepPanel(metadata: unknown): {
  enabled: boolean;
  intervalMinutes: number;
  lastStartedAt: string | null;
  lastFinishedAt: string | null;
  lastOk: boolean | null;
  lastCashMovementId: string | null;
  running: boolean;
} {
  const sweep = asRecord(asRecord(asRecord(metadata)?.c6)?.allowlist_sweep);
  const runningUntil = Date.parse(String(sweep?.running_until || ''));
  return {
    enabled: C6_BOLEPIX_V2_ALLOWLIST_SWEEP_ENABLED === true,
    intervalMinutes: C6_BOLEPIX_V2_SWEEP_INTERVAL_MINUTES,
    lastStartedAt: sweep?.last_started_at ? String(sweep.last_started_at) : null,
    lastFinishedAt: sweep?.last_finished_at ? String(sweep.last_finished_at) : null,
    lastOk: typeof sweep?.last_ok === 'boolean' ? sweep.last_ok : null,
    lastCashMovementId: sweep?.last_cash_movement_id
      ? String(sweep.last_cash_movement_id)
      : null,
    running: Number.isFinite(runningUntil) && runningUntil > Date.now(),
  };
}

/**
 * Percorre somente receipts liberados na allowlist.
 * Cada item usa a consulta V2/V1 oficial com settlementSource=sweep.
 */
export async function runC6AllowlistSettlementSweep(
  admin: SupabaseClient,
  options?: { settle?: boolean },
): Promise<C6AllowlistSweepRun> {
  const startedAt = new Date().toISOString();
  const plan = planC6AllowlistSettlementSweep(options);
  if (!plan.enabled || !isC6BolepixV2SettlementAllowlistActive()) {
    return {
      active: false,
      skipped: true,
      reason: !plan.enabled
        ? 'C6_BOLEPIX_V2_ALLOWLIST_SWEEP_ENABLED=false'
        : 'Allowlist de liquidação vazia.',
      startedAt,
      finishedAt: new Date().toISOString(),
      items: [],
      plan,
    };
  }

  const primary = C6_BOLEPIX_V2_SETTLEMENT_RELEASED_RECEIPTS[0];
  const lock = await claimSweepLock(admin, primary.integrationId, primary.companyId);
  if (!lock.ok) {
    return {
      active: false,
      skipped: true,
      reason: lock.reason || 'Lock indisponível.',
      startedAt,
      finishedAt: new Date().toISOString(),
      items: [],
      plan,
    };
  }

  const settle = options?.settle !== false;
  const items: C6AllowlistSweepItem[] = [];
  try {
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
  } finally {
    const finishedAt = new Date().toISOString();
    await releaseSweepLock(admin, primary.integrationId, primary.companyId, {
      finishedAt,
      items,
      ok: items.every((item) => !/Falha|Erro/i.test(item.message) || item.paid || item.duplicate),
    });
  }

  return {
    active: true,
    skipped: false,
    reason: null,
    startedAt,
    finishedAt: new Date().toISOString(),
    items,
    plan,
  };
}

/** Plano de recuperação controlada de um único receipt (ex.: contrato 018). */
export function planC6SingleReceiptRecovery(receiptId: string): {
  authorizedInAllowlist: boolean;
  sweepEnabled: boolean;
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
    notes.push('Sweep periódico desligado. Recuperação pontual allowlist permanece disponível.');
  } else {
    notes.push('Sweep periódico habilitado para a allowlist da S.V Topografia.');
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
