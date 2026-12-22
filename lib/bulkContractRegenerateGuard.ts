/**
 * Proteção contratual compartilhada: regeneração em massa (`/api/regenerate`),
 * regeneração individual e primeira gravação do HTML.
 * Só libera contrato vigente, não assinado e sem processo de assinatura.
 * Vale para qualquer perfil, inclusive SUPER_ADMIN.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { contractReplacementBlocked } from '@/lib/contractVersionSwap';
import { isContractSignedForCadastralGuard } from '@/lib/saleCadastralEdit';
import {
  isSaleContractFullySigned,
  resolveCanonicalSaleSignatureStatus,
} from '@/lib/saleContractDashboardStats';

export type BulkRegenerateContractRow = {
  id?: string | null;
  status?: string | null;
  signature_status?: string | null;
  pdf_signed_url?: string | null;
  signed_at?: string | null;
  is_current?: boolean | null;
};

export type BulkRegenerateSignals = {
  /** `contract_signatures.signature_status` de todos os processos do contrato. */
  processStatuses: string[];
  /** Participantes (`contract_signature_parties`) que já assinaram. */
  signedParties: number;
  /** Contrato de origem ou nova versão de revisão formal de vencimentos. */
  inContractRevision: boolean;
};

export const EMPTY_BULK_REGENERATE_SIGNALS: BulkRegenerateSignals = {
  processStatuses: [],
  signedParties: 0,
  inContractRevision: false,
};

export type BulkRegenerateSkipReason =
  | 'signed'
  | 'partially_signed'
  | 'signature_in_progress'
  | 'contract_revision'
  | 'historical_version'
  | 'cancelled';

export type BulkRegenerateDecision =
  | { eligible: true }
  | { eligible: false; reason: BulkRegenerateSkipReason; signed: boolean };

const PARTIAL_SIGNATURE_STATUSES = new Set(['CLIENT_SIGNED', 'PARTIALLY_SIGNED']);
const IN_PROGRESS_SIGNATURE_STATUSES = new Set(['PENDING', 'SENT', 'VIEWED']);

function text(value: unknown): string {
  return String(value ?? '').trim();
}

/** Estado mais avançado entre o espelho do contrato e todos os processos. */
export function canonicalBulkSignatureStatus(
  contract: BulkRegenerateContractRow,
  signals: BulkRegenerateSignals,
): string {
  return signals.processStatuses.reduce(
    (current, process) =>
      resolveCanonicalSaleSignatureStatus({
        signature_status: current,
        process_signature_status: process,
      }),
    text(contract.signature_status).toUpperCase(),
  );
}

export function classifyBulkRegenerateContract(
  contract: BulkRegenerateContractRow,
  signals: BulkRegenerateSignals = EMPTY_BULK_REGENERATE_SIGNALS,
): BulkRegenerateDecision {
  const canonical = canonicalBulkSignatureStatus(contract, signals);
  const fullySigned =
    contractReplacementBlocked(contract)
    || isContractSignedForCadastralGuard(contract.status, contract.signature_status)
    || isSaleContractFullySigned({ status: contract.status, signature_status: canonical })
    || text(contract.signed_at).length > 0;
  if (fullySigned) return { eligible: false, reason: 'signed', signed: true };

  if (signals.signedParties > 0 || PARTIAL_SIGNATURE_STATUSES.has(canonical)) {
    return { eligible: false, reason: 'partially_signed', signed: true };
  }
  if (IN_PROGRESS_SIGNATURE_STATUSES.has(canonical)) {
    return { eligible: false, reason: 'signature_in_progress', signed: false };
  }
  if (signals.inContractRevision) {
    return { eligible: false, reason: 'contract_revision', signed: false };
  }
  const status = text(contract.status).toLowerCase();
  if (contract.is_current === false || status === 'superseded') {
    return { eligible: false, reason: 'historical_version', signed: false };
  }
  if (['cancelado', 'cancelled', 'canceled'].includes(status)) {
    return { eligible: false, reason: 'cancelled', signed: false };
  }
  return { eligible: true };
}

