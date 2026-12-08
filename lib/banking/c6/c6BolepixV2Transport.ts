/**
 * Transporte HTTPS/mTLS do Bolepix v2.
 * Reutiliza o certificado e o OAuth já usados pelo C6.
 * A chamada real só ocorre para a parcela autorizada, com credenciais da própria integração.
 */

import https from 'node:https';
import { requestC6AccessToken, type C6AuthCredentials } from '@/lib/banking/c6/c6AuthClient';
import {
  C6_BOLETO_HTTP_TIMEOUT_MS,
  C6BoletoTransportError,
} from '@/lib/banking/c6/c6BoletoClient';
import {
  C6_BOLETO_PARTNER_SOFTWARE_NAME,
  C6_BOLETO_PARTNER_SOFTWARE_VERSION,
} from '@/lib/banking/c6/c6BoletoOpenApi';
import {
  executeC6BolepixV2Create,
  executeC6BolepixV2Get,
  executeC6BolepixV2Pdf,
  readC6BolepixV2OfficialFields,
  C6BolepixV2LiveDisabledError,
  type C6BolepixV2CallResult,
  type C6BolepixV2FetchResult,
} from '@/lib/banking/c6/c6BolepixV2Client';
import {
  buildC6BolepixV2ListQuery,
  pickC6BolepixV2ListedItem,
  planC6BolepixV2PaymentListWindow,
  type C6BolepixV2ListQuery,
} from '@/lib/banking/c6/c6BolepixV2List';
import {
  C6_BOLEPIX_V2_SPEC_VERSION,
  isC6BolepixV2LiveReceipt,
} from '@/lib/banking/c6/c6BolepixV2OpenApi';
import { c6BolepixV2Endpoint, redactC6BolepixV2Body } from '@/lib/banking/c6/c6BolepixV2Issue';
import {
  assertC6BolepixV2Reference,
  buildC6BolepixV2CreateBody,
  type C6BolepixV2CreateInput,
} from '@/lib/banking/c6/c6BolepixV2Validation';
import type { BankEnvironment } from '@/lib/banking/types';

type FetchFn = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string },
) => Promise<C6BolepixV2FetchResult>;

export type C6BolepixV2HttpPlan = {
  url: string;
  method: 'POST' | 'GET';
  headers: Record<string, string>;
  body?: string;
  redactedHeaders: Record<string, string>;
  redactedBody: Record<string, unknown> | null;
};

function redactHeaders(headers: Record<string, string>): Record<string, string> {
  const copy = { ...headers };
  if (copy.Authorization) copy.Authorization = 'Bearer [redacted]';
  return copy;
}

export function planC6BolepixV2Request(input: {
  companyId: string;
  integrationId: string;
  creds: Pick<C6AuthCredentials, 'companyId' | 'integrationId' | 'environment'>;
  operation: 'create' | 'get' | 'pdf' | 'list';
  accessToken: string;
  externalReferenceId?: string | null;
  listQuery?: string | null;
  acceptOverride?: string | null;
  pdfTrailingSlash?: boolean;
  body?: Record<string, unknown> | null;
}): C6BolepixV2HttpPlan {
  if (!input.companyId || input.creds.companyId !== input.companyId) {
    throw new Error('Integração de outra empresa.');
  }
  if (input.creds.integrationId && input.creds.integrationId !== input.integrationId) {
    throw new Error('Integração de outra empresa.');
  }
  const token = String(input.accessToken || '').trim();
  if (!token) throw new Error('Não foi possível autenticar no C6.');
  const base = c6BolepixV2Endpoint(input.creds.environment);
  let url = base;
  if (input.operation === 'list') {
    const query = String(input.listQuery || '').replace(/^\?/, '');
    if (!query.includes('external_reference_id=')) {
      throw new Error('A listagem C6 exige a referência externa.');
    }
    url = `${base}?${query}`;
  } else if (input.operation !== 'create') {
    const reference = assertC6BolepixV2Reference(String(input.externalReferenceId || ''));
    if (input.operation === 'pdf') {
      url = `${base}/${encodeURIComponent(reference)}/pdf${input.pdfTrailingSlash ? '/' : ''}`;
    } else {
      url = `${base}/${encodeURIComponent(reference)}`;
    }
  }
  if (!/\/v2\/bank_slips(\/|\?|$)/.test(url) || url.includes('/v1/bank_slips')) {
    throw new Error('O Bolepix só pode ser enviado ao endpoint oficial v2.');
  }
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    Accept:
      String(input.acceptOverride || '').trim() ||
      (input.operation === 'pdf' ? 'application/pdf' : 'application/json'),
    'partner-software-name': C6_BOLETO_PARTNER_SOFTWARE_NAME,
    'partner-software-version': C6_BOLETO_PARTNER_SOFTWARE_VERSION,
  };
  let body: string | undefined;
  if (input.operation === 'create') {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(input.body || {});
  }
  return {
    url,
    method: input.operation === 'create' ? 'POST' : 'GET',
    headers,
    body,
    redactedHeaders: redactHeaders(headers),
    redactedBody: input.body ? redactC6BolepixV2Body(input.body) : null,
  };
}

