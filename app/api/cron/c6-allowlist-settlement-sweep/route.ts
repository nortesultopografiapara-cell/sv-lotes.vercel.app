/**
 * Cron de recuperação C6 (allowlist S.V Topografia).
 * Periódico: C6_BOLEPIX_V2_ALLOWLIST_SWEEP_ENABLED + vercel.json.
 * One-shot: ?oneShotReceiptId=<uuid> com CRON_SECRET — só receipts da allowlist.
 */

import { NextResponse } from 'next/server';
import { createServiceSupabase } from '@/lib/apiSuperAdmin';
import { describeCronAuthFailure, isCronSecretValid } from '@/lib/saasCronAuth';
import {
  C6_BOLEPIX_V2_ALLOWLIST_SWEEP_ENABLED,
  C6_BOLEPIX_V2_SWEEP_INTERVAL_MINUTES,
} from '@/lib/banking/c6/c6BolepixV2OpenApi';
import {
  planC6AllowlistSettlementSweep,
  planC6SingleReceiptRecovery,
  runC6AllowlistSettlementSweep,
  runC6SingleReceiptRecovery,
} from '@/lib/banking/c6/c6AllowlistSettlementSweep';
import { runC6CommercialSettlementSweep } from '@/lib/banking/c6/c6CommercialSettlementSweep';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

async function handle(request: Request) {
  if (!isCronSecretValid(request)) {
    return NextResponse.json(
      { error: 'Unauthorized', detail: describeCronAuthFailure() },
      { status: 401 },
    );
  }

  const url = new URL(request.url);
  const oneShotReceiptId = String(url.searchParams.get('oneShotReceiptId') || '').trim();

  if (oneShotReceiptId) {
    const plan = planC6SingleReceiptRecovery(oneShotReceiptId);
    if (!plan.oneShotExecutable) {
      return NextResponse.json(
        {
          ok: false,
          mode: 'one_shot',
          error: 'Recebível fora da allowlist de liquidação.',
          plan,
        },
        { status: 403 },
      );
    }
    const { client: admin, error } = createServiceSupabase();
    if (!admin) return NextResponse.json({ error }, { status: 500 });
    try {
      const result = await runC6SingleReceiptRecovery(admin, oneShotReceiptId, { settle: true });
      return NextResponse.json({
        ok: result.ok,
        mode: 'one_shot',
        settlementSource: 'sweep',
        periodicSweepEnabled: C6_BOLEPIX_V2_ALLOWLIST_SWEEP_ENABLED,
        plan: result.plan,
        item: result.item
          ? {
              companyId: result.item.companyId,
              receiptId: result.item.receiptId,
              paid: result.item.paid,
              duplicate: result.item.duplicate,
              message: result.item.message,
              cashMovementId: result.item.cashMovementId,
            }
          : null,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Erro na recuperação pontual C6.';
      return NextResponse.json({ error: message, mode: 'one_shot' }, { status: 500 });
    }
  }

  const plan = planC6AllowlistSettlementSweep({ settle: true });
  if (!C6_BOLEPIX_V2_ALLOWLIST_SWEEP_ENABLED) {
    return NextResponse.json({
      ok: true,
      skipped: true,
      mode: 'periodic',
      reason: 'C6_BOLEPIX_V2_ALLOWLIST_SWEEP_ENABLED=false',
      intervalMinutes: C6_BOLEPIX_V2_SWEEP_INTERVAL_MINUTES,
      plan,
    });
  }

  const { client: admin, error } = createServiceSupabase();
  if (!admin) return NextResponse.json({ error }, { status: 500 });

  try {
    const result = await runC6AllowlistSettlementSweep(admin, { settle: true });
    const commercial = await runC6CommercialSettlementSweep(admin, { settle: true });
    return NextResponse.json({
      ok: true,
      mode: 'periodic',
      scheduler: 'vercel_cron',
      skipped: result.skipped && commercial.skipped,
      reason: result.reason,
      active: result.active || commercial.active,
      startedAt: result.startedAt,
      finishedAt: commercial.finishedAt || result.finishedAt,
      intervalMinutes: C6_BOLEPIX_V2_SWEEP_INTERVAL_MINUTES,
      allowlist: {
        skipped: result.skipped,
        reason: result.reason,
        items: result.items.map((item) => ({
          companyId: item.companyId,
          receiptId: item.receiptId,
          paid: item.paid,
          duplicate: item.duplicate,
          message: item.message,
          cashMovementId: item.cashMovementId,
        })),
      },
      commercial: {
        skipped: commercial.skipped,
        reason: commercial.reason,
        planned: commercial.planned,
        items: commercial.items.map((item) => ({
          companyId: item.companyId,
          receiptId: item.receiptId,
          paid: item.paid,
          duplicate: item.duplicate,
          unchanged: item.unchanged,
          message: item.message,
          cashMovementId: item.cashMovementId,
        })),
      },
      items: result.items.map((item) => ({
        companyId: item.companyId,
        receiptId: item.receiptId,
        paid: item.paid,
        duplicate: item.duplicate,
        message: item.message,
        cashMovementId: item.cashMovementId,
      })),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Erro no sweep C6.';
    return NextResponse.json({ error: message, mode: 'periodic' }, { status: 500 });
  }
}

export async function GET(request: Request) {
  return handle(request);
}

export async function POST(request: Request) {
  return handle(request);
}
