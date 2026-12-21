/**
 * Listagem de contratos — select enxuto com fallback de schema e tenant/company.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { parseMissingContractColumn } from '@/lib/contractRegeneration';
import { resolveCanonicalSaleSignatureStatus } from '@/lib/saleContractDashboardStats';
import { isTerminationSaleSignature } from '@/lib/saleContractSignatureDocumentType';

/** Colunas confirmadas em migrations — sem generated_html. */
export const CONTRACT_LIST_SELECT_CORE = [
  'id',
  'contract_number',
  'status',
  'signature_status',
  'created_at',
  'customer_id',
  'block_id',
  'project_id',
  'sale_id',
  'tenant_id',
  'project_name_snapshot',
  'version',
  'regenerated_from',
  'broker_id',
  'needs_regenerar',
].join(', ');

/** Colunas opcionais (podem não existir em ambientes legados). */
export const CONTRACT_LIST_OPTIONAL_COLUMNS = [
  'company_id',
  'sale_value',
  'down_payment',
  'installments',
  'customer_name',
  'location_display',
  'plan_type',
  'contract_model',
] as const;

export type ContractsListLoadResult = {
  rows: Record<string, unknown>[];
  selectUsed: string;
  error: string | null;
};

function logContractsList(
  step: string,
  extra?: Record<string, unknown>,
) {
  console.log('[contracts/list]', step, extra ?? {});
}

function buildSelectFromColumns(columns: string[]): string {
  return columns.join(', ');
}

function stripSelectColumn(select: string, column: string): string {
  return select
    .split(',')
    .map((c) => c.trim())
    .filter((c) => c && c !== column)
    .join(', ');
}

async function runContractsSelectQuery(
  supabase: SupabaseClient,
  select: string,
  tenantId: string,
  label: string,
): Promise<{ data: Record<string, unknown>[] | null; error: { message?: string } | null }> {
  const res = await supabase
    .from('contracts')
    .select(select)
    .or(`tenant_id.eq.${tenantId},company_id.eq.${tenantId}`)
    .order('created_at', { ascending: false });

  logContractsList('query', {
    label,
    count: res.data?.length ?? 0,
    error: res.error?.message ?? null,
    code: res.error?.code ?? null,
  });

  return {
    data: (res.data as Record<string, unknown>[] | null) ?? null,
    error: res.error,
  };
}

const CONTRACTS_LIST_SELECT_STORAGE_KEY = 'sv-lotes.contracts-list-select';
let rememberedContractsListSelect: string | null = null;

export function resetContractsListSelectMemory() {
  rememberedContractsListSelect = null;
  try {
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.removeItem(CONTRACTS_LIST_SELECT_STORAGE_KEY);
    }
  } catch {
    /* ambiente sem storage */
  }
}

function readRememberedContractsListSelect(): string | null {
  if (rememberedContractsListSelect) return rememberedContractsListSelect;
  try {
    if (typeof sessionStorage !== 'undefined') {
      rememberedContractsListSelect = sessionStorage.getItem(
        CONTRACTS_LIST_SELECT_STORAGE_KEY,
      );
    }
  } catch {
    rememberedContractsListSelect = null;
  }
  return rememberedContractsListSelect;
}

function acceptContractsListSelect(select: string) {
  rememberedContractsListSelect = select;
  try {
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.setItem(CONTRACTS_LIST_SELECT_STORAGE_KEY, select);
    }
  } catch {
    /* ambiente sem storage */
  }
}

const CONTRACT_LIST_EXCLUDED = new Set(['generated_html']);

/** Monta o select da lista só com colunas que a amostra confirmou. */
export function contractListSelectFromColumnNames(names: readonly string[]): string {
  const present = new Set(names);
  return [
    ...CONTRACT_LIST_SELECT_CORE.split(', ').map((column) => column.trim()),
    ...CONTRACT_LIST_OPTIONAL_COLUMNS,
  ]
    .filter((column) => present.has(column) && !CONTRACT_LIST_EXCLUDED.has(column))
    .join(', ');
}

/**
 * Uma linha revela as colunas reais. O valor não é guardado.
 * Assim a lista não repete a consulta inteira só para descobrir uma coluna ausente.
 */
export async function sampleTableColumnNames(
  supabase: SupabaseClient,
  table: string,
): Promise<string[] | null> {
  const res = await supabase.from(table).select('*').limit(1);
  if (res.error || !Array.isArray(res.data) || !res.data[0]) return null;
  return Object.keys(res.data[0] as Record<string, unknown>);
}

export function selectFromDesiredColumns(
  names: readonly string[] | null,
  desired: readonly string[],
): string {
  if (!names) return desired.filter((column) => column === 'id').join(', ') || 'id';
  const present = new Set(names);
  const columns = desired.filter((column) => present.has(column));
  if (!columns.includes('id') && present.has('id')) columns.unshift('id');
  return columns.length > 0 ? columns.join(', ') : 'id';
}