export const CONTRACT_PROTECTION_MESSAGES: Record<BulkRegenerateSkipReason, { code: string; message: string }> = {
  signed: {
    code: 'SIGNED_CONTRACT_PRESERVED',
    message:
      'Contrato assinado não pode ser substituído. O documento original, as assinaturas e o PDF assinado permanecem intactos.',
  },
  partially_signed: {
    code: 'PARTIALLY_SIGNED_CONTRACT_PRESERVED',
    message:
      'Este contrato já tem assinatura de uma das partes. Ele não pode ser substituído; conclua as assinaturas e use o procedimento formal de alteração.',
  },
  signature_in_progress: {
    code: 'SIGNATURE_IN_PROGRESS',
    message:
      'Há uma solicitação de assinatura em andamento para este contrato. Cancele a solicitação antes de regenerar.',
  },
  contract_revision: {
    code: 'CONTRACT_REVISION_LINKED',
    message:
      'Este contrato faz parte de uma alteração formal de vencimentos e não pode ser regenerado isoladamente.',
  },
  historical_version: {
    code: 'HISTORICAL_VERSION_PRESERVED',
    message: 'Somente a versão vigente do contrato pode ser regenerada. As versões anteriores ficam preservadas.',
  },
  cancelled: {
    code: 'CANCELLED_CONTRACT_PRESERVED',
    message: 'Contrato cancelado não pode ser regenerado.',
  },
};

/**
 * Proteção de um contrato lida do banco no momento da chamada.
 * Sem contrato ou sem leitura das assinaturas, a resposta é bloquear.
 */
export async function assessContractProtection(
  admin: SupabaseClient,
  contractId: string,
): Promise<BulkRegenerateDecision> {
  const id = text(contractId);
  if (!id) return { eligible: false, reason: 'signed', signed: true };
  const { data, error } = await admin
    .from('contracts')
    .select(BULK_REGENERATE_GUARD_COLUMNS.join(', '))
    .eq('id', id)
    .maybeSingle();
  if (error || !data) return { eligible: false, reason: 'signed', signed: true };
  let signals: BulkRegenerateSignals;
  try {
    signals = (await loadBulkRegenerateSignals(admin, [id])).get(id) || EMPTY_BULK_REGENERATE_SIGNALS;
  } catch {
    return { eligible: false, reason: 'signed', signed: true };
  }
  return classifyBulkRegenerateContract({ id, ...(data as BulkRegenerateContractRow) }, signals);
}

/** Colunas comparadas no próprio UPDATE: se mudarem durante o lote, nada é gravado. */
export const BULK_REGENERATE_GUARD_COLUMNS = [
  'status',
  'signature_status',
  'pdf_signed_url',
  'signed_at',
  'is_current',
] as const;

const SIGNALS_CHUNK = 150;

function isMissingRelationError(message: string): boolean {
  return /does not exist|schema cache|PGRST205|42P01/i.test(message);
}

async function selectByContractIds(
  admin: SupabaseClient,
  table: string,
  columns: string,
  idColumn: string,
  ids: string[],
  optional: boolean,
): Promise<Array<Record<string, unknown>>> {
  const rows: Array<Record<string, unknown>> = [];
  for (let i = 0; i < ids.length; i += SIGNALS_CHUNK) {
    const chunk = ids.slice(i, i + SIGNALS_CHUNK);
    const { data, error } = await admin.from(table).select(columns).in(idColumn, chunk);
    if (error) {
      if (optional && isMissingRelationError(String(error.message || ''))) return [];
      throw new Error(`BULK_REGENERATE_SIGNALS_FAILED:${table}`);
    }
    rows.push(...((data || []) as unknown as Array<Record<string, unknown>>));
  }
  return rows;
}

/**
 * Lê processos, participantes e revisões dos contratos.
 * Falha de leitura interrompe o lote antes de qualquer gravação.
 */
export async function loadBulkRegenerateSignals(
  admin: SupabaseClient,
  contractIds: string[],
): Promise<Map<string, BulkRegenerateSignals>> {
  const ids = [...new Set(contractIds.filter(Boolean))];
  const map = new Map<string, BulkRegenerateSignals>();
  const get = (id: string) => {
    let entry = map.get(id);
    if (!entry) {
      entry = { processStatuses: [], signedParties: 0, inContractRevision: false };
      map.set(id, entry);
    }
    return entry;
  };
  if (ids.length === 0) return map;

  const processes = await selectByContractIds(
    admin, 'contract_signatures', 'contract_id, signature_status', 'contract_id', ids, false,
  );
  for (const row of processes) {
    const status = text(row.signature_status).toUpperCase();
    if (status) get(text(row.contract_id)).processStatuses.push(status);
  }

  const parties = await selectByContractIds(
    admin, 'contract_signature_parties', 'contract_id, status, signed_at', 'contract_id', ids, true,
  );
  for (const row of parties) {
    if (text(row.status).toUpperCase() === 'SIGNED' || text(row.signed_at)) {
      get(text(row.contract_id)).signedParties += 1;
    }
  }

  for (const column of ['source_contract_id', 'new_contract_id']) {
    const revisions = await selectByContractIds(
      admin, 'sale_contract_revisions', column, column, ids, true,
    );
    for (const row of revisions) {
      const id = text(row[column]);
      if (id) get(id).inContractRevision = true;
    }
  }

  return map;
}
