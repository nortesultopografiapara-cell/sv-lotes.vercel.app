import { NextResponse } from 'next/server';
import {
  authorizeDueDateAmendmentApi,
  dueDateAmendmentErrorResponse,
  loadSaleAmendmentOrThrow,
} from '@/lib/saleDueDateAmendment/apiAuth';
import {
  cancelDueDateAmendment,
  createDueDateAmendment,
  DueDateAmendmentError,
  generateDueDateAmendmentDocument,
  getDueDateAmendmentView,
  previewDueDateAmendment,
  retryApplyDueDateAmendment,
  sendDueDateAmendmentForSignature,
} from '@/lib/saleDueDateAmendment/service';
import { DUE_DATE_AMENDMENT_MESSAGES, isDueDateAmendmentFeatureEnabled } from '@/lib/saleDueDateAmendment/types';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

type Body = {
  action?: string;
  amendmentId?: string;
  newFirstDueDate?: string;
  reason?: string;
  cancelReason?: string;
  idempotencyKey?: string;
};

async function readSaleId(params: Promise<{ saleId: string }>): Promise<string> {
  const { saleId } = await params;
  return String(saleId || '').trim();
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ saleId: string }> },
) {
  try {
    const saleId = await readSaleId(params);
    if (!saleId) {
      return NextResponse.json({ success: false, error: 'saleId obrigatório.' }, { status: 400 });
    }
    const auth = await authorizeDueDateAmendmentApi(request, saleId, { write: false });
    if ('error' in auth) return auth.error;
    const view = await getDueDateAmendmentView(auth.admin, { saleId, companyId: auth.companyId });
    return NextResponse.json({ success: true, canWrite: auth.canWrite, ...view });
  } catch (err) {
    return dueDateAmendmentErrorResponse(err, 'Erro ao carregar o aditivo de vencimentos.');
  }
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ saleId: string }> },
) {
  try {
    const saleId = await readSaleId(params);
    if (!saleId) {
      return NextResponse.json({ success: false, error: 'saleId obrigatório.' }, { status: 400 });
    }
    let body: Body = {};
    try {
      body = (await request.json()) as Body;
    } catch {
      body = {};
    }
    const action = String(body.action || '').trim();
    const auth = await authorizeDueDateAmendmentApi(request, saleId, { write: true });
    if ('error' in auth) return auth.error;
    const base = { companyId: auth.companyId, operatorUserId: auth.userId };

    if (action === 'preview' || action === 'create') {
      if (!isDueDateAmendmentFeatureEnabled()) {
        throw new DueDateAmendmentError(DUE_DATE_AMENDMENT_MESSAGES.feature_disabled, 'feature_disabled', 403);
      }
      const newFirstDueDate = String(body.newFirstDueDate || '').trim();
      if (action === 'preview') {
        const preview = await previewDueDateAmendment(auth.admin, {
          saleId,
          companyId: auth.companyId,
          newFirstDueDate,
          reason: body.reason ?? null,
        });
        return NextResponse.json({ success: true, ...preview });
      }
      const row = await createDueDateAmendment(auth.admin, {
        saleId,
        ...base,
        newFirstDueDate,
        reason: String(body.reason || ''),
        idempotencyKey: body.idempotencyKey ?? null,
      });
      const view = await getDueDateAmendmentView(auth.admin, { saleId, companyId: auth.companyId });
      return NextResponse.json({ success: true, amendmentId: row.id, ...view });
    }

    const amendmentId = String(body.amendmentId || '').trim();
    if (!amendmentId) {
      return NextResponse.json({ success: false, error: 'amendmentId obrigatório.' }, { status: 400 });
    }
    await loadSaleAmendmentOrThrow(auth.admin, saleId, amendmentId, auth.companyId);

    let message: string | null = null;
    if (action === 'generate') {
      await generateDueDateAmendmentDocument(auth.admin, { amendmentId, companyId: auth.companyId });
    } else if (action === 'send') {
      await sendDueDateAmendmentForSignature(auth.admin, { amendmentId, ...base });
    } else if (action === 'cancel') {
      await cancelDueDateAmendment(auth.admin, {
        amendmentId,
        ...base,
        reason: String(body.cancelReason || ''),
      });
    } else if (action === 'retry-apply') {
      const outcome = await retryApplyDueDateAmendment(auth.admin, { amendmentId, ...base });
      message = outcome.message;
    } else {
      return NextResponse.json({ success: false, error: 'Ação inválida.' }, { status: 400 });
    }
    const view = await getDueDateAmendmentView(auth.admin, { saleId, companyId: auth.companyId });
    return NextResponse.json({ success: true, message, canWrite: auth.canWrite, ...view });
  } catch (err) {
    return dueDateAmendmentErrorResponse(err, 'Erro ao processar o aditivo de vencimentos.');
  }
}