export function createC6BolepixMtlsAgent(
  creds: Pick<C6AuthCredentials, 'certificatePem' | 'privateKeyPem'>,
): https.Agent {
  const cert = String(creds.certificatePem || '').trim();
  const key = String(creds.privateKeyPem || '').trim();
  if (!cert || !key) throw new Error('Certificado C6 ausente para esta integração.');
  return new https.Agent({
    cert,
    key,
    rejectUnauthorized: true,
    keepAlive: false,
  });
}

function classifyCreate(status: number, hasId: boolean): C6BolepixV2CallResult['disposition'] {
  if (status === 201 && hasId) return 'succeeded';
  if (status >= 400 && status < 500 && !hasId) return 'rejected';
  return 'uncertain';
}

export async function performC6BolepixV2Https(
  plan: C6BolepixV2HttpPlan,
  request: FetchFn,
): Promise<C6BolepixV2FetchResult> {
  try {
    return await request(plan.url, {
      method: plan.method,
      headers: plan.headers,
      body: plan.body,
    });
  } catch (error) {
    if (error instanceof C6BoletoTransportError) throw error;
    throw new C6BoletoTransportError('NETWORK', 'Falha de transporte ao C6.');
  }
}

function httpsOnce(plan: C6BolepixV2HttpPlan, agent: https.Agent): Promise<C6BolepixV2FetchResult> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      plan.url,
      {
        method: plan.method,
        headers: plan.headers,
        agent,
        timeout: C6_BOLETO_HTTP_TIMEOUT_MS,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          const contentType = String(res.headers['content-type'] || '');
          const pdf = buf.length >= 4 && buf.subarray(0, 4).toString('latin1') === '%PDF';
          resolve({
            status: res.statusCode || 0,
            traceId: responseTrace(res.headers as Record<string, string | string[] | undefined>),
            bodyText: pdf || /pdf/i.test(contentType) ? buf.toString('latin1') : buf.toString('utf8'),
            contentType,
          });
        });
      },
    );
    req.on('error', () => reject(new C6BoletoTransportError('NETWORK', 'Falha de transporte ao C6.')));
    req.on('timeout', () => {
      req.destroy();
      reject(new C6BoletoTransportError('TIMEOUT', 'Timeout ao contatar o C6 Bank (boleto).'));
    });
    if (plan.body) req.write(plan.body);
    req.end();
  });
}

function responseTrace(headers: Record<string, string | string[] | undefined> | undefined): string | null {
  if (!headers) return null;
  for (const name of ['x-request-id', 'x-correlation-id', 'x-trace-id']) {
    const value = headers[name];
    const text = Array.isArray(value) ? value[0] : value;
    if (text && /^[A-Za-z0-9._:-]{6,80}$/.test(text)) return text;
  }
  return null;
}

