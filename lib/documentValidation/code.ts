/**
 * Códigos de validação de documentos (/validar).
 * Atual: SVD-XXXX-XXXX-XXXX-XXXX (Crockford base32, 80 bits).
 * Legado: XXXXXXXX-XXXX (hex), emitido antes do registro — nunca foi gravado.
 */

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export const DOCUMENT_VALIDATION_PREFIX = 'SVD';

const CURRENT_RE = /^SVD-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/;
const LEGACY_RE = /^[0-9A-F]{8}-[0-9A-F]{4}$/;

export type DocumentValidationCodeFormat = 'current' | 'legacy' | 'invalid';

export function generateDocumentValidationCode(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  let body = '';
  for (let i = 0; i < 16; i++) body += CROCKFORD[bytes[i] & 31];
  return `${DOCUMENT_VALIDATION_PREFIX}-${body.slice(0, 4)}-${body.slice(4, 8)}-${body.slice(8, 12)}-${body.slice(12, 16)}`;
}

export function normalizeDocumentValidationCode(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const compact = raw.trim().toUpperCase().replace(/\s+/g, '');
  if (compact.length > 64) return '';
  return compact;
}

export function classifyDocumentValidationCode(code: string): DocumentValidationCodeFormat {
  if (CURRENT_RE.test(code)) return 'current';
  if (LEGACY_RE.test(code)) return 'legacy';
  return 'invalid';
}
