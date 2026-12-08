/**
 * Recuperação pontual allowlist (conciliação automática controlada).
 * Autenticação de sessão administrativa da empresa.
 * Não habilita sweep periódico global.
 */

import { NextResponse } from 'next/server';
import { authorizeTenantBilling } from '@/lib/tenantBillingAuth';
import {
  planC6SingleReceiptRecovery,
  runC6SingleReceiptRecovery,
} from '@/lib/banking/c6/c6AllowlistSettlementSweep';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export async function POST(request: Request) {
  const auth = await authorizeTenantBilling(request);
  if ('error' in auth) return auth.error;

  const body = (await request.json().catch(() => ({}))) as { installmentId?: string };
  const installmentId = String(body.installmentId || '').trim();
  if (!installmentId) {
    return NextResponse.json({ error: 'installmentId obrigatório.' }, { status: 400 });
  }

  const plan = planC6SingleReceiptRecovery(installmentId);
  if (!plan.oneShotExecutable || !plan.companyId) {
    return NextResponse.json(
      { error: 'Recebível fora da allowlist de liquidação.', plan },
      { status: 403 },
    );
  }
  if (plan.companyId !== auth.tenantId) {
    return NextResponse.json(
      { error: 'Recebível não pertence à empresa autenticada.' },
      { status: 403 },
    );
  }

  try {
    const result = await runC6SingleReceiptRecovery(auth.admin, installmentId, { settle: true });
    return NextResponse.json({
      ok: result.ok,
      mode: 'one_shot_allowlist',
      settlementSource: 'sweep',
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
  } catch (error) {
    return NextResponse.json(
      {
        error: error instanceof Error ? error.message : 'Falha na recuperação allowlist.',
      },
      { status: 500 },
    );
  }
}
