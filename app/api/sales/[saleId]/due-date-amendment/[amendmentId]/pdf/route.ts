import { NextResponse } from 'next/server';
import {
  authorizeDueDateAmendmentApi,
  dueDateAmendmentErrorResponse,
  loadSaleAmendmentOrThrow,
} from '@/lib/saleDueDateAmendment/apiAuth';
import { loadDueDateAmendmentPdf } from '@/lib/saleDueDateAmendment/service';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export async function GET(
  request: Request,
  { params }: { params: Promise<{ saleId: string; amendmentId: string }> },
) {
  try {
    const resolved = await params;
    const saleId = String(resolved.saleId || '').trim();
    const amendmentId = String(resolved.amendmentId || '').trim();
    if (!saleId || !amendmentId) {
      return NextResponse.json({ success: false, error: 'Parâmetros obrigatórios.' }, { status: 400 });
    }
    const auth = await authorizeDueDateAmendmentApi(request, saleId, { write: false });
    if ('error' in auth) return auth.error;
    await loadSaleAmendmentOrThrow(auth.admin, saleId, amendmentId, auth.companyId);

    const url = new URL(request.url);
    const variant = url.searchParams.get('variant') === 'signed' ? 'signed' : 'original';
    const { pdf, fileName } = await loadDueDateAmendmentPdf(auth.admin, {
      amendmentId,
      companyId: auth.companyId,
      variant,
    });
    const disposition = url.searchParams.get('download') === '1' ? 'attachment' : 'inline';
    return new NextResponse(Buffer.from(pdf), {
      status: 200,
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `${disposition}; filename="${fileName.replace(/"/g, '')}"`,
        'Cache-Control': 'private, no-store',
      },
    });
  } catch (err) {
    return dueDateAmendmentErrorResponse(err, 'Erro ao carregar o PDF do aditivo.');
  }
}