function fromCreateResponse(
  status: number,
  bodyText: string,
  officialBody: Record<string, unknown>,
  contentType?: string | null,
  traceId?: string | null,
): C6BolepixV2CallResult & {
  body: Record<string, unknown>;
  responseBody: unknown;
  bodyText: string;
  contentType: string | null;
  traceId: string | null;
} {
  const safeType = String(contentType || '').slice(0, 80);
  const keepText = /pdf/i.test(safeType) ? '' : String(bodyText || '').slice(0, 4000);
  let parsed: unknown = null;
  try {
    parsed = keepText ? JSON.parse(keepText) : null;
  } catch {
    parsed = null;
  }
  const fields = readC6BolepixV2OfficialFields(parsed);
  return {
    ok: status === 201 && Boolean(fields?.id),
    httpStatus: status,
    disposition: classifyCreate(status, Boolean(fields?.id)),
    fields,
    pdfBytes: null,
    pdfBody: null,
    responseBody: parsed,
    bodyText: keepText,
    contentType: safeType || null,
    traceId: traceId || null,
    specVersion: C6_BOLEPIX_V2_SPEC_VERSION,
    body: officialBody,
  };
}

export async function postC6BolepixV2Charge(params: {
  companyId: string;
  integrationId: string;
  environment: BankEnvironment;
  input: C6BolepixV2CreateInput;
  receiptId?: string;
  activationGranted?: boolean;
  allowSimulatedHttp?: boolean;
  fetchFn?: FetchFn;
  credentials?: C6AuthCredentials | null;
  requestFn?: (plan: C6BolepixV2HttpPlan) => Promise<C6BolepixV2FetchResult>;
  now?: Date;
}): Promise<
  C6BolepixV2CallResult & {
    body?: Record<string, unknown>;
    responseBody: unknown;
    bodyText?: string;
    contentType?: string | null;
    traceId?: string | null;
    transportCode?: 'TIMEOUT' | 'NETWORK' | 'UNEXPECTED' | null;
  }
> {
  if (params.allowSimulatedHttp === true && typeof params.fetchFn === 'function') {
    return executeC6BolepixV2Create({
      input: params.input,
      fetchFn: params.fetchFn,
      allowSimulatedHttp: true,
      now: params.now,
    });
  }
  if (
    params.activationGranted !== true ||
    !isC6BolepixV2LiveReceipt(params.companyId, params.integrationId, params.receiptId || '')
  ) {
    throw new C6BolepixV2LiveDisabledError();
  }
  const creds = params.credentials;
  if (!creds || creds.companyId !== params.companyId || creds.environment !== params.environment) {
    throw new C6BolepixV2LiveDisabledError();
  }
  if (creds.integrationId && creds.integrationId !== params.integrationId) {
    throw new Error('Integração de outra empresa.');
  }
  const officialBody = buildC6BolepixV2CreateBody(params.input, params.now);
  let accessToken = 'token-de-teste';
  if (!params.requestFn) {
    const token = await requestC6AccessToken(creds, {
      allowProduction: creds.environment === 'PRODUCTION',
    });
    if (!token.ok) throw new Error('Não foi possível autenticar no C6.');
    accessToken = token.accessToken;
  }
  const plan = planC6BolepixV2Request({
    companyId: params.companyId,
    integrationId: params.integrationId,
    creds,
    operation: 'create',
    accessToken,
    body: officialBody,
  });
  if (params.requestFn) {
    try {
      const response = await params.requestFn(plan);
      return fromCreateResponse(response.status, response.bodyText, officialBody, response.contentType);
    } catch (error) {
      const transportCode = error instanceof C6BoletoTransportError ? error.code : 'NETWORK';
      return {
        ok: false,
        httpStatus: null,
        disposition: 'uncertain',
        fields: null,
        pdfBytes: null,
        pdfBody: null,
        responseBody: null,
        specVersion: C6_BOLEPIX_V2_SPEC_VERSION,
        body: officialBody,
        transportCode,
      };
    }
  }
  const agent = createC6BolepixMtlsAgent(creds);
  try {
    const response = await httpsOnce(plan, agent);
    return fromCreateResponse(
      response.status,
      response.bodyText,
      officialBody,
      response.contentType,
      response.traceId,
    );
  } catch (error) {
    const transportCode = error instanceof C6BoletoTransportError ? error.code : 'NETWORK';
    return {
      ok: false,
      httpStatus: null,
      disposition: 'uncertain',
      fields: null,
      pdfBytes: null,
      pdfBody: null,
      responseBody: null,
      specVersion: C6_BOLEPIX_V2_SPEC_VERSION,
      body: officialBody,
      transportCode,
    };
  } finally {
    agent.destroy();
  }
}

