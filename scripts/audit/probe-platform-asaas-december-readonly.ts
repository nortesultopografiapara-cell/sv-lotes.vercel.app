/**
 * GET-only probe Asaas da plataforma SV LOTES — mensalidades dezembro/2026.
 * Não cria, cancela nem altera cobranças.
 *
 * Uso (sem imprimir a chave):
 *   ASAAS_API_KEY=*** ASAAS_ENV=production npx tsx scripts/audit/probe-platform-asaas-december-readonly.ts
 *
 * Saída sanitizada em stdout / arquivo indicado por --out.
 */

import fs from 'node:fs';
import path from 'node:path';

type AsaasPayment = {
  id?: string;
  customer?: string;
  value?: number;
  netValue?: number;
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
};

type CompanyProbe = {
  label: string;
  expectedValue: number;
  expectedDue?: string;
  documentDigits?: string;
  companyId?: string;
};

const COMPANIES: CompanyProbe[] = [
  {
    label: 'MENESES IMOBILIARIA LTDA',
    expectedValue: 549.99,
    expectedDue: '2026-12-27',
    companyId: '59d38b25-61bb-4114-a8c1-8e34d9c78c2c',
  },
  {
    label: 'Recanto Primavera — Ivanilde',
    expectedValue: 300,
    expectedDue: '2026-12-15',
    companyId: '06c7bd77-633f-45f7-8c80-f497c6006ce0',
  },
  {
    label: 'R R Negócios',
    expectedValue: 400,
    expectedDue: '2026-12-17',
  },
  {
    label: 'LF Imóveis',
    expectedValue: 799.9,
  },
];

function asaasBaseUrl(): string {
  const env = String(process.env.ASAAS_ENV || 'sandbox').trim().toLowerCase();
  return env === 'production' ? 'https://api.asaas.com/v3' : 'https://api-sandbox.asaas.com/v3';
}

function headers(): HeadersInit {
  const key = process.env.ASAAS_API_KEY?.trim();
  if (!key) throw new Error('ASAAS_API_KEY ausente — abortando probe.');
  return {
    'Content-Type': 'application/json',
    access_token: key,
    'User-Agent': 'SV-LOTES-AUDIT-READONLY/1.0',
  };
}