export async function runContractsSelectWithFallback(
  supabase: SupabaseClient,
  tenantId: string,
): Promise<{ rows: Record<string, unknown>[]; selectUsed: string; error: string | null }> {
  const remembered = readRememberedContractsListSelect();
  if (
    remembered &&
    remembered.includes('contract_number') &&
    remembered.includes('id') &&
    !remembered.includes('generated_html')
  ) {
    const rememberedQuery = await runContractsSelectQuery(
      supabase,
      remembered,
      tenantId,
      'remembered_select',
    );
    if (!rememberedQuery.error) {
      return { rows: rememberedQuery.data ?? [], selectUsed: remembered, error: null };
    }
  }

  const sampled = await sampleTableColumnNames(supabase, 'contracts');
  if (sampled) {
    const select = contractListSelectFromColumnNames(sampled);
    const { data, error } = await runContractsSelectQuery(
      supabase,
      select,
      tenantId,
      'sampled_columns',
    );
    if (!error) {
      acceptContractsListSelect(select);
      return { rows: data ?? [], selectUsed: select, error: null };
    }
    if (error.message?.includes('company_id')) {
      const byTenant = await supabase
        .from('contracts')
        .select(select)
        .eq('tenant_id', tenantId)
        .order('created_at', { ascending: false });
      if (!byTenant.error) {
        acceptContractsListSelect(select);
        return {
          rows: (byTenant.data as Record<string, unknown>[]) ?? [],
          selectUsed: select,
          error: null,
        };
      }
    }
  }

  let select = buildSelectFromColumns([
    ...CONTRACT_LIST_SELECT_CORE.split(', '),
    ...CONTRACT_LIST_OPTIONAL_COLUMNS,
  ]);

  for (let attempt = 0; attempt < 12; attempt++) {
    const { data, error } = await runContractsSelectQuery(
      supabase,
      select,
      tenantId,
      `tenant_or_company_attempt_${attempt + 1}`,
    );

    if (!error) {
      acceptContractsListSelect(select);
      return { rows: data ?? [], selectUsed: select, error: null };
    }

    const missing = parseMissingContractColumn(error.message);
    if (missing && select.includes(missing)) {
      select = stripSelectColumn(select, missing);
      logContractsList('select_fallback', { removed: missing, attempt: attempt + 1 });
      continue;
    }

    if (error.message?.includes('company_id')) {
      logContractsList('company_id_filter_fallback', { tenantId });
      const byTenant = await supabase
        .from('contracts')
        .select(select)
        .eq('tenant_id', tenantId)
        .order('created_at', { ascending: false });

      logContractsList('query', {
        label: 'tenant_id_only',
        count: byTenant.data?.length ?? 0,
        error: byTenant.error?.message ?? null,
      });

      if (!byTenant.error) {
        acceptContractsListSelect(select);
        return { rows: (byTenant.data as Record<string, unknown>[]) ?? [], selectUsed: select, error: null };
      }

      const missingTenant = parseMissingContractColumn(byTenant.error.message);
      if (missingTenant && select.includes(missingTenant)) {
        select = stripSelectColumn(select, missingTenant);
        continue;
      }

      return { rows: [], selectUsed: select, error: byTenant.error.message || 'Falha ao listar contratos.' };
    }

    return { rows: [], selectUsed: select, error: error.message || 'Falha ao listar contratos.' };
  }

  return { rows: [], selectUsed: select, error: 'Não foi possível montar consulta de contratos.' };
}

/**
 * Nova versão de contrato assinado ainda não efetivada (ou cancelada) não é um
 * contrato próprio na listagem: é acessada pelo contrato vigente da venda.
 */
async function excludeUneffectiveRevisionVersions(
  supabase: SupabaseClient,
  rows: Record<string, unknown>[],
): Promise<Record<string, unknown>[]> {
  const ids = rows.map((r) => String(r.id || '').trim()).filter(Boolean);
  if (!ids.length) return rows;
  const hidden = new Set<string>();
  for (let i = 0; i < ids.length; i += 200) {
    const { data, error } = await supabase
      .from('sale_contract_revisions')
      .select('new_contract_id, status')
      .in('new_contract_id', ids.slice(i, i + 200))
      .neq('status', 'APPLIED');
    if (error) return rows;
    for (const row of (data || []) as Array<{ new_contract_id: string | null }>) {
      if (row.new_contract_id) hidden.add(String(row.new_contract_id));
    }
  }
  return hidden.size ? rows.filter((r) => !hidden.has(String(r.id || ''))) : rows;
}

