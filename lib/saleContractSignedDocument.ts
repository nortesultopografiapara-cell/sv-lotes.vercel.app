/**
 * Documento contratual assinado — conteúdo congelado no envio e PDF definitivo imutável.
 *
 * Envio: o HTML apresentado aos signatários é gravado em caminho exclusivo e o SHA-256 é
 * registrado em `contract_signature_documents` (um por processo de assinatura).
 * Conclusão: depois das assinaturas exigidas, o PDF é gerado uma única vez, gravado sem upsert
 * em caminho exclusivo por empresa/contrato/versão/processo, e registrado com SHA-256 em
 * `contract_signed_artifacts`. A reserva (`GENERATING` + claim_token) impede duas conclusões
 * simultâneas. O contrato só passa a `assinado` depois do registro confirmado.
 * Processos legados (sem documento congelado) não ganham PDF retroativo em consultas de status.
 */

import { createHash, randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { SALE_DOCUMENTS_STORAGE_BUCKET } from '@/lib/saleDocuments';
import { SaleContractSignatureError } from '@/lib/saleContractSignatureErrors';
import { isTerminationSaleSignature } from '@/lib/saleContractSignatureDocumentType';

export const SIGNATURE_DOCUMENTS_TABLE = 'contract_signature_documents';
export const SIGNED_ARTIFACTS_TABLE = 'contract_signed_artifacts';
/** Reserva abandonada (processo interrompido) pode ser retomada depois deste prazo. */
export const COMPLETION_CLAIM_STALE_MS = 10 * 60 * 1000;

export type SignatureDocumentRow = {
  id: string;
  company_id: string;
  contract_id: string;
  signature_id: string;
  contract_version: number | null;
  contract_number: string | null;
  html_sha256: string;
  html_storage_path: string;
  html_size: number | null;
  frozen_at: string;
};

export type SignedArtifactRow = {
  id: string;
  company_id: string;
  contract_id: string;
  signature_id: string;
  document_id: string | null;
  status: 'GENERATING' | 'COMPLETED' | 'FAILED';
  claim_token: string | null;
  claimed_at: string | null;
  attempts: number | null;
  pdf_storage_bucket: string | null;
  pdf_storage_path: string | null;
  pdf_sha256: string | null;
  pdf_size: number | null;
  html_sha256: string | null;
  content_frozen: boolean | null;
  completed_at: string | null;
  last_error: string | null;
};

export function sha256Hex(data: string | Uint8Array): string {
  const hash = createHash('sha256');
  if (typeof data === 'string') hash.update(data, 'utf8');
  else hash.update(data);
  return hash.digest('hex');
}

function safeSegment(value: unknown, fallback: string): string {
  const s = String(value ?? '').trim().replace(/[^\w-]+/g, '_');
  return s || fallback;
}

function versionSegment(version: unknown): string {
  const v = Number(version);
  return Number.isInteger(v) && v > 0 ? `v${v}` : 'v1';
}

/**
 * Bucket privado, com pastas por empresa (primeiro segmento = tenant, como nas policies de
 * sale-documents). Nunca o bucket público company-assets.
 */
export const SIGNED_DOCUMENTS_BUCKET = SALE_DOCUMENTS_STORAGE_BUCKET;

/** HTML apresentado aos signatários: um arquivo por processo de assinatura. */
export function buildSignatureDocumentHtmlPath(input: {
  tenantId: string;
  contractId: string;
  version: unknown;
  signatureId: string;
}): string {
  return [
    safeSegment(input.tenantId, 'empresa'),
    'contracts/signing-documents',
    safeSegment(input.contractId, 'contrato'),
    versionSegment(input.version),
    `${safeSegment(input.signatureId, 'processo')}.html`,
  ].join('/');
}

/** PDF definitivo: um arquivo por empresa, contrato, versão e processo. Nunca reaproveitado. */
export function buildFinalSignedPdfPath(input: {
  tenantId: string;
  contractId: string;
  version: unknown;
  signatureId: string;
}): string {
  return [
    safeSegment(input.tenantId, 'empresa'),
    'contracts/signed-final',
    safeSegment(input.contractId, 'contrato'),
    versionSegment(input.version),
    `${safeSegment(input.signatureId, 'processo')}.pdf`,
  ].join('/');
}

function isMissingRelation(message: unknown): boolean {
  const m = String(message || '').toLowerCase();
  return (
    m.includes('does not exist') ||
    m.includes('could not find the table') ||
    m.includes('schema cache') ||
    m.includes('pgrst205')
  );
}

function isAlreadyExists(error: { message?: string; statusCode?: string | number } | null): boolean {
  if (!error) return false;
  const m = String(error.message || '').toLowerCase();
  return String(error.statusCode || '') === '409' || m.includes('already exists') || m.includes('duplicate');
}

function isUniqueViolation(error: { code?: string; message?: string } | null): boolean {
  if (!error) return false;
  return error.code === '23505' || /duplicate key|unique/i.test(String(error.message || ''));
}

async function downloadBytes(
  admin: SupabaseClient,
  bucket: string,
  path: string,
): Promise<Uint8Array | null> {
  const { data, error } = await admin.storage.from(bucket).download(path);
  if (error || !data) return null;
  return new Uint8Array(await data.arrayBuffer());
}

/**
 * Grava bytes sem sobrescrever. Se o caminho já existir, o arquivo existente prevalece:
 * mesmo conteúdo → reaproveita; conteúdo diferente → devolve o existente para o chamador decidir.
 */
async function uploadWithoutOverwrite(
  admin: SupabaseClient,
  bucket: string,
  path: string,
  bytes: Uint8Array,
  contentType: string,
): Promise<{ bytes: Uint8Array; reusedExisting: boolean }> {
  const { error } = await admin.storage.from(bucket).upload(path, Buffer.from(bytes), {
    contentType,
    upsert: false,
    cacheControl: '3600',
  });
  if (!error) return { bytes, reusedExisting: false };
  if (!isAlreadyExists(error as { message?: string; statusCode?: string })) {
    throw new SaleContractSignatureError(
      `Falha ao gravar o documento no Storage: ${error.message}`,
      'storage',
    );
  }
  const existing = await downloadBytes(admin, bucket, path);
  if (!existing || existing.byteLength === 0) {
    throw new SaleContractSignatureError(
      'O documento já existe no Storage, mas não pôde ser lido para conferência.',
      'storage',
    );
  }
  return { bytes: existing, reusedExisting: true };
}

export async function loadSignatureDocument(
  admin: SupabaseClient,
  signatureId: string,
): Promise<SignatureDocumentRow | null> {
  if (!signatureId) return null;
  const { data, error } = await admin
    .from(SIGNATURE_DOCUMENTS_TABLE)
    .select('*')
    .eq('signature_id', signatureId)
    .maybeSingle();
  if (error) {
    if (isMissingRelation(error.message)) return null;
    throw new SaleContractSignatureError(
      `Falha ao ler o documento congelado da assinatura: ${error.message}`,
      'db_save',
    );
  }
  return (data as SignatureDocumentRow) || null;
}

/**
 * Congela o HTML apresentado aos signatários. Obrigatório no envio: sem o registro,
 * o envio é recusado (o chamador cancela o processo recém-criado).
 */
export async function freezeSignatureDocument(
  admin: SupabaseClient,
  input: {
    contractRow: Record<string, unknown>;
    signatureId: string;
    html: string;
    frozenBy?: string | null;
  },
): Promise<SignatureDocumentRow> {
  const html = String(input.html || '');
  if (!html.trim()) {
    throw new SaleContractSignatureError('O contrato não possui conteúdo para congelar antes do envio.');
  }
  const contractId = String(input.contractRow.id || '');
  const tenantId = String(input.contractRow.tenant_id || input.contractRow.company_id || '');
  const existing = await loadSignatureDocument(admin, input.signatureId);
  if (existing) return existing;

  const bucket = SIGNED_DOCUMENTS_BUCKET;
  const path = buildSignatureDocumentHtmlPath({
    tenantId,
    contractId,
    version: input.contractRow.version,
    signatureId: input.signatureId,
  });
  const bytes = new TextEncoder().encode(html);
  const stored = await uploadWithoutOverwrite(admin, bucket, path, bytes, 'text/html; charset=utf-8');
  const htmlSha256 = sha256Hex(stored.bytes);
  if (stored.reusedExisting && htmlSha256 !== sha256Hex(bytes)) {
    throw new SaleContractSignatureError(
      'Já existe um conteúdo congelado diferente para este processo de assinatura. Nada foi sobrescrito.',
      'storage',
    );
  }

  const { data, error } = await admin
    .from(SIGNATURE_DOCUMENTS_TABLE)
    .insert({
      company_id: tenantId,
      contract_id: contractId,
      signature_id: input.signatureId,
      contract_version: Number(input.contractRow.version) || null,
      contract_number: String(input.contractRow.contract_number || '') || null,
      html_sha256: htmlSha256,
      html_storage_bucket: bucket,
      html_storage_path: path,
      html_size: stored.bytes.byteLength,
      frozen_by: input.frozenBy || null,
    })
    .select('*')
    .single();
  if (error || !data) {
    if (isUniqueViolation(error)) {
      const again = await loadSignatureDocument(admin, input.signatureId);
      if (again) return again;
    }
    throw new SaleContractSignatureError(
      isMissingRelation(error?.message)
        ? 'Estrutura de preservação do documento assinado ausente no banco. Envio bloqueado.'
        : `Falha ao registrar o documento congelado: ${error?.message || 'sem retorno'}`,
      'db_save',
    );
  }

  const { error: linkErr } = await admin
    .from('contract_signatures')
    .update({ document_id: (data as SignatureDocumentRow).id, document_html_sha256: htmlSha256 })
    .eq('id', input.signatureId);
  if (linkErr) {
    throw new SaleContractSignatureError(
      `Falha ao vincular o documento congelado ao processo: ${linkErr.message}`,
      'db_save',
    );
  }
  return data as SignatureDocumentRow;
}

export const SUPERSEDED_VERSION_SIGNATURE_MESSAGE =
  'Esta versão do contrato foi substituída. Entre em contato com a imobiliária responsável para obter a versão atualizada.';

/**
 * Bloqueia assinatura (inclusive por links antigos) em versão substituída.
 * Instrumentos de distrato/desistência seguem o gate próprio. Nova versão de revisão
 * (ativa, ainda não vigente) continua assinável.
 */
export function assertContractVersionAcceptsSignature(
  contractStatus: unknown,
  signature: { signed_document_type?: string | null } | null | undefined,
): void {
  if (isTerminationSaleSignature(signature)) return;
  if (String(contractStatus || '').trim().toLowerCase() === 'superseded') {
    throw new SaleContractSignatureError(SUPERSEDED_VERSION_SIGNATURE_MESSAGE);
  }
}

export const CONTENT_CHANGED_AFTER_SEND_MESSAGE =
  'O conteúdo do contrato foi alterado depois do envio para assinatura. Solicite um novo envio à imobiliária.';

/** Assinar só é possível se o conteúdo atual for o mesmo congelado no envio. */
export async function assertSignatureContentUnchanged(
  admin: SupabaseClient,
  input: { signatureId: string; currentHtml: string | null | undefined },
): Promise<SignatureDocumentRow | null> {
  const doc = await loadSignatureDocument(admin, input.signatureId);
  if (!doc) return null;
  const current = sha256Hex(String(input.currentHtml || ''));
  if (current !== doc.html_sha256) {
    throw new SaleContractSignatureError(CONTENT_CHANGED_AFTER_SEND_MESSAGE);
  }
  return doc;
}

export async function loadSignedArtifactBySignature(
  admin: SupabaseClient,
  signatureId: string,
): Promise<SignedArtifactRow | null> {
  const { data, error } = await admin
    .from(SIGNED_ARTIFACTS_TABLE)
    .select('*')
    .eq('signature_id', signatureId)
    .maybeSingle();
  if (error) {
    if (isMissingRelation(error.message)) return null;
    throw new SaleContractSignatureError(
      `Falha ao ler o registro do documento assinado: ${error.message}`,
      'db_save',
    );
  }
  return (data as SignedArtifactRow) || null;
}

export type CompletionClaim =
  | { kind: 'claimed'; artifact: SignedArtifactRow; claimToken: string }
  | { kind: 'completed'; artifact: SignedArtifactRow }
  | { kind: 'busy'; artifact: SignedArtifactRow }
  | { kind: 'unavailable'; message: string };

/** Reserva a conclusão do processo. Só um executor por vez; reserva abandonada é retomável. */
export async function claimSignatureCompletion(
  admin: SupabaseClient,
  input: {
    companyId: string;
    contractId: string;
    signatureId: string;
    documentId: string | null;
    now?: Date;
  },
): Promise<CompletionClaim> {
  const now = input.now || new Date();
  const claimToken = randomUUID();
  const { data, error } = await admin
    .from(SIGNED_ARTIFACTS_TABLE)
    .insert({
      company_id: input.companyId,
      contract_id: input.contractId,
      signature_id: input.signatureId,
      document_id: input.documentId,
      status: 'GENERATING',
      claim_token: claimToken,
      claimed_at: now.toISOString(),
      attempts: 1,
    })
    .select('*')
    .single();
  if (!error && data) {
    return { kind: 'claimed', artifact: data as SignedArtifactRow, claimToken };
  }
  if (error && isMissingRelation(error.message)) {
    return {
      kind: 'unavailable',
      message: 'Estrutura de preservação do documento assinado ausente no banco.',
    };
  }
  if (!isUniqueViolation(error)) {
    throw new SaleContractSignatureError(
      `Falha ao reservar a conclusão da assinatura: ${error?.message || 'sem retorno'}`,
      'db_save',
    );
  }

  const current = await loadSignedArtifactBySignature(admin, input.signatureId);
  if (!current) {
    throw new SaleContractSignatureError('Reserva da conclusão não localizada.', 'db_save');
  }
  if (current.status === 'COMPLETED') return { kind: 'completed', artifact: current };

  const claimedAt = current.claimed_at ? Date.parse(current.claimed_at) : 0;
  const stale = !claimedAt || now.getTime() - claimedAt > COMPLETION_CLAIM_STALE_MS;
  if (current.status === 'GENERATING' && !stale) return { kind: 'busy', artifact: current };

  let takeover = admin
    .from(SIGNED_ARTIFACTS_TABLE)
    .update({
      status: 'GENERATING',
      claim_token: claimToken,
      claimed_at: now.toISOString(),
      attempts: (Number(current.attempts) || 0) + 1,
      last_error: null,
    })
    .eq('id', current.id)
    .eq('status', current.status);
  takeover = current.claim_token
    ? takeover.eq('claim_token', current.claim_token)
    : takeover.is('claim_token', null);
  const { data: taken, error: takeErr } = await takeover.select('*');
  if (takeErr) {
    throw new SaleContractSignatureError(
      `Falha ao retomar a conclusão da assinatura: ${takeErr.message}`,
      'db_save',
    );
  }
  const row = Array.isArray(taken) ? taken[0] : null;
  if (!row) {
    const latest = await loadSignedArtifactBySignature(admin, input.signatureId);
    if (latest?.status === 'COMPLETED') return { kind: 'completed', artifact: latest };
    return { kind: 'busy', artifact: latest || current };
  }
  return { kind: 'claimed', artifact: row as SignedArtifactRow, claimToken };
}

export async function releaseSignatureCompletionWithError(
  admin: SupabaseClient,
  claim: { artifact: SignedArtifactRow; claimToken: string },
  message: string,
): Promise<void> {
  const { error } = await admin
    .from(SIGNED_ARTIFACTS_TABLE)
    .update({ status: 'FAILED', last_error: message.slice(0, 1000) })
    .eq('id', claim.artifact.id)
    .eq('claim_token', claim.claimToken)
    .eq('status', 'GENERATING');
  if (error) {
    console.error('[SIGNED_DOCUMENT] release_claim_failed', {
      artifactId: claim.artifact.id,
      message: error.message,
    });
  }
}

/**
 * Grava o PDF definitivo e confirma o registro. Nunca sobrescreve: se o caminho já existe
 * (tentativa anterior interrompida entre Storage e banco), o arquivo existente é o definitivo.
 */
export async function storeFinalSignedPdf(
  admin: SupabaseClient,
  claim: { artifact: SignedArtifactRow; claimToken: string },
  input: {
    tenantId: string;
    contractId: string;
    contractVersion: unknown;
    signatureId: string;
    pdfBytes: Uint8Array;
    htmlSha256: string;
    contentFrozen: boolean;
  },
): Promise<SignedArtifactRow> {
  if (!input.pdfBytes || input.pdfBytes.byteLength < 5) {
    throw new SaleContractSignatureError('PDF definitivo vazio. Nada foi gravado.', 'storage');
  }
  const bucket = SIGNED_DOCUMENTS_BUCKET;
  const path = buildFinalSignedPdfPath({
    tenantId: input.tenantId,
    contractId: input.contractId,
    version: input.contractVersion,
    signatureId: input.signatureId,
  });
  const stored = await uploadWithoutOverwrite(admin, bucket, path, input.pdfBytes, 'application/pdf');
  if (!Buffer.from(stored.bytes.subarray(0, 5)).toString('latin1').startsWith('%PDF')) {
    throw new SaleContractSignatureError(
      'O arquivo existente no caminho do documento definitivo não é um PDF. Nada foi sobrescrito.',
      'storage',
    );
  }
  const pdfSha256 = sha256Hex(stored.bytes);

  const { data, error } = await admin
    .from(SIGNED_ARTIFACTS_TABLE)
    .update({
      status: 'COMPLETED',
      pdf_storage_bucket: bucket,
      pdf_storage_path: path,
      pdf_sha256: pdfSha256,
      pdf_size: stored.bytes.byteLength,
      html_sha256: input.htmlSha256,
      content_frozen: input.contentFrozen,
      reused_existing_object: stored.reusedExisting,
      completed_at: new Date().toISOString(),
      last_error: null,
    })
    .eq('id', claim.artifact.id)
    .eq('claim_token', claim.claimToken)
    .eq('status', 'GENERATING')
    .select('*');
  if (error) {
    throw new SaleContractSignatureError(
      `PDF gravado, mas o registro do documento definitivo falhou: ${error.message}`,
      'db_save',
    );
  }
  const row = Array.isArray(data) ? data[0] : null;
  if (!row) {
    const latest = await loadSignedArtifactBySignature(admin, input.signatureId);
    if (latest?.status === 'COMPLETED') return latest;
    throw new SaleContractSignatureError(
      'A reserva da conclusão foi perdida durante a gravação. Tente novamente.',
      'db_save',
    );
  }
  return row as SignedArtifactRow;
}

/** Lê o PDF definitivo armazenado e confere o SHA-256 registrado. */
export async function readStoredSignedPdf(
  admin: SupabaseClient,
  artifact: SignedArtifactRow,
): Promise<{ bytes: Uint8Array; sha256: string }> {
  if (artifact.status !== 'COMPLETED' || !artifact.pdf_storage_path || !artifact.pdf_sha256) {
    throw new SaleContractSignatureError('Documento definitivo ainda não concluído.', 'storage');
  }
  const bucket = artifact.pdf_storage_bucket || SIGNED_DOCUMENTS_BUCKET;
  const bytes = await downloadBytes(admin, bucket, artifact.pdf_storage_path);
  if (!bytes) {
    throw new SaleContractSignatureError('Documento definitivo não encontrado no Storage.', 'storage');
  }
  const sha256 = sha256Hex(bytes);
  if (sha256 !== artifact.pdf_sha256) {
    throw new SaleContractSignatureError(
      'O arquivo armazenado não confere com o hash registrado na conclusão da assinatura.',
      'storage',
    );
  }
  return { bytes, sha256 };
}

/** Documento definitivo mais recente de um contrato (para visualizar/baixar sem regenerar). */
export async function loadLatestCompletedArtifactForContract(
  admin: SupabaseClient,
  contractId: string,
): Promise<SignedArtifactRow | null> {
  const { data, error } = await admin
    .from(SIGNED_ARTIFACTS_TABLE)
    .select('*')
    .eq('contract_id', contractId)
    .eq('status', 'COMPLETED')
    .order('completed_at', { ascending: false })
    .limit(1);
  if (error) {
    if (isMissingRelation(error.message)) return null;
    throw new SaleContractSignatureError(
      `Falha ao localizar o documento definitivo: ${error.message}`,
      'db_save',
    );
  }
  return (Array.isArray(data) && data[0] ? (data[0] as SignedArtifactRow) : null);
}
