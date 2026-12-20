import { createHash } from 'crypto';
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

const CANCELLED_RECEIPT_STATUSES = new Set([
  'cancelado',
  'cancelada',
  'cancelled',
  'canceled',
  'estornado',
  'estornada',
]);

export type DocumentValidationLookup =
  | { status: 'valid'; documentType: string; companyName: string; issuedAt: string }
  | { status: 'revoked' | 'cancelled'; documentType: string; companyName: string; issuedAt: string }
  | { status: 'not_found' | 'legacy_unverifiable' | 'invalid_format' | 'unavailable' };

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

  if (requiredReference) {
    if (input.referenceType !== requiredReference || !isUuid(input.referenceId)) {
      throw new DocumentValidationIssueError('Referência do documento inválida.', 400);
    }
    referenceType = requiredReference;
    referenceId = input.referenceId;

    const { data: receipt, error } = await admin
      .from('finance_receipts')
      .select('id, tenant_id')
      .eq('id', referenceId)
      .maybeSingle();
    if (error) throw new DocumentValidationIssueError('Falha ao conferir a parcela.', 503);
    if (!receipt || String(receipt.tenant_id) !== input.companyId) {
      throw new DocumentValidationIssueError('Parcela fora do escopo da empresa.', 403);
    }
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
      .select('company_id, document_type, issued_at, status, reference_type, reference_id')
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

    const base = {
      documentType: String(row.document_type || 'Documento'),
      companyName: companyDisplayName(company as Record<string, unknown> | null) || 'Empresa não identificada',
      issuedAt: String(row.issued_at),
    };

    if (String(row.status) === 'revoked') return { status: 'revoked', ...base };

    if (row.reference_type === 'finance_receipt' && row.reference_id) {
      const { data: receipt, error: receiptError } = await admin
        .from('finance_receipts')
        .select('status, tenant_id')
        .eq('id', row.reference_id)
        .maybeSingle();
      if (receiptError) return { status: 'unavailable' };
      if (
        !receipt ||
        String(receipt.tenant_id) !== String(row.company_id) ||
        CANCELLED_RECEIPT_STATUSES.has(String(receipt.status || '').trim().toLowerCase())
      ) {
        return { status: 'cancelled', ...base };
      }
    }

    return { status: 'valid', ...base };
  } catch {
    return { status: 'unavailable' };
  }
}
