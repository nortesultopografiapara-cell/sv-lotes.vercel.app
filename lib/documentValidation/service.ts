import { createHash, createHmac, timingSafeEqual } from 'crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  classifyDocumentValidationCode,
  generateDocumentValidationCode,
  normalizeDocumentValidationCode,
} from '@/lib/documentValidation/code';
import { isBrokerRole, isOwnerRole } from '@/lib/rolePermissions';

export const DOCUMENT_VALIDATION_REFERENCE_TYPES = ['finance_receipt'] as const;
export type DocumentValidationReferenceType = (typeof DOCUMENT_VALIDATION_REFERENCE_TYPES)[number];

/** Tipos emitidos pelo sistema e a referência que cada um exige. */
export const DOCUMENT_VALIDATION_TYPES: Record<string, DocumentValidationReferenceType | null> = {
  'Recibo/Carnê': 'finance_receipt',
  'Fluxo de Caixa': null,
  'Relatório Financeiro Resumido': null,
  'Relatório Financeiro Completo': null,
  'Relatório de Corretores': null,
};

const INACTIVE_USER_STATUSES = new Set([
  'INACTIVE',
  'INATIVO',
  'BLOCKED',
  'BLOQUEADO',
  'SUSPENDED',
  'SUSPENSO',
  'DISABLED',
]);

/**
 * Emissão em nome da empresa: perfis com o Financeiro no menu. Corretor não acessa o Financeiro
 * e proprietário é somente leitura.
 */
export function canIssueDocumentValidation(profile: { role?: unknown; status?: unknown } | null): boolean {
  if (!profile) return false;
  if (INACTIVE_USER_STATUSES.has(String(profile.status || '').trim().toUpperCase())) return false;
  const role = typeof profile.role === 'string' ? profile.role : null;
  return !isBrokerRole(role) && !isOwnerRole(role);
}

const CANCELLED_RECEIPT_STATUSES = new Set(['cancelado', 'cancelada', 'cancelled', 'canceled']);
const REVERSED_RECEIPT_STATUSES = new Set(['estornado', 'estornada']);
const PAID_RECEIPT_STATUSES = new Set(['pago', 'paga', 'paid']);
const OPEN_RECEIPT_STATUSES = new Set(['pendente', 'atrasado', 'atrasada', 'vencido', 'vencida']);

/** Janela para o emissor anexar a impressão digital do arquivo depois de registrar o código. */
export const FILE_HASH_REGISTRATION_WINDOW_MS = 15 * 60_000;

export type DocumentFinancialAlert = 'payment_reversed' | 'financial_data_changed';

/** Situação financeira atual da parcela, sem valores nem dados pessoais. */
export type DocumentFinancialCheck = {
  paymentStatus: 'pago' | 'pendente' | null;
  alerts: DocumentFinancialAlert[];
  dataComparison: 'verified' | 'not_available';
};

type DocumentValidationRecord = {
  documentType: string;
  companyName: string;
  issuedAt: string;
  fileRegistered: boolean;
  financial?: DocumentFinancialCheck;
};

export type DocumentValidationLookup =
  | ({ status: 'valid' | 'revoked' | 'cancelled' } & DocumentValidationRecord)
  | { status: 'not_found' | 'legacy_unverifiable' | 'invalid_format' | 'unavailable' };

export type DocumentFileCheck =
  | { status: 'identical' | 'different' | 'no_file_record' }
  | { status: 'not_found' | 'legacy_unverifiable' | 'invalid_format' | 'invalid_hash' | 'unavailable' };

const SHA256_HEX = /^[0-9a-f]{64}$/;

export function normalizeSha256(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim().toLowerCase();
  return SHA256_HEX.test(value) ? value : null;
}

/** Segredo do servidor para a fotografia financeira. Sem segredo, a emissão segue sem a fotografia. */
export function getFinancialFingerprintSecret(): string | null {
  const secret = String(process.env.DOCUMENT_VALIDATION_HMAC_SECRET || '');
  return secret.length >= 32 ? secret : null;
}

