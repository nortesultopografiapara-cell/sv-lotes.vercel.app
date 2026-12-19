import { supabase } from '@/lib/supabase';

export type OwnersApiJson = {
  success?: boolean;
  error?: string | { message?: string; code?: string; [key: string]: unknown };
  errorStep?: string;
  errorCode?: string;
  httpStatus?: number;
  debug?: Record<string, unknown>;
  owners?: unknown[];
  owner?: unknown;
  access?: unknown[];
  temporaryPassword?: string | null;
  isExisting?: boolean;
  tenantId?: string;
};

export function extractOwnersApiErrorMessage(rawError: unknown, status: number): string {
  if (typeof rawError === 'string') {
    const trimmed = rawError.trim();
    if (trimmed && trimmed !== '[object Object]') {
      return trimmed;
    }
  } else if (rawError && typeof rawError === 'object') {
    const record = rawError as Record<string, unknown>;
    for (const key of ['message', 'error', 'detail']) {
      const candidate = record[key];
      if (typeof candidate === 'string' && candidate.trim() && candidate.trim() !== '[object Object]') {
        return candidate.trim();
      }
    }
  }

  if (status === 401) {
    return 'Sua sessão expirou. Faça login novamente.';
  }
  if (status === 403) {
    return 'Acesso negado ao módulo de sócios/proprietários (HTTP 403).';
  }
  return `Falha na API de sócios/proprietários (HTTP ${status})`;
}

export class OwnersApiError extends Error {
  status: number;
  payload: OwnersApiJson;

  constructor(message: string, status: number, payload: OwnersApiJson = {}) {
    super(message);
    this.name = 'OwnersApiError';
    this.status = status;
    this.payload = payload;
  }
}

export type OwnersApiCallOptions = {
  method?: 'GET' | 'POST' | 'PATCH';
  path?: string;
  body?: Record<string, unknown>;
  callerUserId: string;
  tenantId?: string | null;
  impersonatingTenantId?: string | null;
};

async function getSessionToken(): Promise<string | undefined> {
  const {
    data: { session },
  } = await supabase.auth.getSession();
  return session?.access_token;
}

function ownersApiUrl(path = '', query?: URLSearchParams): string {
  const base =
    typeof window !== 'undefined' ? `${window.location.origin}/api/owners` : '/api/owners';
  const suffix = path ? `/${path.replace(/^\//, '')}` : '';
  const queryString = query?.toString();
  return queryString ? `${base}${suffix}?${queryString}` : `${base}${suffix}`;
}

export async function callOwnersApi(options: OwnersApiCallOptions): Promise<OwnersApiJson> {
  const token = await getSessionToken();
  const method = options.method || 'GET';
  const query = new URLSearchParams();

  if (method === 'GET') {
    if (options.callerUserId) query.set('callerUserId', options.callerUserId);
    if (options.tenantId) query.set('tenantId', options.tenantId);
    if (options.impersonatingTenantId) {
      query.set('impersonatingTenantId', options.impersonatingTenantId);
    }
  }

  const body =
    method === 'GET'
      ? undefined
      : JSON.stringify({
          ...(options.body || {}),
          callerUserId: options.callerUserId,
          tenantId: options.tenantId || undefined,
          impersonatingTenantId: options.impersonatingTenantId || undefined,
        });

  const response = await fetch(ownersApiUrl(options.path || '', method === 'GET' ? query : undefined), {
    method,
    credentials: 'same-origin',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body,
  });

  let json: OwnersApiJson = {};
  try {
    json = (await response.json()) as OwnersApiJson;
  } catch {
    json = { error: `Resposta inválida da API (HTTP ${response.status})` };
  }

  if (!response.ok) {
    const errorMessage = extractOwnersApiErrorMessage(json.error, response.status);
    throw new OwnersApiError(
      errorMessage,
      response.status,
      {
        ...json,
        error: errorMessage,
        httpStatus: response.status,
      },
    );
  }

  return json;
}
