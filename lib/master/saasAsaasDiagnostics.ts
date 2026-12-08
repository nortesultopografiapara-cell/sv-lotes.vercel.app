/**
 * TEMPORÁRIO (Fase 03) — consultas GET-only à conta Asaas da plataforma SV LOTES.
 * Remover após o diagnóstico operacional. Não emite, cancela nem altera cobranças.
 */

import { assertHomologOutboundAllowed } from '@/lib/homolog/env';
import { formatApiErrorMessage } from '@/lib/formatApiErrorMessage';
import { isAsaasConfigured } from '@/lib/payments/providers/asaas';

/** Desativado após diagnóstico Fase 05 (08/12/2026). */
export const SAAS_ASAAS_DIAGNOSTICS_TEMPORARY = false;

/** Empresas comerciais sob diagnóstico dezembro/2026. */
export const SAAS_ASAAS_DIAGNOSTIC_COMPANIES = [
  {
    label: 'MENESES IMOBILIARIA LTDA',
    companyId: '59d38b25-61bb-4114-a8c1-8e34d9c78c2c',
    expectedValue: 549.99,
    expectedDue: '2026-12-27',
  },
  {
    label: 'Recanto Primavera — Ivanilde',
    companyId: '06c7bd77-633f-45f7-8c80-f497c6006ce0',
    expectedValue: 300,
    expectedDue: '2026-12-15',
  },
  {
    label: 'R R Negócios',
    companyId: 'cb9a7547-d7d8-4140-b4ac-893eca69d89f',
    expectedValue: 400,
    expectedDue: '2026-12-17',
  },
  {
    label: 'LF Imóveis',
    companyId: '65433340-1f23-4824-bb72-58f72dc77c15',
    expectedValue: 799.9,
    expectedDue: null as string | null,
  },
] as const;

export type SaasAsaasDiagnosticAction =
  | 'config'
  | 'december_charges'
  | 'customer';

const ALLOWED_ACTIONS = new Set<SaasAsaasDiagnosticAction>([
  'config',
  'december_charges',
  'customer',
]);

export function isAllowedSaasAsaasDiagnosticAction(
  value: string,
): value is SaasAsaasDiagnosticAction {
  return ALLOWED_ACTIONS.has(value as SaasAsaasDiagnosticAction);
}

function asaasBaseUrl(): string {
  const env = String(process.env.ASAAS_ENV || 'sandbox').trim().toLowerCase();
  return env === 'production' ? 'https://api.asaas.com/v3' : 'https://api-sandbox.asaas.com/v3';
}

function asaasEnvLabel(): 'production' | 'sandbox' {
  const env = String(process.env.ASAAS_ENV || 'sandbox').trim().toLowerCase();
  return env === 'production' ? 'production' : 'sandbox';
}

function asaasHeaders(): HeadersInit {
  const key = process.env.ASAAS_API_KEY?.trim();
  if (!key) throw new Error('ASAAS_API_KEY não configurada.');
  return {
    'Content-Type': 'application/json',
    access_token: key,
    'User-Agent': 'SV-LOTES-Master-Saas-Diagnostics/1.0',
  };
}

type AsaasListResponse<T> = {
  data?: T[];
  hasMore?: boolean;
  totalCount?: number;
  errors?: Array<{ code?: string; description?: string }>;
};

type AsaasPayment = {
  id?: string;
  customer?: string;
  value?: number;
  status?: string;
  dueDate?: string;
  paymentDate?: string | null;
  clientPaymentDate?: string | null;
  billingType?: string;
  description?: string | null;
  externalReference?: string | null;
  invoiceUrl?: string | null;
  deleted?: boolean;
};

type AsaasCustomer = {
  id?: string;
  name?: string;
  cpfCnpj?: string;
  email?: string | null;
  externalReference?: string | null;
};