function fromGetResponse(
  status: number,
  bodyText: string,
  contentType?: string | null,
  traceId?: string | null,
): C6BolepixV2CallResult & { bodyText: string; contentType: string | null; traceId: string | null } {
  const safeType = String(contentType || '').slice(0, 80);
  const keepText = /pdf/i.test(safeType) ? '' : String(bodyText || '').slice(0, 4000);
  let parsed: unknown = null;
  try {
    parsed = keepText ? JSON.parse(keepText) : null;
  } catch {
    parsed = null;
  }
  const fields = readC6BolepixV2OfficialFields(parsed);
  const ok = status === 200 && Boolean(fields?.id);
  return {
    ok,
    httpStatus: status,
    disposition: ok ? 'succeeded' : status >= 500 ? 'uncertain' : 'rejected',
    fields,
    pdfBytes: null,
    pdfBody: null,
    responseBody: parsed,
    bodyText: keepText,
    contentType: safeType || null,
    traceId: traceId || null,
    specVersion: C6_BOLEPIX_V2_SPEC_VERSION,
  };
}

function fromPdfResponse(
  status: number,
  bodyText: string,
  contentType: string | null,
): C6BolepixV2CallResult & { bodyText: string | null; contentType: string | null; traceId: string | null } {
  const type = String(contentType || '').toLowerCase();
  const official = status === 200 && type.includes('application/pdf') && bodyText.startsWith('%PDF');
  const safeType = String(contentType || '').slice(0, 80);
  const errorBody = !official && !type.includes('application/pdf') ? String(bodyText || '').slice(0, 2000) : null;
  return {
    ok: official,
    httpStatus: status,
    disposition: official ? 'succeeded' : status >= 500 ? 'uncertain' : 'rejected',
    fields: null,
    pdfBytes: official ? bodyText.length : null,
    pdfBody: official ? bodyText : null,
    responseBody: null,
    bodyText: errorBody,
    contentType: safeType || null,
    traceId: null,
    specVersion: C6_BOLEPIX_V2_SPEC_VERSION,
  };
}

