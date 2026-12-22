/**
 * Regeneração de contratos de venda com histórico de versões.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { mergeCustomerData } from '@/lib/customerIdentity';
import {
  assertCustomerValidForContract,
  validateCustomerForContract,
} from '@/lib/validateCustomerForContract';
import { loadCustomerForSaleContract } from '@/lib/loadCustomerForSaleContract';
import { logLotAuditEvent, lotAuditContextFromBlock } from '@/lib/lotAudit';
import { generateContractHTML } from '@/lib/contractTemplate';
import { tryBuildLfEstrelaCustomSaleHtml } from '@/lib/lfEstrelaSaleContract';
import {
  applyEffectiveContractModelToTenant,
  isRecantoPrimaveraContractModel,
  resolveSaleContractModelFromContext,
} from '@/lib/contractModel';
import { copyTerminationPolicyPersistFromSale } from '@/lib/contract-termination/snapshot';
import { embedRecantoContractSignatureInHtml } from '@/lib/recantoPrimaveraContractAssets';
import {
  diagnoseContractBalloonAddons,
  loadSaleBalloonRows,
  replaceSaleBalloonInstallments,
} from '@/lib/saleBalloonRepository';
import {
  resolveSaleBalloonPlan,
  type SaleBalloonFormConfig,
} from '@/lib/saleBalloonInstallments';
import {
  enrichSaleWithBrokerForContract,
} from '@/lib/saleBrokerSnapshot';
import {
  ensureValidContractNumber,
  isValidStoredContractNumber,
} from '@/lib/contractNumber';
import {
  getNormalizedLotMeasuresDisplay,
  normalizeBlockForContractRegeneration,
} from '@/lib/blockLotNormalize';
import { resolveLotMeasuresFromBlock } from '@/lib/lotChanfre';
import {
  auditMissingCompanyFields,
  formatClassicSellerInstallationText,
  normalizeSellerFromCompany,
} from '@/lib/contractSeller';

const PLATFORM_ADMIN_ROLES = new Set([
  'SUPER_ADMIN',
  'MASTER',
  'MASTER_ADMIN',
  'MASTER-ADMIN',
]);

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Colunas aceitas para persistir HTML (ordem de preferência). */
const CONTRACT_HTML_STORAGE_COLUMNS = [
  'generated_html',
  'contract_html',
  'content',
  'html',
] as const;

import {
  contractHtmlLooksLikeFullBody,
  logContractHtmlGlobal,
  loadContractRowForHtmlAccess,
  readStoredContractHtml,
  resolveStoredContractHtmlMeta,
  shouldLoadProjectBlocksForContract,
} from '@/lib/contractHtmlGlobal';
import { fetchAllBlocksForProject } from '@/lib/blocksFetchAll';
import { contractReplacementBlocked } from '@/lib/contractVersionSwap';
import {
  assessContractProtection,
  CONTRACT_PROTECTION_MESSAGES,
} from '@/lib/bulkContractRegenerateGuard';

export {
  CONTRACT_HTML_READ_COLUMNS,
  readStoredContractHtml,
  resolveStoredContractHtmlMeta,
  measureContractHtmlColumns,
  contractHtmlLooksLikeFullBody,
  loadContractRowForHtmlAccess,
  shouldLoadProjectBlocksForContract,
  logContractHtmlGlobal,
} from '@/lib/contractHtmlGlobal';

/** Nunca enviar no insert/update — ausente em vários ambientes de produção. */
const CONTRACT_HTML_SKIP_COLUMNS = new Set(['html_content']);

