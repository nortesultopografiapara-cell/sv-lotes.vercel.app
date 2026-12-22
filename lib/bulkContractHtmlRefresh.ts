/**
 * Regeneração em massa do HTML persistido — mesma lógica do GET legado de /api/regenerate.
 * Não altera templates (ARAGUAIA / PADRAO / MENESES / RECANTO).
 * Contratos assinados, em assinatura, históricos ou em revisão nunca são regravados.
 */
import { generateContractHTML } from '@/lib/contractTemplate';
import {
  getNextContractNumber,
  isValidStoredContractNumber,
  stripContractNumberPrefix,
} from '@/lib/contractNumber';
import {
  BULK_REGENERATE_GUARD_COLUMNS,
  classifyBulkRegenerateContract,
  EMPTY_BULK_REGENERATE_SIGNALS,
  loadBulkRegenerateSignals,
  type BulkRegenerateContractRow,
  type BulkRegenerateSkipReason,
} from '@/lib/bulkContractRegenerateGuard';
import type { SupabaseClient } from '@supabase/supabase-js';

export type BulkContractRegenerateSummary = {
  analyzedCount: number;
  regeneratedCount: number;
  skippedSignedCount: number;
  skippedProtectedCount: number;
  errorCount: number;
  /** Assinatura surgida durante o lote (inclui os casos que exigem conferência manual). */
  concurrentSignatureCount: number;
  skippedByReason: Record<BulkRegenerateSkipReason, number>;
  errors: Array<{ contractId: string; message: string }>;
  /** Compatibilidade com a resposta anterior: igual a regeneratedCount. */
  updatedCount: number;
};

type ContractRow = Record<string, any>;

const MAX_REPORTED_ERRORS = 50;

function emptySummary(): BulkContractRegenerateSummary {
  return {
    analyzedCount: 0,
    regeneratedCount: 0,
    skippedSignedCount: 0,
    skippedProtectedCount: 0,
    errorCount: 0,
    concurrentSignatureCount: 0,
    skippedByReason: {
      signed: 0,
      partially_signed: 0,
      signature_in_progress: 0,
      contract_revision: 0,
      historical_version: 0,
      cancelled: 0,
    },
    errors: [],
    updatedCount: 0,
  };
}

function guardRow(row: ContractRow): BulkRegenerateContractRow {
  return {
    id: row.id,
    status: row.status,
    signature_status: row.signature_status,
    pdf_signed_url: row.pdf_signed_url,
    signed_at: row.signed_at,
    is_current: row.is_current,
  };
}

async function buildContractHtml(
  supabaseAdmin: SupabaseClient,
  contract: ContractRow,
  generateHtml: typeof generateContractHTML,
): Promise<{ html: string; contractNumber: string; snapshots: Record<string, unknown> }> {
  let fetchedProject = contract.projects;
  const pid = contract.project_id || contract.sales?.project_id || contract.blocks?.project_id;
  if (pid) {
    const { data: pj } = await supabaseAdmin.from('projects').select('*').eq('id', pid).maybeSingle();
    if (pj) fetchedProject = pj;
  }

  const projData = fetchedProject || contract.sales?.projects || contract.blocks?.projects || {};

  const isValid = (val: any) => typeof val === 'string' && val.trim() !== '' && !val.includes('não informad');

  const contractPayloadPartial = {
    project_name_snapshot: isValid(contract.project_name_snapshot) ? contract.project_name_snapshot : (projData.name || null),
    project_city_snapshot: isValid(contract.project_city_snapshot) ? contract.project_city_snapshot : (projData.city || null),
    project_uf_snapshot: isValid(contract.project_uf_snapshot) ? contract.project_uf_snapshot : (projData.uf || null),
    forum_city_snapshot: isValid(contract.forum_city_snapshot) ? contract.forum_city_snapshot : (projData.forum_city || projData.city || null),
  };

  // O número novo só é gravado junto com o HTML, na gravação condicionada.
  const contractNumber = isValidStoredContractNumber(contract.contract_number)
    ? stripContractNumberPrefix(contract.contract_number)
    : await getNextContractNumber(
        supabaseAdmin,
        contract.tenant_id || contract.company_id || '',
        contract.company_id || contract.tenant_id || '',
      );

  const updatedContract: ContractRow = {
    ...contract,
    ...contractPayloadPartial,
    contract_number: contractNumber,
  };

  let receipts_sum = 0;
  let finance_receipts: Array<Record<string, unknown>> = [];
  if (contract.sale_id) {
    const { data: recs } = await supabaseAdmin.from('finance_receipts').select('amount, due_date, installment_number, status').eq('sale_id', contract.sale_id).neq('status', 'cancelled');
    if (recs && recs.length) {
      finance_receipts = recs;
      receipts_sum = recs.reduce((a: number, b: any) => a + Number(b.amount || 0), 0);
    }
  }

  let tenantData = {};
  if (contract.tenant_id) {
    const { data: t } = await supabaseAdmin.from('companies').select('*').eq('id', contract.tenant_id).maybeSingle();
    if (t) tenantData = t;
  }

  const html = generateHtml({
    tenant: tenantData,
    customer: updatedContract.customers || (updatedContract.customer_id ? { id: updatedContract.customer_id } : {}),
    project: projData,
    block: updatedContract.blocks || updatedContract.sales?.blocks || {},
    sale: { ...(updatedContract.sales || {}), receipts_sum, finance_receipts },
    financeReceipts: finance_receipts,
    contractSnapshot: updatedContract,
    contractDate: updatedContract.created_at,
  } as Parameters<typeof generateContractHTML>[0]);

  return { html, contractNumber, snapshots: contractPayloadPartial };
}