export async function readC6BolepixV2Charge(params: {
  companyId: string;
  integrationId: string;
  environment: BankEnvironment;
  externalReferenceId: string;
  pdf?: boolean;
  allowSimulatedHttp?: boolean;
  fetchFn?: FetchFn;
  credentials?: C6AuthCredentials | null;
  ownedByCompany?: boolean;
  requestFn?: (
    plan: C6BolepixV2HttpPlan,
  ) => Promise<{ status: number; bodyText: string; contentType: string | null }>;
}): Promise<C6BolepixV2CallResult> {
  if (params.allowSimulatedHttp === true && typeof params.fetchFn === 'function') {
    return params.pdf
      ? executeC6BolepixV2Pdf({
          environment: params.environment,
          externalReferenceId: params.externalReferenceId,
          fetchFn: params.fetchFn,
          allowSimulatedHttp: true,
        })
      : executeC6BolepixV2Get({
          environment: params.environment,
          externalReferenceId: params.externalReferenceId,
          fetchFn: params.fetchFn,
          allowSimulatedHttp: true,
        });
  }
  if (params.ownedByCompany !== true) {
    throw new Error('Consulta Bolepix só da cobrança desta empresa.');
  }
  const creds = params.credentials;
  if (!creds) throw new Error('Credenciais C6 ausentes para esta empresa.');
  if (creds.companyId !== params.companyId || creds.environment !== params.environment) {
    throw new Error('Integração de outra empresa.');
  }
  if (creds.integrationId && creds.integrationId !== params.integrationId) {
    throw new Error('Integração de outra empresa.');
  }
  const accessToken = params.requestFn
    ? 'token-de-teste'
    : await (async () => {
        const token = await requestC6AccessToken(creds, {
          allowProduction: creds.environment === 'PRODUCTION',
        });
        if (!token.ok) throw new Error('Não foi possível autenticar no C6.');
        return token.accessToken;
      })();
  const plan = planC6BolepixV2Request({
    companyId: params.companyId,
    integrationId: params.integrationId,
    creds,
    operation: params.pdf ? 'pdf' : 'get',
    accessToken,
    externalReferenceId: params.externalReferenceId,
  });
  const response = params.requestFn
    ? await params.requestFn(plan)
    : await (async () => {
        const agent = createC6BolepixMtlsAgent(creds);
        try {
          return await httpsOnce(plan, agent);
        } finally {
          agent.destroy();
        }
      })();
  return params.pdf
    ? fromPdfResponse(response.status, response.bodyText, response.contentType || null)
    : fromGetResponse(
        response.status,
        response.bodyText,
        response.contentType,
        'traceId' in response ? response.traceId : null,
      );
}

export async function listC6BolepixV2Charges(params: {
  companyId: string;
  integrationId: string;
  environment: BankEnvironment;
  query: C6BolepixV2ListQuery;
  allowSimulatedHttp?: boolean;
  fetchFn?: FetchFn;
  credentials?: C6AuthCredentials | null;
  ownedByCompany?: boolean;
  requestFn?: (
    plan: C6BolepixV2HttpPlan,
  ) => Promise<{ status: number; bodyText: string; contentType: string | null; traceId?: string | null }>;
}): Promise<{
  httpStatus: number | null;
  responseBody: unknown;
  item: Record<string, unknown> | null;
  payments: ReturnType<typeof pickC6BolepixV2ListedItem>['payments'];
  contentType: string | null;
  bodyText: string | null;
  traceId: string | null;
}> {
  if (params.ownedByCompany !== true) {
    throw new Error('Consulta Bolepix só da cobrança desta empresa.');
  }
  const reference = assertC6BolepixV2Reference(params.query.externalReferenceId);
  const listQuery = buildC6BolepixV2ListQuery({ ...params.query, externalReferenceId: reference });
  if (params.allowSimulatedHttp === true && typeof params.fetchFn === 'function') {
    const url = `${c6BolepixV2Endpoint(params.environment)}?${listQuery}`;
    const response = await params.fetchFn(url, { method: 'GET', headers: { Accept: 'application/json' } });
    let parsed: unknown = null;
    try {
      parsed = response.bodyText ? JSON.parse(response.bodyText) : null;
    } catch {
      parsed = null;
    }
    const picked = pickC6BolepixV2ListedItem(parsed, reference);
    return {
      httpStatus: response.status,
      responseBody: parsed,
      item: picked.item,
      payments: picked.payments,
      contentType: response.contentType || null,
      bodyText: String(response.bodyText || '').slice(0, 4000),
      traceId: response.traceId || null,
    };
  }
  const creds = params.credentials;
  if (!creds) throw new Error('Credenciais C6 ausentes para esta empresa.');
  if (creds.companyId !== params.companyId || creds.environment !== params.environment) {
    throw new Error('Integração de outra empresa.');
  }
  if (creds.integrationId && creds.integrationId !== params.integrationId) {
    throw new Error('Integração de outra empresa.');
  }
  const accessToken = params.requestFn
    ? 'token-de-teste'
    : await (async () => {
        const token = await requestC6AccessToken(creds, {
          allowProduction: creds.environment === 'PRODUCTION',
        });
        if (!token.ok) throw new Error('Não foi possível autenticar no C6.');
        return token.accessToken;
      })();
  const plan = planC6BolepixV2Request({
    companyId: params.companyId,
    integrationId: params.integrationId,
    creds,
    operation: 'list',
    accessToken,
    listQuery,
  });
  const response = params.requestFn
    ? await params.requestFn(plan)
    : await (async () => {
        const agent = createC6BolepixMtlsAgent(creds);
        try {
          return await httpsOnce(plan, agent);
        } finally {
          agent.destroy();
        }
      })();
  let parsed: unknown = null;
  try {
    parsed = response.bodyText ? JSON.parse(response.bodyText) : null;
  } catch {
    parsed = null;
  }
  const picked = pickC6BolepixV2ListedItem(parsed, reference);
  return {
    httpStatus: response.status,
    responseBody: parsed,
    item: picked.item,
    payments: picked.payments,
    contentType: response.contentType || null,
    bodyText: String(response.bodyText || '').slice(0, 4000),
    traceId: 'traceId' in response ? response.traceId || null : null,
  };
}