async function platformAsaasGet<T>(pathname: string): Promise<{
  status: number;
  body: T;
}> {
  assertHomologOutboundAllowed();
  const res = await fetch(`${asaasBaseUrl()}${pathname}`, {
    method: 'GET',
    headers: asaasHeaders(),
  });
  const body = (await res.json().catch(() => ({}))) as T;
  return { status: res.status, body };
}

function almostEqual(a: number, b: number): boolean {
  return Math.abs(a - b) < 0.009;
}

function sanitizePayment(p: AsaasPayment) {
  return {
    id: p.id || null,
    customerId: p.customer || null,
    value: p.value ?? null,
    status: p.status || null,
    dueDate: p.dueDate || null,
    paymentDate: p.paymentDate || p.clientPaymentDate || null,
    billingType: p.billingType || null,
    externalReference: p.externalReference || null,
    description: p.description ? String(p.description).slice(0, 160) : null,
    hasInvoiceUrl: Boolean(p.invoiceUrl),
    deleted: Boolean(p.deleted),
  };
}

function maskDocument(digits: string): string {
  const d = digits.replace(/\D/g, '');
  if (d.length <= 4) return '****';
  return `${d.slice(0, 3)}***${d.slice(-2)}`;
}

async function listPaymentsByDueRange(from: string, to: string): Promise<{
  status: number;
  payments: AsaasPayment[];
  error: string | null;
}> {
  const all: AsaasPayment[] = [];
  let offset = 0;
  const limit = 100;
  let lastStatus = 200;

  for (let page = 0; page < 50; page += 1) {
    const qs = new URLSearchParams({
      'dueDate[ge]': from,
      'dueDate[le]': to,
      limit: String(limit),
      offset: String(offset),
    });
    const { status, body } = await platformAsaasGet<AsaasListResponse<AsaasPayment>>(
      `/payments?${qs.toString()}`,
    );
    lastStatus = status;
    if (status >= 400) {
      return {
        status,
        payments: [],
        error: formatApiErrorMessage(
          body.errors?.[0]?.description || body,
          `Asaas HTTP ${status}`,
        ),
      };
    }
    const batch = body.data || [];
    all.push(...batch);
    if (!body.hasMore || batch.length < limit) break;
    offset += limit;
  }

  return { status: lastStatus, payments: all, error: null };
}

export async function runSaasAsaasDiagnosticConfig() {
  const keyPresent = isAsaasConfigured();
  let authProbe: {
    ok: boolean;
    status: number;
    message: string | null;
  } = { ok: false, status: 0, message: null };

  if (keyPresent) {
    try {
      const { status, body } = await platformAsaasGet<AsaasListResponse<AsaasPayment>>(
        '/payments?limit=1',
      );
      if (status >= 400) {
        authProbe = {
          ok: false,
          status,
          message: formatApiErrorMessage(
            body.errors?.[0]?.description || body,
            `Asaas HTTP ${status}`,
          ),
        };
      } else {
        authProbe = { ok: true, status, message: null };
      }
    } catch (err) {
      authProbe = {
        ok: false,
        status: 0,
        message: formatApiErrorMessage(err, 'Falha ao consultar Asaas'),
      };
    }
  }

  return {
    temporary: true,
    integration: 'platform_sv_lotes',
    usesCompanyTenantCredentials: false,
    asaasEnv: asaasEnvLabel(),
    baseUrlHost: new URL(asaasBaseUrl()).host,
    apiKeyConfigured: keyPresent,
    authProbe,
  };
}