/** UPDATE condicionado ao estado lido: assinatura simultânea faz a gravação não acontecer. */
async function writeIfUnchanged(
  supabaseAdmin: SupabaseClient,
  contract: ContractRow,
  patch: Record<string, unknown>,
): Promise<{ written: boolean; error?: string }> {
  let query: any = supabaseAdmin.from('contracts').update(patch).eq('id', contract.id);
  const tenantId = String(contract.tenant_id || '').trim();
  if (tenantId) query = query.eq('tenant_id', tenantId);
  for (const column of BULK_REGENERATE_GUARD_COLUMNS) {
    if (!(column in contract)) continue;
    const value = contract[column];
    query = value === null || value === undefined ? query.is(column, null) : query.eq(column, value);
  }
  const { data, error } = await query.select('id');
  if (error) return { written: false, error: String(error.message || 'update failed') };
  return { written: Array.isArray(data) && data.length === 1 };
}

async function reclassifyFromDatabase(
  supabaseAdmin: SupabaseClient,
  contractId: string,
) {
  const { data } = await supabaseAdmin
    .from('contracts')
    .select(BULK_REGENERATE_GUARD_COLUMNS.join(', '))
    .eq('id', contractId)
    .maybeSingle();
  const signals = await loadBulkRegenerateSignals(supabaseAdmin, [contractId]);
  return classifyBulkRegenerateContract(
    { id: contractId, ...((data as BulkRegenerateContractRow | null) || {}) },
    signals.get(contractId) || EMPTY_BULK_REGENERATE_SIGNALS,
  );
}

export async function refreshAllContractGeneratedHtml(
  supabaseAdmin: SupabaseClient,
  options: { generateHtml?: typeof generateContractHTML } = {},
): Promise<BulkContractRegenerateSummary> {
  const generateHtml = options.generateHtml || generateContractHTML;
  const { data: contracts, error } = await supabaseAdmin.from('contracts').select(`
    *,
    customers:customer_id(*),
    sales:sale_id(*, projects:project_id(*), blocks:block_id(*)),
    projects:project_id(*),
    blocks:block_id(*, projects:project_id(*))
  `);

  if (error) {
    throw new Error('REGENERATE_SELECT_FAILED');
  }

  const rows = (contracts || []) as ContractRow[];
  const summary = emptySummary();
  summary.analyzedCount = rows.length;

  const signalsById = await loadBulkRegenerateSignals(
    supabaseAdmin,
    rows.map((row) => String(row.id || '')),
  );

  const skip = (reason: BulkRegenerateSkipReason, signed: boolean, concurrent = false) => {
    summary.skippedByReason[reason] += 1;
    if (signed) summary.skippedSignedCount += 1;
    else summary.skippedProtectedCount += 1;
    if (concurrent) summary.concurrentSignatureCount += 1;
  };
  const fail = (contractId: string, message: string) => {
    summary.errorCount += 1;
    if (summary.errors.length < MAX_REPORTED_ERRORS) summary.errors.push({ contractId, message });
  };

  for (const contract of rows) {
    const contractId = String(contract.id || '');
    const decision = classifyBulkRegenerateContract(
      guardRow(contract),
      signalsById.get(contractId) || EMPTY_BULK_REGENERATE_SIGNALS,
    );
    if (!decision.eligible) {
      skip(decision.reason, decision.signed);
      continue;
    }

    try {
      const built = await buildContractHtml(supabaseAdmin, contract, generateHtml);

      const recheck = await reclassifyFromDatabase(supabaseAdmin, contractId);
      if (!recheck.eligible) {
        skip(recheck.reason, recheck.signed, true);
        continue;
      }

      const write = await writeIfUnchanged(supabaseAdmin, contract, {
        generated_html: built.html,
        contract_number: built.contractNumber,
        ...built.snapshots,
      });
      if (write.error) {
        fail(contractId, write.error);
        continue;
      }
      if (!write.written) {
        const after = await reclassifyFromDatabase(supabaseAdmin, contractId);
        if (!after.eligible) skip(after.reason, after.signed, true);
        else fail(contractId, 'CONTRACT_CHANGED_DURING_BULK');
        continue;
      }

      // Não se regrava contrato que passou a ter assinatura: não há como saber qual versão o signatário viu.
      const afterWrite = await reclassifyFromDatabase(supabaseAdmin, contractId);
      if (!afterWrite.eligible && afterWrite.signed) {
        summary.concurrentSignatureCount += 1;
        fail(contractId, 'CONCURRENT_SIGNATURE_REVIEW_REQUIRED');
        continue;
      }

      summary.regeneratedCount += 1;
    } catch (err) {
      fail(contractId, err instanceof Error ? err.message : String(err));
    }
  }

  summary.updatedCount = summary.regeneratedCount;
  return summary;
}
