/**
 * Gate de cada assinatura de nova versão de contrato assinado.
 * Antes de registrar qualquer assinatura (inclusive a última), confere que a
 * alteração aguarda assinaturas por este processo, que o conteúdo é o gerado
 * e, no banco, que o financeiro ainda corresponde ao plano.
 * Contratos que não são versão de alteração passam sem consulta adicional.
 */

import { createHash } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { SaleContractSignatureError } from '@/lib/saleContractSignatureErrors';

export async function assertContractRevisionVersionReadyToSign(
  admin: SupabaseClient,
  signature: { id?: string | null; contract_id: string },
): Promise<void> {
  const contractId = String(signature.contract_id || '').trim();
  if (!contractId) return;
  const { data, error } = await admin
    .from('sale_contract_revisions')
    .select('id, status, signature_id, new_html_hash')
    .eq('new_contract_id', contractId)
    .maybeSingle();
  if (error) {
    if (/does not exist|schema cache|Could not find the table/i.test(error.message)) return;
    throw new SaleContractSignatureError(
      'Não foi possível conferir a versão do contrato. A assinatura foi bloqueada por segurança.',
    );
  }
  if (!data) return;

  const row = data as { id: string; status: string; signature_id: string | null; new_html_hash: string | null };
  if (row.status === 'CANCELLED') {
    throw new SaleContractSignatureError(
      'Esta nova versão do contrato foi cancelada e não pode mais ser assinada. O contrato assinado anterior continua vigente.',
    );
  }
  if (row.status !== 'AWAITING_SIGNATURE') {
    throw new SaleContractSignatureError('Esta versão do contrato não está disponível para assinatura.');
  }
  if (!row.signature_id || row.signature_id !== String(signature.id || '')) {
    throw new SaleContractSignatureError(
      'Este link não corresponde ao envio vigente desta nova versão do contrato.',
    );
  }

  const { data: contract } = await admin
    .from('contracts')
    .select('generated_html')
    .eq('id', contractId)
    .maybeSingle();
  const html = String((contract as { generated_html?: string | null } | null)?.generated_html || '');
  const hash = createHash('sha256').update(html, 'utf8').digest('hex');
  if (!html || !row.new_html_hash || hash !== row.new_html_hash) {
    throw new SaleContractSignatureError(
      'O conteúdo desta nova versão não confere com o documento gerado. A assinatura foi bloqueada.',
    );
  }

  const { data: check, error: checkErr } = await admin.rpc('check_sale_contract_revision', {
    p_revision_id: row.id,
  });
  if (checkErr) {
    throw new SaleContractSignatureError(
      'Não foi possível conferir a situação financeira da venda. A assinatura foi bloqueada por segurança.',
    );
  }
  const res = (check || {}) as { ok?: boolean; message?: string };
  if (res.ok !== true) {
    throw new SaleContractSignatureError(
      `A situação da venda mudou depois da geração desta nova versão (${String(res.message || 'divergência')}). A assinatura foi bloqueada; a empresa precisa cancelar a alteração e editar a venda novamente.`,
    );
  }
}