async function asaasGet<T>(pathname: string): Promise<{ status: number; body: T }> {
  const res = await fetch(`${asaasBaseUrl()}${pathname}`, {
    method: 'GET',
    headers: headers(),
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

async function listPaymentsByDueRange(from: string, to: string): Promise<AsaasPayment[]> {
  const all: AsaasPayment[] = [];
  let offset = 0;
  const limit = 100;
  for (let page = 0; page < 50; page += 1) {
    const qs = new URLSearchParams({
      'dueDate[ge]': from,
      'dueDate[le]': to,
      limit: String(limit),
      offset: String(offset),
    });
    const { status, body } = await asaasGet<{
      data?: AsaasPayment[];
      hasMore?: boolean;
      errors?: Array<{ description?: string }>;
    }>(`/payments?${qs.toString()}`);
    if (status >= 400) {
      throw new Error(
        body.errors?.[0]?.description || `Asaas GET /payments HTTP ${status}`,
      );
    }
    const batch = body.data || [];
    all.push(...batch);
    if (!body.hasMore || batch.length < limit) break;
    offset += limit;
  }
  return all;
}

async function findCustomerByDocument(digits: string): Promise<AsaasCustomer | null> {
  const qs = new URLSearchParams({ cpfCnpj: digits, limit: '1' });
  const { status, body } = await asaasGet<{
    data?: AsaasCustomer[];
    errors?: Array<{ description?: string }>;
  }>(`/customers?${qs.toString()}`);
  if (status >= 400) {
    throw new Error(
      body.errors?.[0]?.description || `Asaas GET /customers HTTP ${status}`,
    );
  }
  return body.data?.[0] || null;
}

function parseArgs() {
  const outIdx = process.argv.indexOf('--out');
  const out =
    outIdx >= 0 && process.argv[outIdx + 1]
      ? process.argv[outIdx + 1]
      : null;
  const docsIdx = process.argv.indexOf('--docs-json');
  const docsJson =
    docsIdx >= 0 && process.argv[docsIdx + 1] ? process.argv[docsIdx + 1] : null;
  return { out, docsJson };
}

async function main() {
  const { out, docsJson } = parseArgs();
  if (docsJson && fs.existsSync(docsJson)) {
    const docs = JSON.parse(fs.readFileSync(docsJson, 'utf8')) as Array<{
      label?: string;
      companyId?: string;
      documentDigits?: string;
    }>;
    for (const row of docs) {
      const match = COMPANIES.find(
        (c) =>
          (row.companyId && c.companyId === row.companyId) ||
          (row.label && c.label.toLowerCase().includes(String(row.label).toLowerCase())),
      );
      if (match && row.documentDigits) {
        match.documentDigits = String(row.documentDigits).replace(/\D/g, '');
      }
    }
  }

  const envLabel = String(process.env.ASAAS_ENV || 'sandbox').trim().toLowerCase();
  const keyPresent = Boolean(process.env.ASAAS_API_KEY?.trim());
  if (!keyPresent) {
    throw new Error('ASAAS_API_KEY ausente');
  }

  const paymentsDec = await listPaymentsByDueRange('2026-12-01', '2026-12-31');
  const paymentsOctNov = await listPaymentsByDueRange('2026-10-01', '2026-11-30');

  const companyResults = [];
  for (const company of COMPANIES) {
    let customer: AsaasCustomer | null = null;
    if (company.documentDigits) {
      customer = await findCustomerByDocument(company.documentDigits);
    }

    const byValueDue = paymentsDec.filter(
      (p) =>
        almostEqual(Number(p.value || 0), company.expectedValue) &&
        (!company.expectedDue || p.dueDate === company.expectedDue),
    );
    const byCustomer = customer?.id
      ? paymentsDec.filter((p) => p.customer === customer?.id)
      : [];
    const byExternal =
      company.companyId
        ? paymentsDec.filter((p) =>
            String(p.externalReference || '').includes(company.companyId!),
          )
        : [];
    const historicalNear =
      company.label.includes('LF')
        ? paymentsOctNov.filter((p) => almostEqual(Number(p.value || 0), company.expectedValue))
        : paymentsOctNov.filter(
            (p) =>
              almostEqual(Number(p.value || 0), company.expectedValue) &&
              customer?.id &&
              p.customer === customer.id,
          );

    const mergedIds = new Set(
      [...byValueDue, ...byCustomer, ...byExternal].map((p) => p.id).filter(Boolean),
    );

    companyResults.push({
      label: company.label,
      expectedValue: company.expectedValue,
      expectedDue: company.expectedDue || null,
      companyId: company.companyId || null,
      documentProvided: Boolean(company.documentDigits),
      asaasCustomerId: customer?.id || null,
      asaasCustomerName: customer?.name || null,
      decemberMatches: [...mergedIds].map((id) =>
        sanitizePayment(paymentsDec.find((p) => p.id === id)!),
      ),
      historicalOctNovSameValue: historicalNear.map(sanitizePayment),
      likelyMissingInAsaas: mergedIds.size === 0,
    });
  }

  const report = {
    probedAt: new Date().toISOString(),
    asaasEnv: envLabel,
    baseUrlHost: new URL(asaasBaseUrl()).host,
    method: 'GET-only',
    decemberPaymentCount: paymentsDec.length,
    companies: companyResults,
    decemberPaymentsSanitized: paymentsDec.map(sanitizePayment),
  };

  const text = JSON.stringify(report, null, 2);
  if (out) {
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, text, 'utf8');
    console.log(`OK wrote ${out}`);
  } else {
    console.log(text);
  }
}

main().catch((err) => {
  const msg = err instanceof Error ? err.message : 'probe failed';
  console.error(JSON.stringify({ ok: false, error: msg }));
  process.exit(1);
});