export async function loadContractsListForTenant(
  supabase: SupabaseClient,
  options: {
    tenantId: string | null;
    isPlatformAdmin: boolean;
  },
): Promise<ContractsListLoadResult> {
  const { tenantId, isPlatformAdmin } = options;
  logContractsList('start', { activeTenantId: tenantId, isPlatformAdmin });

  if (!tenantId) {
    if (isPlatformAdmin) {
      const select = CONTRACT_LIST_SELECT_CORE;
      const res = await supabase
        .from('contracts')
        .select(select)
        .order('created_at', { ascending: false });
      logContractsList('query', {
        label: 'admin_sem_filtro',
        count: res.data?.length ?? 0,
        error: res.error?.message ?? null,
      });
      if (res.error) {
        return { rows: [], selectUsed: select, error: res.error.message };
      }
      const adminRows = await excludeUneffectiveRevisionVersions(
        supabase,
        (res.data as Record<string, unknown>[]) ?? [],
      );
      const enrichedAdmin = await enrichContractsListWithProcessSignatureStatus(
        supabase,
        adminRows,
      );
      return {
        rows: enrichedAdmin,
        selectUsed: select,
        error: null,
      };
    }
    return { rows: [], selectUsed: CONTRACT_LIST_SELECT_CORE, error: null };
  }

  const primary = await runContractsSelectWithFallback(supabase, tenantId);
  if (primary.error && primary.rows.length === 0) {
    logContractsList('response', { count: 0, error: primary.error });
    return primary;
  }

  const seen = new Set<string>();
  const merged: Record<string, unknown>[] = [];

  for (const row of primary.rows) {
    const id = String(row.id || '');
    if (id && seen.has(id)) continue;
    if (id) seen.add(id);
    merged.push(row);
  }

  if (primary.selectUsed.includes('company_id')) {
    const { data: byCompanyOnly, error: companyErr } = await supabase
      .from('contracts')
      .select(primary.selectUsed)
      .eq('company_id', tenantId)
      .is('tenant_id', null)
      .order('created_at', { ascending: false });

    if (!companyErr && byCompanyOnly?.length) {
      for (const row of byCompanyOnly as Record<string, unknown>[]) {
        const id = String(row.id || '');
        if (id && seen.has(id)) continue;
        if (id) seen.add(id);
        merged.push(row);
      }
      logContractsList('company_only_rows', { added: byCompanyOnly.length });
    }
  }

  merged.sort((a, b) => {
    const ta = new Date(String(a.created_at || 0)).getTime();
    const tb = new Date(String(b.created_at || 0)).getTime();
    return tb - ta;
  });

  const enriched = await enrichContractsListWithProcessSignatureStatus(
    supabase,
    await excludeUneffectiveRevisionVersions(supabase, merged),
  );

  logContractsList('response', {
    activeTenantId: tenantId,
    count: enriched.length,
    selectUsed: primary.selectUsed,
  });

  return {
    rows: enriched,
    selectUsed: primary.selectUsed,
    error: primary.error,
  };
}

/**
 * Alinha `signature_status` da listagem ao processo eletrônico mais recente
 * (`contract_signatures`), quando o espelho em `contracts` ficou defasado.
 * Não altera status comercial/financeiro — só a fonte canônica de assinatura.
 */
export async function enrichContractsListWithProcessSignatureStatus(
  supabase: SupabaseClient,
  rows: Record<string, unknown>[],
): Promise<Record<string, unknown>[]> {
  const ids = rows
    .map((r) => String(r.id || '').trim())
    .filter(Boolean);
  if (!ids.length) return rows;

  const { data, error } = await supabase
    .from('contract_signatures')
    .select('contract_id, signature_status, created_at, signed_document_type')
    .in('contract_id', ids)
    .order('created_at', { ascending: false });

  if (error) {
    logContractsList('process_signature_enrich_skip', {
      error: error.message,
    });
    return rows;
  }

  const latestByContract = new Map<string, string>();
  for (const row of data || []) {
    if (isTerminationSaleSignature(row as { signed_document_type?: string | null })) {
      continue;
    }
    const cid = String(
      (row as { contract_id?: string }).contract_id || '',
    ).trim();
    if (!cid || latestByContract.has(cid)) continue;
    latestByContract.set(
      cid,
      String((row as { signature_status?: string }).signature_status || ''),
    );
  }

  if (!latestByContract.size) return rows;

  return rows.map((row) => {
    const id = String(row.id || '').trim();
    const processStatus = latestByContract.get(id);
    if (!processStatus) return row;
    const canonical = resolveCanonicalSaleSignatureStatus({
      signature_status: row.signature_status as string | null,
      process_signature_status: processStatus,
    });
    return {
      ...row,
      process_signature_status: processStatus,
      signature_status: canonical || row.signature_status,
    };
  });
}
