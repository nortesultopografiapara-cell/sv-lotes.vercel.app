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
import { DueDateAmendmentError, loadAmendmentOrThrow, type DueDateAmendmentRow } from './service';

export type DueDateAmendmentApiAuth = {
  admin: SupabaseClient;
  userId: string;
  companyId: string;
  canWrite: boolean;
};

/** Leitura: acesso à venda (mesma empresa). Escrita: também administrador da empresa. */
export async function authorizeDueDateAmendmentApi(
  request: Request,
  saleId: string,
  opts: { write: boolean },
): Promise<DueDateAmendmentApiAuth | { error: NextResponse }> {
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
  const canWrite = isPartnerPanelAdmin(profile?.role ?? null);
  if (opts.write && !canWrite) {
    return {
      error: NextResponse.json(
        { success: false, error: 'Somente administradores da empresa podem operar aditivos de vencimentos.' },
        { status: 403 },
      ),
    };
  }
  return { admin, userId: user.id, companyId: ctx.companyId, canWrite };
}

export async function loadSaleAmendmentOrThrow(
  admin: SupabaseClient,
  saleId: string,
  amendmentId: string,
  companyId: string,
): Promise<DueDateAmendmentRow> {
  const row = await loadAmendmentOrThrow(admin, amendmentId, companyId);
  if (row.sale_id !== saleId) {
    throw new DueDateAmendmentError('Aditivo não encontrado para esta venda.', 'NOT_FOUND', 404);
  }
  return row;
}

export function dueDateAmendmentErrorResponse(err: unknown, fallback: string): NextResponse {
  if (err instanceof DueDateAmendmentError) {
    return NextResponse.json(
      { success: false, error: err.message, code: err.code },
      { status: err.status },
    );
  }
  if (err instanceof SaleContractSignatureError) {
    return NextResponse.json({ success: false, error: err.message }, { status: 400 });
  }
  if (err instanceof SaleDocumentError) {
    return NextResponse.json({ success: false, error: err.message }, { status: err.status });
  }
  console.error('[due-date-amendment]', err);
  return NextResponse.json({ success: false, error: fallback }, { status: 500 });
}
