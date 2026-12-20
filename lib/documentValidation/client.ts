import { getValidationUrl } from '@/lib/pdfValidation';

export type RegisteredDocumentValidation = { code: string; url: string };

export type DocumentValidationReference = {
  referenceType: 'finance_receipt';
  referenceId: string;
};

type SavablePdf = {
  output(type: 'arraybuffer'): ArrayBuffer;
  save(filename: string): unknown;
};

const FILE_HASH_TIMEOUT_MS = 8_000;
const registeredByDocument = new WeakMap<object, RegisteredDocumentValidation>();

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

export function rememberDocumentValidation(doc: object, registered: RegisteredDocumentValidation | null): void {
  if (registered) registeredByDocument.set(doc, registered);
  else registeredByDocument.delete(doc);
}

export async function sha256Hex(data: ArrayBuffer | Uint8Array): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', data as BufferSource);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

async function attachDocumentFileHash(code: string, sha256: string): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FILE_HASH_TIMEOUT_MS);
  try {
    const res = await fetch('/api/document-validations/file', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, sha256 }),
      signal: controller.signal,
    });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function downloadBytes(bytes: ArrayBuffer, filename: string): void {
  const blob = new Blob([bytes], { type: 'application/pdf' });
  const href = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = href;
  link.download = filename;
  link.rel = 'noopener';
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(href), 60_000);
}

/**
 * Salva o PDF. Com código registrado, a impressão digital é calculada sobre os bytes entregues e anexada
 * ao registro antes do download; falha nesse passo não impede o download.
 */
export async function saveRegisteredPdf(doc: SavablePdf, filename: string): Promise<void> {
  const registered = typeof window !== 'undefined' ? registeredByDocument.get(doc) : undefined;
  if (!registered || !globalThis.crypto?.subtle) {
    doc.save(filename);
    return;
  }
  const bytes = doc.output('arraybuffer');
  try {
    const sha256 = await sha256Hex(bytes);
    const attached = await attachDocumentFileHash(registered.code, sha256);
    if (!attached) console.warn('[PDF] impressão digital do arquivo não registrada');
  } catch {
    console.warn('[PDF] falha ao calcular a impressão digital do arquivo');
  }
  registeredByDocument.delete(doc);
  downloadBytes(bytes, filename);
}