export async function runSaasAsaasDecemberChargesDiagnostic(input?: {
  companyDocuments?: Record<string, string>;
}) {
  const list = await listPaymentsByDueRange('2026-12-01', '2026-12-31');
  if (list.error) {
    return {
      temporary: true,
      ok: false,
      httpStatus: list.status,
      error: list.error,
      decemberPaymentCount: 0,
      companies: [],
    };
  }

  const historical = await listPaymentsByDueRange('2026-10-01', '2026-11-30');
  const companies = [];

  for (const company of SAAS_ASAAS_DIAGNOSTIC_COMPANIES) {
    const doc = input?.companyDocuments?.[company.companyId]?.replace(/\D/g, '') || '';
    let customer: AsaasCustomer | null = null;
    let customerError: string | null = null;

    if (doc) {
      try {
        const qs = new URLSearchParams({ cpfCnpj: doc, limit: '1' });
        const { status, body } = await platformAsaasGet<AsaasListResponse<AsaasCustomer>>(
          `/customers?${qs.toString()}`,
        );
        if (status >= 400) {
          customerError = formatApiErrorMessage(
            body.errors?.[0]?.description || body,
            `Asaas HTTP ${status}`,
          );
        } else {
          customer = body.data?.[0] || null;
        }
      } catch (err) {
        customerError = formatApiErrorMessage(err, 'Falha ao consultar cliente');
      }
    }

    const byValueDue = list.payments.filter(
      (p) =>
        almostEqual(Number(p.value || 0), company.expectedValue) &&
        (!company.expectedDue || p.dueDate === company.expectedDue),
    );
    const byCustomer = customer?.id
      ? list.payments.filter((p) => p.customer === customer?.id)
      : [];
    const byExternal = list.payments.filter((p) =>
      String(p.externalReference || '').includes(company.companyId),
    );
    const merged = new Map<string, AsaasPayment>();
    for (const p of [...byValueDue, ...byCustomer, ...byExternal]) {
      if (p.id) merged.set(p.id, p);
    }

    const hist = (historical.payments || []).filter((p) => {
      if (!almostEqual(Number(p.value || 0), company.expectedValue)) return false;
      if (customer?.id) return p.customer === customer.id;
      return company.label.includes('LF');
    });

    companies.push({
      label: company.label,
      companyId: company.companyId,
      expectedValue: company.expectedValue,
      expectedDue: company.expectedDue,
      documentMasked: doc ? maskDocument(doc) : null,
      asaasCustomerId: customer?.id || null,
      asaasCustomerName: customer?.name || null,
      customerError,
      decemberMatches: [...merged.values()].map(sanitizePayment),
      historicalOctNovSameValue: hist.map(sanitizePayment),
      likelyMissingInAsaas: merged.size === 0,
    });
  }

  return {
    temporary: true,
    ok: true,
    httpStatus: list.status,
    error: null,
    decemberPaymentCount: list.payments.length,
    companies,
  };
}

export async function runSaasAsaasCustomerDiagnostic(input: {
  companyId: string;
  documentDigits: string;
}) {
  const allowed = SAAS_ASAAS_DIAGNOSTIC_COMPANIES.find((c) => c.companyId === input.companyId);
  if (!allowed) {
    return {
      ok: false,
      error: 'companyId fora da allowlist do diagnóstico.',
      status: 400,
    };
  }

  const doc = String(input.documentDigits || '').replace(/\D/g, '');
  if (!doc) {
    return { ok: false, error: 'Documento da empresa ausente.', status: 400 };
  }

  try {
    const qs = new URLSearchParams({ cpfCnpj: doc, limit: '1' });
    const { status, body } = await platformAsaasGet<AsaasListResponse<AsaasCustomer>>(
      `/customers?${qs.toString()}`,
    );
    if (status >= 400) {
      return {
        ok: false,
        status,
        error: formatApiErrorMessage(
          body.errors?.[0]?.description || body,
          `Asaas HTTP ${status}`,
        ),
      };
    }
    const customer = body.data?.[0] || null;
    return {
      ok: true,
      status,
      error: null,
      companyId: allowed.companyId,
      label: allowed.label,
      documentMasked: maskDocument(doc),
      customer: customer
        ? {
            id: customer.id || null,
            name: customer.name || null,
            externalReference: customer.externalReference || null,
          }
        : null,
    };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      error: formatApiErrorMessage(err, 'Falha ao consultar cliente Asaas'),
    };
  }
}
