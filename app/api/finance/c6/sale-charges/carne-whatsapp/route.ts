import { NextResponse } from 'next/server';
import { authorizeBankingRoute } from '@/lib/banking/bankingRouteGuard';
import { listC6ChargesForInstallments } from '@/lib/banking/c6/c6ChargeList';
import { buildC6CarneWhatsAppShareUrl } from '@/lib/banking/c6/c6SaleCarneShare';
import { C6_CARNE_EMPTY_MESSAGE } from '@/lib/banking/c6/c6SaleCarneDocument';
import { resolveSaleChargesProvider } from '@/lib/finance/saleChargesProvider';
import {
  getSaleChargesSummary,
  loadSaleScopedInstallments,
} from '@/lib/finance/saleChargesService';
import { chargeHasOfficialBoletoLine } from '@/lib/finance/saleChargesShared';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Monta URL WhatsApp com dados oficiais já gravados. Não emite boleto. */
export async function POST(request: Request) {
  const auth = await authorizeBankingRoute(request);
  if ('error' in auth) return auth.error;

  try {
    const body = (await request.json().catch(() => ({}))) as { saleId?: string; phone?: string };
    const saleId = String(body.saleId || '').trim();
    const phone = String(body.phone || '').trim();
    if (!saleId) return NextResponse.json({ error: 'saleId obrigatório.' }, { status: 400 });
    if (!phone) return NextResponse.json({ error: 'Telefone WhatsApp obrigatório.' }, { status: 400 });

    const provider = await resolveSaleChargesProvider(auth.admin, auth.tenantId, saleId);
    if (provider.provider !== 'C6') {
      return NextResponse.json({ error: 'Esta venda não usa o Banco C6.' }, { status: 409 });
    }

    const summary = await getSaleChargesSummary(auth.admin, auth.tenantId, saleId);
    const installments = await loadSaleScopedInstallments(auth.admin, auth.tenantId, saleId);
    const charges = await listC6ChargesForInstallments(
      auth.admin,
      auth.tenantId,
      installments.map((row) => String(row.id)),
    );
    const printable = charges.filter(
      (charge) =>
        chargeHasOfficialBoletoLine(charge) && String(charge.asaasPaymentId || '').trim().length > 0,
    );
    if (!printable.length) {
      return NextResponse.json({ error: C6_CARNE_EMPTY_MESSAGE }, { status: 409 });
    }

    const share = buildC6CarneWhatsAppShareUrl({
      phone,
      summary,
      charges: printable,
      incomplete: printable.length < Math.max(1, summary.totalInstallments || printable.length),
    });
    if (!share.ok) return NextResponse.json({ error: share.error }, { status: 422 });
    return NextResponse.json({
      ok: true,
      url: share.url,
      incomplete: printable.length < Math.max(1, summary.totalInstallments || printable.length),
      notice: 'Carnê SV LOTES com dados bancários oficiais. Não é o PDF do aplicativo C6.',
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Falha ao montar o WhatsApp do carnê C6.';
    console.error('[finance/c6/sale-charges/carne-whatsapp]', message);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