type ReceiptSnapshotSource = {
  id: unknown;
  tenant_id: unknown;
  sale_id: unknown;
  installment_number: unknown;
  amount: unknown;
  due_date: unknown;
};

function amountInCents(raw: unknown): string {
  const value = Number(raw);
  return Number.isFinite(value) ? String(Math.round(value * 100)) : 'invalid';
}

export function computeFinancialFingerprint(receipt: ReceiptSnapshotSource, secret: string): string {
  const canonical = [
    'v1',
    String(receipt.id),
    String(receipt.tenant_id),
    String(receipt.sale_id ?? ''),
    String(receipt.installment_number ?? ''),
    amountInCents(receipt.amount),
    String(receipt.due_date ?? '').slice(0, 10),
  ].join('|');
  return `v1:${createHmac('sha256', secret).update(canonical).digest('hex')}`;
}

function fingerprintsMatch(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function normalizeReceiptStatus(raw: unknown): string {
  return String(raw || '').trim().toLowerCase();
}

function paymentStatusOf(status: string): DocumentFinancialCheck['paymentStatus'] {
  if (PAID_RECEIPT_STATUSES.has(status)) return 'pago';
  if (OPEN_RECEIPT_STATUSES.has(status) || REVERSED_RECEIPT_STATUSES.has(status)) return 'pendente';
  return null;
}

export function hashDocumentValidationCode(code: string): string {
  return createHash('sha256').update(`sv-document-validation:${code}`).digest('hex');
}

export function resolveDocumentType(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  return Object.prototype.hasOwnProperty.call(DOCUMENT_VALIDATION_TYPES, raw) ? raw : null;
}

function companyDisplayName(row: Record<string, unknown> | null): string {
  if (!row) return '';
  return String(row.razao_social || row.name || row.fantasy_name || '').trim();
}

function isUuid(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

export class DocumentValidationIssueError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export async function issueDocumentValidation(
  admin: SupabaseClient,
  input: {
    companyId: string;
    issuedBy: string;
    documentType: unknown;
    referenceType?: unknown;
    referenceId?: unknown;
  },
): Promise<{ code: string; issuedAt: string }> {
  const documentType = resolveDocumentType(input.documentType);
  if (!documentType) {
    throw new DocumentValidationIssueError('Tipo de documento não reconhecido.', 400);
  }
  const requiredReference = DOCUMENT_VALIDATION_TYPES[documentType];
  const hasReference = input.referenceType != null || input.referenceId != null;
  if (Boolean(requiredReference) !== hasReference) {
    throw new DocumentValidationIssueError('Referência do documento inválida.', 400);
  }

  let referenceType: DocumentValidationReferenceType | null = null;
  let referenceId: string | null = null;
  let receiptStatusAtIssue: string | null = null;
  let financialFingerprint: string | null = null;

  if (requiredReference) {
    if (input.referenceType !== requiredReference || !isUuid(input.referenceId)) {
      throw new DocumentValidationIssueError('Referência do documento inválida.', 400);
    }
    referenceType = requiredReference;
    referenceId = input.referenceId;

    const { data: receipt, error } = await admin
      .from('finance_receipts')
      .select('id, tenant_id, sale_id, installment_number, amount, due_date, status')
      .eq('id', referenceId)
      .maybeSingle();
    if (error) throw new DocumentValidationIssueError('Falha ao conferir a parcela.', 503);
    if (!receipt || String(receipt.tenant_id) !== input.companyId) {
      throw new DocumentValidationIssueError('Parcela fora do escopo da empresa.', 403);
    }
    receiptStatusAtIssue = normalizeReceiptStatus(receipt.status).slice(0, 30) || null;
    const secret = getFinancialFingerprintSecret();
    financialFingerprint = secret ? computeFinancialFingerprint(receipt, secret) : null;
  }

  const code = generateDocumentValidationCode();
  const { data, error } = await admin
    .from('document_validations')
    .insert({
      code_hash: hashDocumentValidationCode(code),
      company_id: input.companyId,
      issued_by: input.issuedBy,
      document_type: documentType,
      reference_type: referenceType,
      reference_id: referenceId,
      ...(referenceType
        ? { receipt_status_at_issue: receiptStatusAtIssue, financial_fingerprint: financialFingerprint }
        : {}),
    })
    .select('issued_at')
    .single();
  if (error || !data) {
    throw new DocumentValidationIssueError('Falha ao registrar o código de validação.', 503);
  }
  return { code, issuedAt: String(data.issued_at) };
}

export async function lookupDocumentValidation(
  admin: SupabaseClient | null,
  rawCode: unknown,
): Promise<DocumentValidationLookup> {
  const code = normalizeDocumentValidationCode(rawCode);
  const format = classifyDocumentValidationCode(code);
  if (format === 'invalid') return { status: 'invalid_format' };
  if (format === 'legacy') return { status: 'legacy_unverifiable' };
  if (!admin) return { status: 'unavailable' };

  try {
    const { data: row, error } = await admin
      .from('document_validations')
      .select(
        'company_id, document_type, issued_at, status, reference_type, reference_id, file_sha256, receipt_status_at_issue, financial_fingerprint',
      )
      .eq('code_hash', hashDocumentValidationCode(code))
      .maybeSingle();
    if (error) return { status: 'unavailable' };
    if (!row) return { status: 'not_found' };

    const { data: company, error: companyError } = await admin
      .from('companies')
      .select('*')
      .eq('id', row.company_id)
      .maybeSingle();
    if (companyError) return { status: 'unavailable' };

    const base: DocumentValidationRecord = {
      documentType: String(row.document_type || 'Documento'),
      companyName: companyDisplayName(company as Record<string, unknown> | null) || 'Empresa não identificada',
      issuedAt: String(row.issued_at),
      fileRegistered: Boolean(row.file_sha256),
    };

    if (String(row.status) === 'revoked') return { status: 'revoked', ...base };

    if (row.reference_type === 'finance_receipt' && row.reference_id) {
      const { data: receipt, error: receiptError } = await admin
        .from('finance_receipts')
        .select('id, status, tenant_id, sale_id, installment_number, amount, due_date')
        .eq('id', row.reference_id)
        .maybeSingle();
      if (receiptError) return { status: 'unavailable' };
      const currentStatus = normalizeReceiptStatus(receipt?.status);
      if (
        !receipt ||
        String(receipt.tenant_id) !== String(row.company_id) ||
        CANCELLED_RECEIPT_STATUSES.has(currentStatus)
      ) {
        return { status: 'cancelled', ...base };
      }

      const reversal = await hasPaymentReversalSince(admin, receipt, String(row.issued_at));
      if (reversal === null) return { status: 'unavailable' };

      const alerts: DocumentFinancialAlert[] = [];
      const statusAtIssue = normalizeReceiptStatus(row.receipt_status_at_issue);
      if (
        reversal ||
        REVERSED_RECEIPT_STATUSES.has(currentStatus) ||
        (PAID_RECEIPT_STATUSES.has(statusAtIssue) && !PAID_RECEIPT_STATUSES.has(currentStatus))
      ) {
        alerts.push('payment_reversed');
      }

      const secret = getFinancialFingerprintSecret();
      const stored = typeof row.financial_fingerprint === 'string' ? row.financial_fingerprint : '';
      let dataComparison: DocumentFinancialCheck['dataComparison'] = 'not_available';
      if (stored && secret) {
        dataComparison = 'verified';
        if (!fingerprintsMatch(stored, computeFinancialFingerprint(receipt, secret))) {
          alerts.push('financial_data_changed');
        }
      }

      return {
        status: 'valid',
        ...base,
        financial: { paymentStatus: paymentStatusOf(currentStatus), alerts, dataComparison },
      };
    }

    return { status: 'valid', ...base };
  } catch {
    return { status: 'unavailable' };
  }
}

/** Estorno registrado pela rotina oficial depois da emissão. `null` quando a auditoria não pôde ser lida. */
async function hasPaymentReversalSince(
  admin: SupabaseClient,
  receipt: { id: unknown; sale_id: unknown; tenant_id: unknown },
  issuedAt: string,
): Promise<boolean | null> {
  if (!isUuid(receipt.sale_id) || !isUuid(receipt.id)) return false;
  const { data, error } = await admin
    .from('audit_logs')
    .select('id')
    .eq('action', 'payment_reversed')
    .eq('tenant_id', String(receipt.tenant_id))
    .eq('reference_id', receipt.sale_id)
    .like('description', `%parcela=${receipt.id} |%`)
    .gte('created_at', issuedAt)
    .limit(1);
  if (error) return null;
  return Array.isArray(data) && data.length > 0;
}

/**
 * Grava a impressão digital do PDF entregue. Só o próprio emissor, da mesma empresa, uma única vez e
 * dentro da janela após a emissão. A trava no banco impede a troca posterior.
 */
export async function registerDocumentFileHash(
  admin: SupabaseClient,
  input: { companyId: string; issuedBy: string; code: unknown; sha256: unknown },
): Promise<void> {
  const code = normalizeDocumentValidationCode(input.code);
  if (classifyDocumentValidationCode(code) !== 'current') {
    throw new DocumentValidationIssueError('Código de validação inválido.', 400);
  }
  const sha256 = normalizeSha256(input.sha256);
  if (!sha256) throw new DocumentValidationIssueError('Impressão digital inválida.', 400);

  const windowStart = new Date(Date.now() - FILE_HASH_REGISTRATION_WINDOW_MS).toISOString();
  const { data, error } = await admin
    .from('document_validations')
    .update({ file_sha256: sha256, file_registered_at: new Date().toISOString() })
    .eq('code_hash', hashDocumentValidationCode(code))
    .eq('company_id', input.companyId)
    .eq('issued_by', input.issuedBy)
    .eq('status', 'valid')
    .is('file_sha256', null)
    .gte('issued_at', windowStart)
    .select('id');
  if (error) throw new DocumentValidationIssueError('Falha ao registrar o arquivo.', 503);
  if (!Array.isArray(data) || data.length === 0) {
    throw new DocumentValidationIssueError('Registro não disponível para anexar o arquivo.', 409);
  }
}

/** Compara a impressão digital calculada pelo visitante com a registrada. O PDF não sai do navegador. */
export async function checkDocumentFile(
  admin: SupabaseClient | null,
  rawCode: unknown,
  rawSha256: unknown,
): Promise<DocumentFileCheck> {
  const code = normalizeDocumentValidationCode(rawCode);
  const format = classifyDocumentValidationCode(code);
  if (format === 'invalid') return { status: 'invalid_format' };
  if (format === 'legacy') return { status: 'legacy_unverifiable' };
  const sha256 = normalizeSha256(rawSha256);
  if (!sha256) return { status: 'invalid_hash' };
  if (!admin) return { status: 'unavailable' };

  try {
    const { data: row, error } = await admin
      .from('document_validations')
      .select('file_sha256')
      .eq('code_hash', hashDocumentValidationCode(code))
      .maybeSingle();
    if (error) return { status: 'unavailable' };
    if (!row) return { status: 'not_found' };
    if (!row.file_sha256) return { status: 'no_file_record' };
    return { status: fingerprintsMatch(String(row.file_sha256), sha256) ? 'identical' : 'different' };
  } catch {
    return { status: 'unavailable' };
  }
}
