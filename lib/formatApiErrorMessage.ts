/**
 * Extrai mensagem legível de erros de API/cliente sem expor [object Object]
 * nem credenciais. Usado por fetchJsonWithTimeout e painéis Master SaaS.
 */

import {
  isVercelFirewallForbiddenPayload,
  vercelFirewallForbiddenUserMessage,
} from '@/lib/vercelFirewallError';

const SENSITIVE_KEY =
  /^(authorization|cookie|access_token|api[_-]?key|secret|password|token|service_role|anon[_-]?key)$/i;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function sanitizeText(text: string): string {
  return text
    .replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, 'Bearer [REDACTED]')
    .replace(/access_token["']?\s*[:=]\s*["']?[^"'&\s]+/gi, 'access_token=[REDACTED]')
    .replace(/api[_-]?key["']?\s*[:=]\s*["']?[^"'&\s]+/gi, 'api_key=[REDACTED]')
    .trim();
}

function pickFromObject(obj: Record<string, unknown>, depth = 0): string | null {
  if (depth > 4) return null;

  const directKeys = [
    'message',
    'error_description',
    'description',
    'detail',
    'details',
    'msg',
    'title',
    'statusText',
  ] as const;

  for (const key of directKeys) {
    const value = obj[key];
    if (typeof value === 'string' && value.trim()) {
      return sanitizeText(value);
    }
    if (isPlainObject(value)) {
      const nested = pickFromObject(value, depth + 1);
      if (nested) return nested;
    }
  }

  const code = obj.code ?? obj.error_code ?? obj.statusCode;
  if (typeof code === 'string' || typeof code === 'number') {
    const msg =
      typeof obj.message === 'string'
        ? obj.message
        : typeof obj.error === 'string'
          ? obj.error
          : null;
    if (msg) return sanitizeText(`${code}: ${msg}`);
    return sanitizeText(String(code));
  }

  const errors = obj.errors;
  if (Array.isArray(errors) && errors.length > 0) {
    const first = errors[0];
    if (typeof first === 'string' && first.trim()) return sanitizeText(first);
    if (isPlainObject(first)) {
      const nested = pickFromObject(first, depth + 1);
      if (nested) return nested;
    }
  }

  const nestedError = obj.error;
  if (typeof nestedError === 'string' && nestedError.trim()) {
    return sanitizeText(nestedError);
  }
  if (isPlainObject(nestedError)) {
    const nested = pickFromObject(nestedError, depth + 1);
    if (nested) return nested;
  }

  return null;
}

/**
 * Converte qualquer payload de erro em string segura para UI/logs.
 * Nunca retorna "[object Object]".
 */
export function formatApiErrorMessage(
  input: unknown,
  fallback = 'Falha inesperada. Tente novamente.',
): string {
  if (input == null || input === '') {
    return fallback;
  }

  if (typeof input === 'string') {
    const trimmed = sanitizeText(input);
    if (!trimmed || trimmed === '[object Object]') return fallback;
    if (isVercelFirewallForbiddenPayload(trimmed)) {
      return vercelFirewallForbiddenUserMessage();
    }
    return trimmed;
  }

  if (typeof input === 'number' || typeof input === 'boolean') {
    return String(input);
  }

  if (input instanceof Error) {
    const msg = sanitizeText(input.message || input.name || '');
    if (!msg || msg === '[object Object]') return fallback;
    if (isVercelFirewallForbiddenPayload(msg)) {
      return vercelFirewallForbiddenUserMessage();
    }
    return msg;
  }

  if (Array.isArray(input)) {
    for (const item of input) {
      const msg = formatApiErrorMessage(item, '');
      if (msg) return msg;
    }
    return fallback;
  }

  if (isPlainObject(input)) {
    if (isVercelFirewallForbiddenPayload(input)) {
      return vercelFirewallForbiddenUserMessage();
    }
    const nestedError = input.error;
    if (isPlainObject(nestedError) && isVercelFirewallForbiddenPayload(nestedError)) {
      return vercelFirewallForbiddenUserMessage();
    }
    const picked = pickFromObject(input);
    if (picked && picked !== '[object Object]') {
      if (isVercelFirewallForbiddenPayload(picked)) {
        return vercelFirewallForbiddenUserMessage();
      }
      return picked;
    }

    // Evita dump de objetos com chaves sensíveis
    const safeEntries = Object.entries(input)
      .filter(([key]) => !SENSITIVE_KEY.test(key))
      .slice(0, 6)
      .map(([key, value]) => {
        if (value == null) return `${key}=null`;
        if (typeof value === 'string') return `${key}=${sanitizeText(value).slice(0, 120)}`;
        if (typeof value === 'number' || typeof value === 'boolean') {
          return `${key}=${value}`;
        }
        return `${key}=[complex]`;
      });

    if (safeEntries.length > 0) {
      return sanitizeText(safeEntries.join('; ')) || fallback;
    }
  }

  return fallback;
}

/** Versão para logs server-side: inclui status HTTP quando houver. */
export function formatApiErrorLogPayload(
  input: unknown,
  extras?: { status?: number; route?: string; code?: string | null },
): Record<string, unknown> {
  return {
    route: extras?.route || null,
    status: extras?.status ?? null,
    code: extras?.code ?? null,
    message: formatApiErrorMessage(input),
  };
}
