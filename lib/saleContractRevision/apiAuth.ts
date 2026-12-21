import { NextResponse } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';
import { isPartnerPanelAdmin } from '@/lib/partnerPanelAdmin';
import { assertSaleDocumentSaleAccess, SaleDocumentError } from '@/lib/saleDocumentService';
import { SaleContractSignatureError } from '@/lib/saleContractSignatureErrors';
import {
  createAdminSupabase,
  getRequestAuthUser,
  resolveCallerProfile,
} from '@/lib/supabase/server';
import { ContractRevisionError, loadRevisionOrThrow, type ContractRevisionRow } from './service';

export type ContractRevisionApiAuth = {
  admin: SupabaseClient;
  userId: string;
  companyId: string;
  callerRole: string;
  canWrite: boolean;
};

/** Leitura: acesso à venda (mesma empresa). Escrita: também administrador da empresa. */
export async function authorizeContractRevisionApi(
  request: Request,
  saleId: string,
  opts: { write: boolean },
): Promise<ContractRevisionApiAuth | { error: NextResponse }> {
  const { user, configError } = await getRequestAuthUser(request);
  if (configError || !user) {
    return {
      error: NextResponse.json(
        { success: false, error: configError || 'Não autenticado' },
        { status: 401 },
      ),
    };
  }
  const { client: admin, configError: adminError } = createAdminSupabase();
  if (!admin || adminError) {
    return {
      error: NextResponse.json(
        { success: false, error: adminError || 'Supabase não configurado' },
        { status: 503 },
      ),
    };
  }
  const ctx = await assertSaleDocumentSaleAccess(admin, saleId, user.id);
  const profile = await resolveCallerProfile(admin, user.id);
  const callerRole = String(profile?.role || '').toUpperCase();
  const canWrite = isPartnerPanelAdmin(profile?.role ?? null);
  if (opts.write && !canWrite) {
    return {
      error: NextResponse.json(
        { success: false, error: 'Somente administradores da empresa podem alterar vencimentos de contrato assinado.' },
        { status: 403 },
      ),
    };
  }
  return { admin, userId: user.id, companyId: ctx.companyId, callerRole, canWrite };
}

export async function loadSaleRevisionOrThrow(
  admin: SupabaseClient,
  saleId: string,
  revisionId: string,
  companyId: string,
): Promise<ContractRevisionRow> {
  const row = await loadRevisionOrThrow(admin, revisionId, companyId);
  if (row.sale_id !== saleId) {
    throw new ContractRevisionError('Alteração contratual não encontrada para esta venda.', 'NOT_FOUND', 404);
  }
  return row;
}

export function contractRevisionErrorResponse(err: unknown, fallback: string): NextResponse {
  if (err instanceof ContractRevisionError) {
    return NextResponse.json(
      {
        success: false,
        error: err.message,
        code: err.code,
        ...(err.detail ? { detail: err.detail } : {}),
      },
      { status: err.status },
    );
  }
  if (err instanceof SaleContractSignatureError) {
    return NextResponse.json({ success: false, error: err.message }, { status: 400 });
  }
  if (err instanceof SaleDocumentError) {
    return NextResponse.json({ success: false, error: err.message }, { status: err.status });
  }
  console.error('[contract-revision]', err);
  return NextResponse.json({ success: false, error: fallback }, { status: 500 });
}
