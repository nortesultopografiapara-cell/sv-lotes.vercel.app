import { NextResponse } from 'next/server';
import {
  authorizeContractRevisionApi,
  contractRevisionErrorResponse,
  loadSaleRevisionOrThrow,
} from '@/lib/saleContractRevision/apiAuth';
import {
  cancelContractRevision,
  ContractRevisionError,
  createContractRevision,
  generateContractRevisionVersion,
  getContractRevisionView,
  previewContractRevision,
  retryApplyContractRevision,
} from '@/lib/saleContractRevision/service';
import {
  CONTRACT_REVISION_MESSAGES,
  isContractRevisionFeatureEnabled,
} from '@/lib/saleContractRevision/types';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

type Body = {
  action?: string;
  revisionId?: string;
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
    const auth = await authorizeContractRevisionApi(request, saleId, { write: false });
    if ('error' in auth) return auth.error;
    const view = await getContractRevisionView(auth.admin, { saleId, companyId: auth.companyId });
    return NextResponse.json({ success: true, canWrite: auth.canWrite, ...view });
  } catch (err) {
    return contractRevisionErrorResponse(err, 'Erro ao carregar a alteração contratual.');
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
    const auth = await authorizeContractRevisionApi(request, saleId, { write: true });
    if ('error' in auth) return auth.error;
    const base = { companyId: auth.companyId, operatorUserId: auth.userId };

    if (action === 'preview' || action === 'create') {
      if (!isContractRevisionFeatureEnabled()) {
        throw new ContractRevisionError(CONTRACT_REVISION_MESSAGES.feature_disabled, 'FEATURE_DISABLED', 403);
      }
      const newFirstDueDate = String(body.newFirstDueDate || '').trim();
      if (action === 'preview') {
        const plan = await previewContractRevision(auth.admin, {
          saleId,
          companyId: auth.companyId,
          newFirstDueDate,
        });
        return NextResponse.json({ success: true, plan });
      }
      const row = await createContractRevision(auth.admin, {
        saleId,
        ...base,
        newFirstDueDate,
        reason: body.reason ?? null,
        idempotencyKey: body.idempotencyKey ?? null,
      });
      const view = await getContractRevisionView(auth.admin, { saleId, companyId: auth.companyId });
      return NextResponse.json({
        success: true,
        revisionId: row.id,
        sourceContractId: row.source_contract_id,
        canWrite: auth.canWrite,
        ...view,
      });
    }

    const revisionId = String(body.revisionId || '').trim();
    if (!revisionId) {
      return NextResponse.json({ success: false, error: 'revisionId obrigatório.' }, { status: 400 });
    }
    await loadSaleRevisionOrThrow(auth.admin, saleId, revisionId, auth.companyId);

    let message: string | null = null;
    let newContractId: string | null = null;
    if (action === 'generate') {
      const generated = await generateContractRevisionVersion(auth.admin, {
        revisionId,
        companyId: auth.companyId,
        actorUserId: auth.userId,
        session: {
          contractTenantId: auth.companyId,
          activeTenantId: auth.companyId,
          callerRole: auth.callerRole,
        },
      });
      newContractId = generated.newContractId;
    } else if (action === 'cancel') {
      await cancelContractRevision(auth.admin, {
        revisionId,
        ...base,
        reason: body.cancelReason ?? null,
      });
    } else if (action === 'retry-apply') {
      const outcome = await retryApplyContractRevision(auth.admin, { revisionId, ...base });
      message = outcome.message;
    } else {
      return NextResponse.json({ success: false, error: 'Ação inválida.' }, { status: 400 });
    }
    const view = await getContractRevisionView(auth.admin, { saleId, companyId: auth.companyId });
    return NextResponse.json({ success: true, message, newContractId, canWrite: auth.canWrite, ...view });
  } catch (err) {
    return contractRevisionErrorResponse(err, 'Erro ao processar a alteração contratual.');
  }
}
