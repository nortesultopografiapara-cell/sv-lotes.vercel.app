/**
 * Gate de cada assinatura do aditivo de vencimentos.
 * Antes de registrar qualquer assinatura (inclusive a última), confere o
 * conteúdo congelado e, no banco, se o financeiro ainda corresponde ao plano.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { SaleContractSignatureError } from '@/lib/saleContractSignatureErrors';
import { hashTerminationDocumentHtml } from '@/lib/termination-documents/hash';

export const DUE_DATE_AMENDMENT_SIGN_BLOCKED_ERROR = 'DueDateAmendmentSignatureBlockedError';

/** Recusa de negócio do aditivo (não é falha de gravação). */
export class DueDateAmendmentSignatureBlockedError extends SaleContractSignatureError {
  constructor(message: string) {
    super(message);
    this.name = DUE_DATE_AMENDMENT_SIGN_BLOCKED_ERROR;
  }
}

export async function assertDueDateAmendmentReadyToSign(
  admin: SupabaseClient,
  signature: { id?: string | null; contract_id: string },
): Promise<void> {
  const signatureId = String(signature.id || '').trim();
  if (!signatureId) {
    throw new SaleContractSignatureError('Aditivo não encontrado para este link.');
  }
  const { data, error } = await admin
    .from('sale_due_date_amendments')
    .select('id, status, contract_id, html_snapshot, content_hash')
    .eq('signature_id', signatureId)
    .maybeSingle();
  if (error || !data) {
    throw new SaleContractSignatureError('Aditivo não encontrado para este link.');
  }
  const row = data as {
    id: string;
    status: string;
    contract_id: string;
    html_snapshot: string | null;
    content_hash: string | null;
  };
  if (row.contract_id !== signature.contract_id) {
    throw new DueDateAmendmentSignatureBlockedError('Este link não corresponde ao contrato do aditivo.');
  }
  if (row.status === 'CANCELLED') {
    throw new DueDateAmendmentSignatureBlockedError('Este aditivo foi cancelado e não pode mais ser assinado.');
  }
  if (row.status === 'EXPIRED') {
    throw new DueDateAmendmentSignatureBlockedError('O prazo de assinatura deste aditivo expirou.');
  }
  if (row.status !== 'AWAITING_SIGNATURE') {
    throw new DueDateAmendmentSignatureBlockedError('Este aditivo não está disponível para assinatura.');
  }
  const html = String(row.html_snapshot || '');
  if (!html || !row.content_hash || hashTerminationDocumentHtml(html) !== row.content_hash) {
    throw new DueDateAmendmentSignatureBlockedError(
      'O conteúdo do aditivo não confere com o documento gerado. A assinatura foi bloqueada.',
    );
  }

  const { data: check, error: checkErr } = await admin.rpc('check_sale_due_date_amendment', {
    p_amendment_id: row.id,
  });
  if (checkErr) {
    throw new SaleContractSignatureError(
      'Não foi possível conferir a situação financeira da venda. A assinatura foi bloqueada por segurança.',
    );
  }
  const res = (check || {}) as { ok?: boolean; message?: string };
  if (res.ok !== true) {
    throw new DueDateAmendmentSignatureBlockedError(
      `A situação da venda mudou depois da geração deste aditivo (${String(res.message || 'divergência')}). A assinatura foi bloqueada; a empresa precisa gerar um novo aditivo.`,
    );
  }
}
