/**
 * Cópia imutável do PDF assinado do contrato de origem de uma alteração.
 *
 * O PDF assinado padrão é remontado e regravado no mesmo caminho a cada
 * visualização. Antes de gerar a nova versão, os bytes do PDF assinado do
 * contrato de origem são gravados num caminho nomeado pelo próprio SHA-256,
 * sem sobrescrita, e o hash fica registrado na alteração. Depois da
 * substituição, o contrato anterior é sempre entregue a partir dessa cópia,
 * com conferência do hash.
 */

import { createHash } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  buildSignedSaleContractStoragePath,
  getSaleContractBucket,
} from '@/lib/saleContractStorage';

export type ArchivedSignedPdf = {
  path: string;
  sha256: string;
  size: number;
  origin: 'stored_signed_pdf' | 'rendered_signed_pdf';
};

export class SignedPdfArchiveError extends Error {
  code: string;

  constructor(message: string, code: string) {
    super(message);
    this.name = 'SignedPdfArchiveError';
    this.code = code;
  }
}

function str(value: unknown): string {
  return String(value ?? '').trim();
}

export function sha256Bytes(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function isPdf(bytes: Uint8Array | null | undefined): bytes is Uint8Array {
  return Boolean(bytes && bytes.byteLength > 100 && Buffer.from(bytes.subarray(0, 5)).toString('latin1') === '%PDF-');
}

export function buildArchivedSignedPdfPath(tenantId: string, contractId: string, sha256: string): string {
  return `contracts/sale-signed-archive/${tenantId}/${contractId}/${sha256}.pdf`;
}

async function downloadBytes(admin: SupabaseClient, bucket: string, path: string): Promise<Uint8Array | null> {
  const { data, error } = await admin.storage.from(bucket).download(path);
  if (error || !data) return null;
  return new Uint8Array(await data.arrayBuffer());
}

/** Lê o PDF assinado do contrato (arquivo gravado; se ausente, monta pelo fluxo padrão) e grava a cópia imutável. */
export async function archiveSignedContractPdf(
  admin: SupabaseClient,
  contract: Record<string, unknown>,
): Promise<ArchivedSignedPdf> {
  const contractId = str(contract.id);
  const tenantId = str(contract.tenant_id || contract.company_id);
  if (!contractId || !tenantId) {
    throw new SignedPdfArchiveError('Contrato sem identificação de empresa.', 'ARCHIVE_INVALID');
  }
  const bucket = getSaleContractBucket();

  let origin: ArchivedSignedPdf['origin'] = 'stored_signed_pdf';
  let bytes = await downloadBytes(
    admin,
    bucket,
    buildSignedSaleContractStoragePath(tenantId, str(contract.contract_number), contract.version),
  );
  if (!isPdf(bytes)) {
    origin = 'rendered_signed_pdf';
    const { loadSignedSaleContractArtifact } = await import('@/lib/saleContractSignedArtifact');
    const artifact = await loadSignedSaleContractArtifact(admin, contractId, contract);
    bytes = artifact?.bytes || null;
  }
  if (!isPdf(bytes)) {
    throw new SignedPdfArchiveError(
      'Não foi possível obter o PDF assinado do contrato de origem para arquivamento.',
      'ARCHIVE_SOURCE_MISSING',
    );
  }

  const sha256 = sha256Bytes(bytes);
  const path = buildArchivedSignedPdfPath(tenantId, contractId, sha256);
  const { error } = await admin.storage.from(bucket).upload(path, Buffer.from(bytes), {
    contentType: 'application/pdf',
    upsert: false,
    cacheControl: '31536000',
  });
  if (error) {
    const existing = await downloadBytes(admin, bucket, path);
    if (!existing || sha256Bytes(existing) !== sha256) {
      throw new SignedPdfArchiveError(
        `Falha ao arquivar o PDF assinado do contrato de origem: ${error.message}`,
        'ARCHIVE_UPLOAD_FAILED',
      );
    }
  }
  return { path, sha256, size: bytes.byteLength, origin };
}

/**
 * Contrato substituído por alteração efetivada: devolve exatamente a cópia
 * arquivada, conferindo o hash. Null quando não há cópia arquivada.
 */
export async function loadArchivedSignedContractPdf(
  admin: SupabaseClient,
  contract: Record<string, unknown>,
): Promise<{ bytes: Uint8Array; sha256: string } | null> {
  const contractId = str(contract.id);
  if (!contractId) return null;
  let status = str(contract.status).toLowerCase();
  if (!status) {
    const { data } = await admin.from('contracts').select('status').eq('id', contractId).maybeSingle();
    status = str((data as { status?: unknown } | null)?.status).toLowerCase();
  }
  if (status !== 'superseded') return null;

  const { data, error } = await admin
    .from('sale_contract_revisions')
    .select('source_signed_pdf_path, source_signed_pdf_sha256')
    .eq('source_contract_id', contractId)
    .eq('status', 'APPLIED')
    .not('source_signed_pdf_sha256', 'is', null)
    .order('applied_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error || !data) return null;
  const row = data as { source_signed_pdf_path?: string | null; source_signed_pdf_sha256?: string | null };
  const path = str(row.source_signed_pdf_path);
  const expected = str(row.source_signed_pdf_sha256).toLowerCase();
  if (!path || !expected) return null;

  // Cópias gravadas pela versão nova ficam no bucket privado ({empresa}/contracts/signed-final/...).
  const bytes = await downloadBytes(admin, path.startsWith('contracts/') ? getSaleContractBucket() : 'sale-documents', path);
  if (!bytes) {
    throw new SignedPdfArchiveError('O PDF assinado arquivado deste contrato não foi encontrado.', 'ARCHIVE_MISSING');
  }
  const actual = sha256Bytes(bytes);
  if (actual !== expected) {
    throw new SignedPdfArchiveError(
      'O PDF assinado arquivado deste contrato não confere com o hash registrado. O arquivo não foi entregue.',
      'ARCHIVE_HASH_MISMATCH',
    );
  }
  return { bytes, sha256: actual };
}