/** Sonda somente leitura do PDF oficial (Accept / barra final). Não inventa endpoint. */
export async function diagnoseC6BolepixV2PdfVariants(params: {
  companyId: string;
  integrationId: string;
  environment: BankEnvironment;
  externalReferenceId: string;
  credentials: C6AuthCredentials;
  ownedByCompany?: boolean;
}): Promise<
  Array<{
    accept: string;
    trailingSlash: boolean;
    httpStatus: number | null;
    contentType: string | null;
    looksLikePdf: boolean;
    bodyPreview: string | null;
  }>
> {
  if (params.ownedByCompany !== true) {
    throw new Error('Consulta Bolepix só da cobrança desta empresa.');
  }
  const creds = params.credentials;
  if (creds.companyId !== params.companyId || creds.environment !== params.environment) {
    throw new Error('Integração de outra empresa.');
  }
  const token = await requestC6AccessToken(creds, {
    allowProduction: creds.environment === 'PRODUCTION',
  });
  if (!token.ok) throw new Error('Não foi possível autenticar no C6.');
  const variants: Array<{ accept: string; trailingSlash: boolean }> = [
    { accept: 'application/pdf', trailingSlash: false },
    { accept: 'application/pdf', trailingSlash: true },
    { accept: '*/*', trailingSlash: false },
    { accept: 'application/pdf, application/json', trailingSlash: false },
  ];
  const agent = createC6BolepixMtlsAgent(creds);
  try {
    const out = [];
    for (const variant of variants) {
      const plan = planC6BolepixV2Request({
        companyId: params.companyId,
        integrationId: params.integrationId,
        creds,
        operation: 'pdf',
        accessToken: token.accessToken,
        externalReferenceId: params.externalReferenceId,
        acceptOverride: variant.accept,
        pdfTrailingSlash: variant.trailingSlash,
      });
      try {
        const response = await httpsOnce(plan, agent);
        const type = String(response.contentType || '');
        const looksLikePdf =
          response.status === 200 &&
          /pdf/i.test(type) &&
          String(response.bodyText || '').startsWith('%PDF');
        out.push({
          accept: variant.accept,
          trailingSlash: variant.trailingSlash,
          httpStatus: response.status,
          contentType: type.slice(0, 80) || null,
          looksLikePdf,
          bodyPreview: looksLikePdf
            ? null
            : String(response.bodyText || '')
                .replace(/[A-Za-z0-9+/=]{40,}/g, '[redacted]')
                .slice(0, 400),
        });
      } catch {
        out.push({
          accept: variant.accept,
          trailingSlash: variant.trailingSlash,
          httpStatus: null,
          contentType: null,
          looksLikePdf: false,
          bodyPreview: 'transport_error',
        });
      }
    }
    return out;
  } finally {
    agent.destroy();
  }
}

export { planC6BolepixV2PaymentListWindow };
