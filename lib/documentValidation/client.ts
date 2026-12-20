import { getValidationUrl } from '@/lib/pdfValidation';

export type RegisteredDocumentValidation = { code: string; url: string };

export type DocumentValidationReference = {
  referenceType: 'finance_receipt';
  referenceId: string;
};

/** Registra o código no servidor. Sem registro não há código: o PDF sai sem QR de validação. */
export async function registerDocumentValidation(
  documentType: string,
  reference?: DocumentValidationReference,
): Promise<RegisteredDocumentValidation | null> {
  if (typeof window === 'undefined') return null;
  try {
    const res = await fetch('/api/document-validations', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ documentType, ...(reference || {}) }),
    });
    if (!res.ok) return null;
    const json = (await res.json().catch(() => null)) as { code?: unknown } | null;
    const code = typeof json?.code === 'string' ? json.code : '';
    if (!code) return null;
    return { code, url: getValidationUrl(code) };
  } catch {
    return null;
  }
}