/** Detecta coluna ausente (PostgREST e Postgres nativo). */
export function parseMissingContractColumn(
  errorMessage?: string | null,
): string | null {
  if (!errorMessage) return null;
  const patterns = [
    /Could not find the '(\w+)' column/i,
    /column (?:contracts\.)?["']?(\w+)["']? does not exist/i,
    /column "(\w+)" of relation "contracts" does not exist/i,
  ];
  for (const re of patterns) {
    const m = errorMessage.match(re);
    if (m?.[1]) return m[1];
  }
  return null;
}

/**
 * Monta campos de HTML para insert sem html_content.
 * Usa a coluna já presente no contrato-fonte, se houver.
 */
export function buildRegeneratedContractHtmlFields(
  html: string,
  sourceContract?: Record<string, unknown> | null,
): Record<string, unknown> {
  if (sourceContract && typeof sourceContract === 'object') {
    for (const col of CONTRACT_HTML_STORAGE_COLUMNS) {
      if (col in sourceContract) {
        return { [col]: html };
      }
    }
  }
  return { generated_html: html };
}

function stripPayloadColumn(
  payload: Record<string, unknown>,
  missingCol: string,
  op: 'insert' | 'update',
): Record<string, unknown> {
  if (missingCol === 'html_content') {
    console.warn('REGENERATE_HTML_COLUMN_MISSING', { column: missingCol, op });
    if (op === 'insert') {
      console.warn('REGENERATE_INSERT_RETRY_WITHOUT_HTML_CONTENT');
    }
  }
  const { [missingCol]: _removed, ...rest } = payload;
  return rest;
}

function attachHtmlToContractRow(
  row: Record<string, unknown>,
  html: string,
): Record<string, unknown> {
  const hasStoredHtml = CONTRACT_HTML_STORAGE_COLUMNS.some((col) => {
    const v = row[col];
    return typeof v === 'string' && v.trim().length > 0;
  });
  if (hasStoredHtml) return row;
  return { ...row, generated_html: html };
}

/** Select legado — preferir loadContractRowForHtmlAccess (select *). */
export const CONTRACT_HTML_PREVIEW_SELECT =
  'id, generated_html, html_content, contract_html, content, html, tenant_id, company_id, needs_regenerar';

/**
 * Carrega contrato para preview HTML (fast path).
 * Usa select('*') para compatibilidade global com schema legado.
 */
export async function loadContractHtmlPreviewRow(
  supabase: SupabaseClient,
  contractId: string,
): Promise<Record<string, unknown>> {
  const startedAt = Date.now();
  try {
    const contract = await loadContractRowForHtmlAccess(supabase, contractId);
    const meta = resolveStoredContractHtmlMeta(contract);
    logContractHtmlGlobal('global-html', 'load_preview_row', {
      ms: Date.now() - startedAt,
      contractId: contract.id,
      tenant_id: contract.tenant_id || contract.company_id,
      htmlColumn: meta.column,
      htmlLength: meta.length,
      hasBody: meta.html ? contractHtmlLooksLikeFullBody(meta.html) : false,
    });
    return contract;
  } catch (err) {
    const receivedId = String(contractId || '').trim();
    logContractHtmlGlobal('global-html', 'load_preview_row_error', {
      ms: Date.now() - startedAt,
      receivedId,
      message: err instanceof Error ? err.message : String(err),
    });
    throw new ContractNotFoundError(receivedId, {
      detail: err instanceof Error ? err.message : 'Contrato não encontrado.',
    });
  }
}

export class ContractNotFoundError extends Error {
  readonly receivedId: string;
  readonly lookup: 'id' | 'contract_number';
  readonly supabaseCode?: string;
  readonly supabaseMessage?: string;

  constructor(
    receivedId: string,
    options?: {
      lookup?: 'id' | 'contract_number';
      supabaseCode?: string;
      supabaseMessage?: string;
      detail?: string;
    },
  ) {
    super(options?.detail || 'Contrato não encontrado.');
    this.name = 'ContractNotFoundError';
    this.receivedId = receivedId;
    this.lookup = options?.lookup || 'id';
    this.supabaseCode = options?.supabaseCode;
    this.supabaseMessage = options?.supabaseMessage;
  }
}

function isUuid(value: string): boolean {
  return UUID_RE.test(String(value || '').trim());
}

export type RegenerationSession = {
  contractTenantId: string;
  activeTenantId: string;
  callerRole: string;
  /** Dados confirmados no formulário da venda — prevalecem sobre o cadastro recarregado. */
  customerFormOverlay?: Record<string, unknown> | null;
};

/** Empresa do contrato deve ser a mesma da sessão logada (ou impersonação ativa). */
export function resolveRegenerationSession(
  contract: Record<string, unknown>,
  options: {
    callerTenantId: string | null;
    callerRole: string;
    impersonatingTenantId?: string | null;
  },
): RegenerationSession {
  const contractTenantId = String(
    contract.tenant_id || contract.company_id || '',
  ).trim();
  if (!contractTenantId) {
    throw new Error('Contrato sem tenant_id — não é possível identificar a empresa.');
  }

  const role = String(options.callerRole || '').toUpperCase();
  const isPlatformAdmin = PLATFORM_ADMIN_ROLES.has(role);

  let activeTenantId = String(
    options.callerTenantId || contractTenantId || '',
  ).trim();

  if (isPlatformAdmin && options.impersonatingTenantId) {
    activeTenantId = String(options.impersonatingTenantId).trim();
  }

  if (!activeTenantId) {
    throw new Error(
      'Empresa logada não identificada. Faça login novamente ou selecione a empresa no painel.',
    );
  }

  if (activeTenantId !== contractTenantId) {
    throw new Error(
      `Este contrato pertence a outra empresa (tenant ${contractTenantId}). Sessão ativa: ${activeTenantId}.`,
    );
  }

  return { contractTenantId, activeTenantId, callerRole: role };
}

export type ContractRegenerateValidation = {
  ok: boolean;
  missing: string[];
  error?: string;
};

export type SaleContractVersionRow = {
  id: string;
  contract_number: string;
  version: number;
  status: string;
  generated_html?: string | null;
  pdf_url?: string | null;
  created_at: string;
  regenerated_at?: string | null;
  regenerated_by?: string | null;
  regenerated_from?: string | null;
  superseded_by?: string | null;
  is_current?: boolean | null;
};

export function enrichBlockForContract(
  block: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  if (!block || typeof block !== 'object') return {};

  console.log('REGENERATE_LOT_RAW_DATA', block);

  const normalized = normalizeBlockForContractRegeneration(block);
  const lotMeasures = resolveLotMeasuresFromBlock(normalized);
  const display = getNormalizedLotMeasuresDisplay(normalized);

  const enriched = {
    ...normalized,
    frente:
      lotMeasures.sides.frente ??
      normalized.frente ??
      display.frente,
    Fundo:
      lotMeasures.sides.fundo ??
      normalized.Fundo ??
      display.fundo,
    fundo:
      lotMeasures.sides.fundo ??
      normalized.fundo ??
      display.fundo,
    'Lado Dir.':
      lotMeasures.sides.ladoDireito ??
      normalized['Lado Dir.'] ??
      display.ladoDireito,
    'Lado Esq.':
      lotMeasures.sides.ladoEsquerdo ??
      normalized['Lado Esq.'] ??
      display.ladoEsquerdo,
    lado_direito:
      lotMeasures.sides.ladoDireito ??
      normalized.lado_direito ??
      display.ladoDireito,
    lado_esquerdo:
      lotMeasures.sides.ladoEsquerdo ??
      normalized.lado_esquerdo ??
      display.ladoEsquerdo,
    chanfre: lotMeasures.chanfre?.total ?? null,
    chanfre_segments: lotMeasures.chanfre?.segments ?? [],
  };

  console.log('REGENERATE_LOT_MEASURES_NORMALIZED', {
    display,
    resolved: lotMeasures.sides,
    chanfre: lotMeasures.chanfre,
    enriched: {
      frente: enriched.frente,
      fundo: enriched.fundo,
      lado_direito: enriched.lado_direito,
      lado_esquerdo: enriched.lado_esquerdo,
    },
  });

  return enriched;
}

/** Carrega bloco/lote por ID — select('*') para compatibilidade com schema de produção. */
export async function fetchBlockForContractRegeneration(
  supabase: SupabaseClient,
  blockId: string,
  tenantId: string,
): Promise<Record<string, unknown>> {
  const { data, error } = await supabase
    .from('blocks')
    .select('*')
    .eq('id', blockId)
    .maybeSingle();

  if (error) {
    console.warn('REGENERATE_BLOCK_QUERY_WARN', {
      blockId,
      message: error.message,
      code: error.code,
    });
    return {};
  }

  if (!data) {
    console.warn('REGENERATE_BLOCK_NOT_FOUND', { blockId, tenantId });
    return {};
  }

  const row = data as Record<string, unknown>;
  const rowTenant = row.tenant_id ? String(row.tenant_id) : '';
  if (rowTenant && rowTenant !== tenantId) {
    throw new Error(
      `Lote não pertence à empresa do contrato (tenant ${tenantId}).`,
    );
  }
  if (!rowTenant) {
    console.warn('REGENERATE_ENTITY_LEGACY_NO_TENANT', {
      table: 'blocks',
      id: blockId,
      tenantId,
    });
  }

  return row;
}

function isValidSnapshot(val: unknown): boolean {
  return (
    typeof val === 'string' &&
    val.trim() !== '' &&
    !val.includes('não informad')
  );
}

export function validateSaleContractRegeneration(ctx: {
  contract: Record<string, unknown>;
  customer: Record<string, unknown> | null;
  sale: Record<string, unknown> | null;
  block: Record<string, unknown> | null;
  project: Record<string, unknown> | null;
  tenant: Record<string, unknown> | null;
}): ContractRegenerateValidation {
  const missing: string[] = [];
  const contract = ctx.contract;
  if (!contract?.id) missing.push('Contrato');
  if (!ctx.sale?.id && !contract.sale_id) missing.push('Venda');
  if (!ctx.customer?.id && !contract.customer_id) missing.push('Cliente');
  if (!ctx.block?.id && !contract.block_id) missing.push('Lote');
  const hasProject =
    !!ctx.project?.id ||
    !!contract.project_id ||
    !!(ctx.sale as Record<string, unknown>)?.project_id ||
    !!(ctx.block as Record<string, unknown>)?.project_id;
  if (!hasProject) missing.push('Projeto');
  if (
    !ctx.tenant?.id &&
    !contract.tenant_id &&
    !contract.company_id
  ) {
    missing.push('Empresa');
  }

  const customerValidation = validateCustomerForContract(ctx.customer);
  if (!customerValidation.valid) {
    missing.push(...customerValidation.missingRequired);
  }

  if (missing.length) {
    return {
      ok: false,
      missing,
      error: `Dados insuficientes para regenerar:\n${missing.map((m) => `• ${m}`).join('\n')}`,
    };
  }
  return { ok: true, missing: [] };
}

/**
 * Busca contrato por UUID (id) ou, em fallback, por contract_number.
 * Usa select('*') para não falhar quando colunas opcionais não existem no schema.
 */
export async function loadSaleContractContext(
  supabase: SupabaseClient,
  contractId: string,
): Promise<Record<string, unknown>> {
  const receivedId = String(contractId || '').trim();
  console.log('REGENERATE_ID_RECEIVED', receivedId);

  if (!receivedId) {
    throw new ContractNotFoundError(receivedId, { detail: 'ID do contrato vazio.' });
  }

  const runLookup = async (
    field: 'id' | 'contract_number',
    value: string,
  ) => {
    const { data, error } = await supabase
      .from('contracts')
      .select('*')
      .eq(field, value)
      .maybeSingle();

    console.log('CONTRACT_QUERY_RESULT', {
      field,
      value,
      found: !!data,
      error: error?.message,
      code: error?.code,
      id: (data as Record<string, unknown> | null)?.id,
      contract_number: (data as Record<string, unknown> | null)?.contract_number,
      tenant_id: (data as Record<string, unknown> | null)?.tenant_id,
      company_id: (data as Record<string, unknown> | null)?.company_id,
    });
    console.log('CONTRACT_EXISTS', !!data);

    if (error) {
      console.error('CONTRACT_QUERY_ERROR', {
        field,
        value,
        code: error.code,
        message: error.message,
        details: error.details,
        hint: error.hint,
      });
      throw new ContractNotFoundError(receivedId, {
        lookup: field,
        supabaseCode: error.code,
        supabaseMessage: error.message,
        detail: `Erro ao buscar contrato: ${error.message}`,
      });
    }

    return data as Record<string, unknown> | null;
  };

  let contract: Record<string, unknown> | null = null;

  if (isUuid(receivedId)) {
    contract = await runLookup('id', receivedId);
  }

  if (!contract) {
    console.warn('REGENERATE_CONTRACT_FALLBACK_NUMBER', { receivedId });
    contract = await runLookup('contract_number', receivedId);
  }

  if (!contract && !isUuid(receivedId)) {
    contract = await runLookup('id', receivedId);
  }

  if (!contract) {
    throw new ContractNotFoundError(receivedId, {
      detail: 'Contrato não encontrado.',
    });
  }

  if (!contract.tenant_id && contract.company_id) {
    contract.tenant_id = contract.company_id;
  }

  return contract;
}

/**
 * Carrega entidade por ID; se tiver tenant_id, deve coincidir com o contrato.
 * Registros legados sem tenant_id são aceitos quando o contrato já referencia o ID.
 */
async function fetchScopedEntity(
  supabase: SupabaseClient,
  table: 'sales' | 'customers' | 'blocks' | 'projects',
  id: string,
  tenantId: string,
  label: string,
): Promise<Record<string, unknown>> {
  const { data, error } = await supabase
    .from(table)
    .select('*')
    .eq('id', id)
    .maybeSingle();

  if (error) {
    throw new Error(`Erro ao carregar ${label}: ${error.message}`);
  }
  if (!data) {
    console.warn('REGENERATE_ENTITY_NOT_FOUND', { table, id, tenantId });
    return {};
  }

  const row = data as Record<string, unknown>;
  const rowTenant = row.tenant_id ? String(row.tenant_id) : '';
  if (rowTenant && rowTenant !== tenantId) {
    throw new Error(
      `${label} não pertence à empresa do contrato (tenant ${tenantId}).`,
    );
  }
  if (!rowTenant) {
    console.warn('REGENERATE_ENTITY_LEGACY_NO_TENANT', { table, id, tenantId });
  }

  return row;
}

/** Empresa vendedora: exclusivamente pelo tenant_id do contrato (= empresa logada). */
async function fetchCompanyForTenant(
  supabase: SupabaseClient,
  tenantId: string,
): Promise<Record<string, unknown>> {
  console.log('REGENERATE_COMPANY_START', { tenantId });

  const { data, error } = await supabase
    .from('companies')
    .select('*')
    .eq('id', tenantId)
    .single();

  if (error || !data) {
    console.error('REGENERATE_COMPANY_NOT_FOUND', {
      tenantId,
      message: error?.message,
    });
    throw new Error(
      `Empresa não encontrada para tenant_id=${tenantId}. ${error?.message || ''}`.trim(),
    );
  }

  const company = data as Record<string, unknown>;
  console.log('REGENERATE_COMPANY_FOUND', {
    id: company.id,
    fantasy_name: company.fantasy_name,
    razao_social: company.razao_social,
    city: company.city,
    state: company.state,
  });

  const missingFields = auditMissingCompanyFields(company);
  if (missingFields.length > 0) {
    console.warn('REGENERATE_COMPANY_MISSING_FIELDS', missingFields);
  }

  console.log('REGENERATE_COMPANY_DATA', company);
  return company;
}

/** Persiste HTML gerado no contrato com fallback de colunas ausentes. */
export async function persistGeneratedContractHtml(
  supabase: SupabaseClient,
  contractId: string,
  html: string,
  sourceContract?: Record<string, unknown> | null,
): Promise<boolean> {
  const { contractReplacementBlocked } = await import('@/lib/contractVersionSwap');
  if (contractReplacementBlocked(sourceContract || {})) {
    logContractHtmlGlobal('global-html', 'persist_blocked_signed', { contractId });
    return false;
  }
  if (!sourceContract) {
    const { data: existing } = await supabase
      .from('contracts')
      .select('id, status, signature_status, pdf_signed_url')
      .eq('id', contractId)
      .maybeSingle();
    if (existing && contractReplacementBlocked(existing)) {
      logContractHtmlGlobal('global-html', 'persist_blocked_signed', { contractId });
      return false;
    }
  }
  const protection = await assessContractProtection(supabase, contractId);
  if (!protection.eligible) {
    logContractHtmlGlobal('global-html', 'persist_blocked_protected', { contractId, reason: protection.reason });
    return false;
  }
  const fields = buildRegeneratedContractHtmlFields(html, sourceContract);
  try {
    await updateContractRowWithFallback(supabase, contractId, {
      ...fields,
      needs_regenerar: false,
    });
    logContractHtmlGlobal('global-html', 'persist_ok', {
      contractId,
      columns: Object.keys(fields),
    });
    return true;
  } catch (err) {
    logContractHtmlGlobal('global-html', 'persist_failed', {
      contractId,
      message: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

async function updateContractRowWithFallback(
  supabase: SupabaseClient,
  contractId: string,
  payload: Record<string, unknown>,
): Promise<void> {
  let cleaned: Record<string, unknown> = { ...payload };

  for (let attempt = 0; attempt < 25; attempt++) {
    const { error } = await supabase
      .from('contracts')
      .update(cleaned)
      .eq('id', contractId);

    if (!error) return;

    const missingCol = parseMissingContractColumn(error.message);
    if (missingCol && missingCol in cleaned) {
      cleaned = stripPayloadColumn(cleaned, missingCol, 'update');
      console.warn('[REGENERATE] update retry sem coluna', missingCol);
      continue;
    }

    throw new Error(error.message);
  }
}

async function insertRegeneratedContractRow(
  supabase: SupabaseClient,
  payload: Record<string, unknown>,
  htmlForResponse?: string,
): Promise<Record<string, unknown>> {
  let cleaned: Record<string, unknown> = Object.fromEntries(
    Object.entries(payload).filter(
      ([key, v]) =>
        v !== undefined && !CONTRACT_HTML_SKIP_COLUMNS.has(key),
    ),
  );

  for (let attempt = 0; attempt < 25; attempt++) {
    const { data, error } = await supabase
      .from('contracts')
      .insert([cleaned])
      .select('*')
      .single();

    if (!error && data) {
      const row = data as Record<string, unknown>;
      return htmlForResponse
        ? attachHtmlToContractRow(row, htmlForResponse)
        : row;
    }

    const missingCol = parseMissingContractColumn(error?.message);
    if (missingCol && missingCol in cleaned) {
      cleaned = stripPayloadColumn(cleaned, missingCol, 'insert');
      console.warn('[REGENERATE] insert retry sem coluna', missingCol);
      continue;
    }

    throw new Error(error?.message || 'Falha ao criar nova versão do contrato');
  }

  throw new Error('Falha ao criar nova versão do contrato após várias tentativas');
}

export async function listSaleContractVersions(
  supabase: SupabaseClient,
  saleId: string,
): Promise<SaleContractVersionRow[]> {
  let { data, error } = await supabase
    .from('contracts')
    .select('*')
    .eq('sale_id', saleId)
    .order('version', { ascending: false });

  if (error?.message?.match(/version|Could not find/i)) {
    ({ data, error } = await supabase
      .from('contracts')
      .select('*')
      .eq('sale_id', saleId)
      .order('created_at', { ascending: false }));
  }

  if (error) {
    console.warn('[CONTRACT_VERSIONS]', error.message);
    return [];
  }

  const rows = (data || []) as SaleContractVersionRow[];
  return rows.sort(
    (a, b) =>
      Number(b.version) - Number(a.version) ||
      new Date(b.created_at).getTime() - new Date(a.created_at).getTime(),
  );
}

/**
 * Cronograma autorizado ainda não aplicado ao financeiro (nova versão de
 * contrato assinado). Sem overrides, a regeneração usa só os dados do banco.
 */
export type FreshContractScheduleOverrides = {
  receiptDueDatesById?: Record<string, string>;
  sale?: Record<string, unknown>;
};

/** Busca entidades atuais no banco — isoladas por tenant_id; sem HTML/PDF antigo. */
export async function loadFreshRegenerationEntities(
  supabase: SupabaseClient,
  contract: Record<string, unknown>,
  session: RegenerationSession,
  overrides?: FreshContractScheduleOverrides,
) {
  const tenantId = session.contractTenantId;
  const customerId = contract.customer_id as string | undefined;
  const saleId = contract.sale_id as string | undefined;

  const company = await fetchCompanyForTenant(supabase, tenantId);

  let sale: Record<string, unknown> = {};
  if (saleId) {
    sale = await fetchScopedEntity(supabase, 'sales', saleId, tenantId, 'Venda');
  }
  if (overrides?.sale) {
    sale = { ...sale, ...overrides.sale };
  }

  let customer: Record<string, unknown> = {};
  if (customerId) {
    customer = await loadCustomerForSaleContract(supabase, {
      customerId,
      tenantId,
    });
  }
  if (session.customerFormOverlay && Object.keys(session.customerFormOverlay).length) {
    customer = mergeCustomerData(session.customerFormOverlay, customer);
  }

  let receipts_sum = 0;
  let finance_receipts: Array<Record<string, unknown>> = [];
  if (saleId) {
    let recQuery = supabase
      .from('finance_receipts')
      .select('id, amount, due_date, status, installment_number, schedule_group')
      .eq('sale_id', saleId)
      .neq('status', 'cancelado');
    recQuery = recQuery.eq('tenant_id', tenantId);
    let { data: recs, error: recErr } = await recQuery;

    if (recErr?.message?.includes('schedule_group')) {
      const withoutGroup = await supabase
        .from('finance_receipts')
        .select('id, amount, due_date, status, installment_number')
        .eq('sale_id', saleId)
        .neq('status', 'cancelado')
        .eq('tenant_id', tenantId);
      recs = withoutGroup.data
        ? withoutGroup.data.map((row) => ({ ...row, schedule_group: null }))
        : null;
      recErr = withoutGroup.error;
    }

    if (recErr?.message?.includes('tenant_id')) {
      const fallback = await supabase
        .from('finance_receipts')
        .select('id, amount, due_date, status, installment_number')
        .eq('sale_id', saleId)
        .neq('status', 'cancelado');
      recs = fallback.data
        ? fallback.data.map((row) => ({ ...row, schedule_group: null }))
        : null;
      recErr = fallback.error;
    }

    const dueOverrides = overrides?.receiptDueDatesById;
    if (recErr && dueOverrides) {
      throw new Error('Não foi possível carregar as parcelas para gerar a nova versão do contrato.');
    }
    if (recErr) {
      console.warn('REGENERATE_RECEIPTS_LOAD', recErr.message);
    } else if (recs?.length) {
      finance_receipts = dueOverrides
        ? (recs as Array<Record<string, unknown>>).map((row) => {
            const next = dueOverrides[String(row.id || '')];
            return next ? { ...row, due_date: next } : row;
          })
        : (recs as Array<Record<string, unknown>>);
      receipts_sum = recs.reduce(
        (a, b) => a + Number((b as { amount?: number }).amount || 0),
        0,
      );
    }
  }

  const blockId =
    (contract.block_id as string) ||
    (sale.block_id as string) ||
    undefined;

  let block: Record<string, unknown> = {};
  if (blockId) {
    block = await fetchBlockForContractRegeneration(
      supabase,
      blockId,
      tenantId,
    );
  }

  sale = await enrichSaleWithBrokerForContract(supabase, sale, {
    contract,
    block,
  });

  const projectId =
    (contract.project_id as string) ||
    (sale.project_id as string) ||
    (block.project_id as string) ||
    undefined;

  let project: Record<string, unknown> = {};
  if (projectId) {
    project = await fetchScopedEntity(
      supabase,
      'projects',
      projectId,
      tenantId,
      'Projeto',
    );
  }

  const seller = normalizeSellerFromCompany(company);
  const sellerText = formatClassicSellerInstallationText(seller);
  console.log('REGENERATE_SELLER_TEXT', sellerText);
  console.log('REGENERATE_CONTRACT_CUSTOMER_DATA', customer);
  console.log('REGENERATE_CONTRACT_SALE_DATA', { ...sale, receipts_sum });

  let projectBlocks: Array<Record<string, unknown>> = [];
  let streetGuides: Array<Record<string, unknown>> = [];
  if (
    projectId &&
    (shouldLoadProjectBlocksForContract(company) ||
      shouldLoadProjectBlocksForContract(project))
  ) {
    const [blocksFetch, guidesRes] = await Promise.all([
      fetchAllBlocksForProject(supabase, projectId, {
        select: '*',
        applyTenant: false,
      }),
      supabase.from('street_guides').select('*').eq('project_id', projectId),
    ]);
    projectBlocks = blocksFetch.rows as Array<Record<string, unknown>>;
    streetGuides = (guidesRes.data || []) as Array<Record<string, unknown>>;
    logContractHtmlGlobal('global-regenerate', 'project_blocks_loaded', {
      projectId,
      blocksCount: projectBlocks.length,
      guidesCount: streetGuides.length,
    });
  }

  return {
    company,
    customer,
    sale,
    block: enrichBlockForContract(block),
    project,
    receipts_sum,
    finance_receipts,
    seller,
    projectBlocks,
    streetGuides,
  };
}

export async function buildFreshSaleContractHtml(
  supabase: SupabaseClient,
  contract: Record<string, unknown>,
  session: RegenerationSession,
  overrides?: FreshContractScheduleOverrides,
): Promise<{
  html: string;
  contractNumber: string;
  contractPayloadPartial: Record<string, unknown>;
  customer: Record<string, unknown>;
  sale: Record<string, unknown>;
  block: Record<string, unknown>;
  project: Record<string, unknown>;
  tenant: Record<string, unknown>;
  receipts_sum: number;
}> {
  const fresh = await loadFreshRegenerationEntities(supabase, contract, session, overrides);
  const {
    company,
    customer,
    sale,
    block,
    project,
    receipts_sum,
    finance_receipts,
    projectBlocks,
    streetGuides,
  } = fresh;

  const tenantBase = {
    ...company,
    id: session.contractTenantId,
  };
  const effectiveModel = resolveSaleContractModelFromContext({
    saleModel: sale.contract_model,
    contractModel: contract.contract_model,
    projectModel: project.contract_model,
    projectName: project.name,
    companyModel: company.contract_model,
  });
  const tenant = applyEffectiveContractModelToTenant(
    tenantBase,
    effectiveModel.model,
  );
  console.log('REGENERATE_CONTRACT_MODEL', {
    model: effectiveModel.model,
    source: effectiveModel.source,
  });
  const saleWithId = {
    ...sale,
    id: (sale.id as string) || (contract.sale_id as string),
    contract_model: effectiveModel.model,
  };
  // Identificador real da venda — obrigatório para balões/regeneração.
  // (Bug: saleId era referenciado sem declaração → "saleId is not defined".)
  const saleId =
    String(saleWithId.id || contract.sale_id || '').trim() || null;
  const customerWithId = {
    ...mergeCustomerData(customer, sale, contract.customers as Record<string, unknown>),
    id: (customer.id as string) || (contract.customer_id as string),
  };
  const blockWithId = {
    ...block,
    id: (block.id as string) || (contract.block_id as string),
  };
  const projectWithId = {
    ...project,
    id: (project.id as string) || (contract.project_id as string),
  };

  const projData = projectWithId;
  const contractPayloadPartial = {
    project_name_snapshot: (projData.name as string) || null,
    project_city_snapshot: (projData.city as string) || null,
    project_uf_snapshot: (projData.uf as string) || null,
    forum_city_snapshot:
      (projData.forum_city as string) || (projData.city as string) || null,
  };

  let contractNumber = String(contract.contract_number || '');
  if (!isValidStoredContractNumber(contractNumber)) {
    contractNumber = await ensureValidContractNumber(supabase, {
      id: contract.id as string,
      contract_number: contractNumber,
      tenant_id: contract.tenant_id as string,
      company_id: (contract.company_id || contract.tenant_id) as string,
    });
  }

  console.log('REGENERATE_TEMPLATE_USED', 'current_contract_template');

  assertCustomerValidForContract(customerWithId);

  const balloonRows = saleId
    ? await loadSaleBalloonRows(supabase, saleId)
    : [];
  const balloonDiag = diagnoseContractBalloonAddons({
    sale: saleWithId as Record<string, unknown>,
    tableRows: balloonRows,
  });
  const balloonAddons = balloonDiag.selectedAddons;
  console.log('REGENERATE_BALLOON_ADDONS', {
    saleId,
    configAddons: balloonDiag.configAddons,
    tableAddons: balloonDiag.tableAddons,
    selectedSource: balloonDiag.selectedSource,
    selectedAddons: balloonDiag.selectedAddons,
    balloonConfig: balloonDiag.balloonConfig,
    tableCount: balloonRows.length,
    addonCount: balloonAddons.length,
    addonNumbers: balloonAddons.map((a) => a.installment_number),
  });

  // Se a tabela estiver poluída (ex.: 47 linhas) e a config tiver os balões reais,
  // regrava a tabela a partir da config — sem tocar em finance_receipts.
  // Nunca aborta a regeneração se o repair falhar.
  if (
    saleId &&
    balloonDiag.selectedSource === 'balloon_config' &&
    balloonAddons.length > 0 &&
    balloonRows.length !== balloonAddons.length
  ) {
    try {
      const plan = resolveSaleBalloonPlan({
        useBalloon: true,
        installmentsCount: Math.max(
          1,
          Number(saleWithId.installments_count) || balloonAddons.length,
        ),
        contractValue:
          Number(saleWithId.total_value) ||
          Number(saleWithId.agreed_price) ||
          0,
        config:
          (saleWithId.balloon_config as SaleBalloonFormConfig | null) || {
            mode: 'MANUAL',
            manualCount: balloonAddons.length,
            manualRows: balloonAddons.map((a) => ({
              installmentNumber: String(a.installment_number),
              additionalAmount: String(a.additional_amount),
              dueDate: '',
            })),
          },
      });
      if (plan.enabled && plan.items.length === balloonAddons.length) {
        await replaceSaleBalloonInstallments(supabase, saleId, plan);
        console.warn('REGENERATE_BALLOON_TABLE_REPAIRED', {
          saleId,
          from: balloonRows.length,
          to: plan.items.length,
        });
      }
    } catch (repairErr) {
      console.warn('REGENERATE_BALLOON_TABLE_REPAIR_FAILED', {
        saleId,
        message: repairErr instanceof Error ? repairErr.message : String(repairErr),
      });
    }
  }

  let html: string;
  try {
    const customLf = await tryBuildLfEstrelaCustomSaleHtml(supabase, {
      companyId: session.contractTenantId,
      projectId: String(projectWithId.id || ''),
      company,
      customer: customerWithId,
      sale: saleWithId,
      project: projData,
      lot: blockWithId,
      contract: {
        contract_number: contractNumber,
        ...contractPayloadPartial,
      },
      receipts: finance_receipts,
      formOverlay: session.customerFormOverlay || null,
    });
    if (customLf) {
      html = customLf.html;
      console.log('REGENERATE_TEMPLATE_USED', 'lf_estrela_custom_published', {
        modelId: customLf.modelId,
        version: customLf.version,
      });
    } else {
      html = generateContractHTML({
        tenant,
        customer: customerWithId,
        project: projData,
        block: blockWithId,
        sale: {
          ...saleWithId,
          receipts_sum,
          finance_receipts,
        },
        financeReceipts: finance_receipts,
        balloonAddons,
        contractSnapshot: {
          contract_number: contractNumber,
          ...contractPayloadPartial,
        },
        projectBlocks,
        streetGuides,
        manualConfrontants: null,
      });
    }
  } catch (genErr) {
    console.error('REGENERATE_HTML_GENERATE_FAILED', {
      saleId,
      selectedSource: balloonDiag.selectedSource,
      selectedAddons: balloonDiag.selectedAddons,
      configAddons: balloonDiag.configAddons,
      tableAddons: balloonDiag.tableAddons,
      message: genErr instanceof Error ? genErr.message : String(genErr),
    });
    throw genErr;
  }

  if (isRecantoPrimaveraContractModel(tenant)) {
    html = await embedRecantoContractSignatureInHtml(html, tenant);
  }

  const qtyMatch = html.match(/Quantidade:\s*<strong>(\d+)<\/strong>/i)?.[1] || null;
  console.log('REGENERATE_HTML_GENERATED', {
    contractNumber,
    htmlLength: html.length,
    tenantId: session.contractTenantId,
    balloonQtyInHtml: qtyMatch,
    selectedSource: balloonDiag.selectedSource,
    selectedCount: balloonAddons.length,
  });

  return {
    html,
    contractNumber,
    contractPayloadPartial,
    customer: customerWithId,
    sale: saleWithId,
    block: blockWithId,
    project: projData,
    tenant,
    receipts_sum,
  };
}

export async function regenerateSaleContract(
  supabase: SupabaseClient,
  params: {
    contractId: string;
    regeneratedByUserId?: string | null;
    session: RegenerationSession;
  },
): Promise<{
  oldContract: SaleContractVersionRow;
  newContract: SaleContractVersionRow;
  versions: SaleContractVersionRow[];
}> {
  console.log('REGENERATE_CONTRACT_START', {
    contractId: params.contractId,
    tenantId: params.session.contractTenantId,
  });
  console.log('CONTRACT_REGENERATE_CLICK', { contractId: params.contractId });

  const contract = await loadSaleContractContext(supabase, params.contractId);
  const saleId = contract.sale_id as string;
  const tenantId = params.session.contractTenantId;

  if (!saleId) {
    throw new Error('Contrato sem sale_id — não é possível regenerar.');
  }

  console.log('CONTRACT_REGENERATE_LOAD_DATA', {
    contractId: params.contractId,
    saleId,
    tenantId,
    activeTenantId: params.session.activeTenantId,
  });

  const {
    html,
    contractNumber,
    contractPayloadPartial,
    customer,
    sale,
    block,
    project,
    tenant,
    receipts_sum,
  } = await buildFreshSaleContractHtml(supabase, contract, params.session);

  const { assessGeneratedContractViability, assertGeneratedContractViable } =
    await import('@/lib/contractGenerationGuard');
  const viability = assessGeneratedContractViability({
    html,
    sale,
    block,
    receiptsSum: receipts_sum,
  });
  if (!viability.ok) {
    console.error('CONTRACT_REGENERATE_BLOCKED', {
      contractId: params.contractId,
      reasons: viability.reasons,
    });
    assertGeneratedContractViable(viability);
  }

  const validation = validateSaleContractRegeneration({
    contract,
    customer,
    sale,
    block,
    project,
    tenant,
  });
  if (!validation.ok) {
    throw new Error(validation.error || 'Validação falhou');
  }

  const existingVersions = await listSaleContractVersions(supabase, saleId);
  const maxVersion = existingVersions.reduce(
    (max, row) => Math.max(max, Number(row.version) || 0),
    Number(contract.version) || 0,
  );
  const newVersion = maxVersion + 1;
  const now = new Date().toISOString();

  console.log('CONTRACT_REGENERATE_OLD_VERSION', {
    id: contract.id,
    version: maxVersion,
  });

  if (contractReplacementBlocked(contract)) {
    throw new Error('Contrato assinado não pode ser substituído. A versão vigente permanece.');
  }
  const protection = await assessContractProtection(supabase, String(contract.id || ''));
  if (!protection.eligible) {
    throw new Error(CONTRACT_PROTECTION_MESSAGES[protection.reason].message);
  }

  const htmlFields = buildRegeneratedContractHtmlFields(html, contract);
  const replacement = await supabase.rpc('replace_current_contract_version', {
    p_source_id: contract.id,
    p_row: {
      tenant_id: tenantId,
      company_id: tenantId,
      sale_id: saleId,
      customer_id: contract.customer_id,
      project_id:
        contract.project_id ||
        sale.project_id ||
        (block.id as string) ||
        null,
      block_id: contract.block_id || block.id || sale.block_id,
      broker_id: contract.broker_id || sale.broker_id || null,
      contract_number: contractNumber,
      ...htmlFields,
      pdf_url: null,
      status: 'ativo',
      is_current: true,
      needs_regenerar: false,
      version: newVersion,
      regenerated_from: contract.id,
      regenerated_at: now,
      regenerated_by: params.regeneratedByUserId || null,
      sale_value: sale.total_value ?? sale.agreed_price ?? contract.sale_value,
      down_payment: sale.down_payment ?? contract.down_payment,
      installments: sale.installments_count ?? contract.installments,
      contract_model:
        tenant.contract_model ||
        sale.contract_model ||
        contract.contract_model ||
        null,
      ...contractPayloadPartial,
      ...copyTerminationPolicyPersistFromSale(sale),
      created_at: now,
    },
  });
  const replacementError = String(replacement.error?.message || '');
  const replacementCode = String((replacement.error as { code?: string } | null)?.code || '');
  if (
    replacementCode === 'PGRST202'
    || /schema cache|could not find the function/i.test(replacementError)
  ) {
    throw new Error('A troca segura de versão ainda não está visível para o aplicativo. A versão vigente permanece.');
  }
  if (replacement.error) {
    throw new Error(replacementError || 'A regeneração não foi concluída. A versão vigente permanece.');
  }
  const replaced = (replacement.data || {}) as { ok?: boolean; id?: string; version?: number };
  if (replaced.ok !== true || !replaced.id) {
    throw new Error('A regeneração não foi concluída. A versão vigente permanece.');
  }
  const { data: inserted, error: insertedError } = await supabase
    .from('contracts')
    .select('*')
    .eq('id', replaced.id)
    .single();
  if (insertedError || !inserted) {
    throw new Error(insertedError?.message || 'A nova versão não foi localizada depois da gravação.');
  }
  const newRow = attachHtmlToContractRow(inserted as Record<string, unknown>, html);
  const persistedVersion = Number(replaced.version || newRow.version || newVersion);

  if (contract.block_id || block.id) {
    await supabase
      .from('blocks')
      .update({ contract_id: newRow.id })
      .eq('id', (contract.block_id || block.id) as string);
  }

  if (saleId && newRow.id) {
    const { error: saleLinkErr } = await supabase
      .from('sales')
      .update({ contract_id: newRow.id })
      .eq('id', saleId);
    if (saleLinkErr) {
      console.warn('[REGENERATE] sales.contract_id', saleLinkErr.message);
    }
  }

  const versions = await listSaleContractVersions(supabase, saleId);

  console.log('CONTRACT_REGENERATE_NEW_VERSION', {
    id: newRow.id,
    version: newVersion,
  });
  console.log('REGENERATE_PDF_GENERATED', {
    mode: 'client_html2pdf',
    contractId: newRow.id,
    note: 'PDF é gerado no navegador a partir do HTML atualizado (generated_html).',
  });
  console.log('REGENERATE_CONTRACT_SUCCESS', newRow);
  console.log('CONTRACT_REGENERATE_SUCCESS', {
    oldId: contract.id,
    newId: newRow.id,
    version: newVersion,
  });

  void logLotAuditEvent(supabase, {
    ...lotAuditContextFromBlock(block, {
      companyId: tenantId,
      projectId: (contract.project_id as string) ?? null,
      saleId,
      contractId: newRow.id as string,
    }),
    userId: params.regeneratedByUserId ?? null,
    action: 'contract_regenerated',
    title: 'Contrato regenerado',
    description: `Contrato nº ${contractNumber} (versão ${newVersion})`,
    oldData: { contract_id: contract.id, version: maxVersion },
    newData: { contract_id: newRow.id, version: newVersion },
    source: 'contract_flow',
  });

  return {
    oldContract: {
      ...(contract as unknown as SaleContractVersionRow),
      status: 'superseded',
      superseded_by: newRow.id,
    },
    newContract: newRow as SaleContractVersionRow,
    versions,
  };
}
