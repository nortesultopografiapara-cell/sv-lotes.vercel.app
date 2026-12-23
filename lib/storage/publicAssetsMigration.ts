/**
 * Imagens de identidade visual (logo, assinatura, carimbo, avatar) de company-assets → company-public-assets.
 *
 * - Cópia byte a byte (SHA-256 de origem = destino), sem upsert; o original não é apagado.
 * - Referências trocadas só para imagens com cópia conferida, com a condição de o valor não ter mudado
 *   (MD5 conferido no banco, função storage_reference_swap).
 * - Cada troca fica registrada em storage_reference_updates (valor antigo e novo) na mesma transação,
 *   o que permite reverter.
 * - Contrato com processo de assinatura ou documento congelado nunca é alterado.
 */

import { createHash } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  COMPANY_ASSETS_BUCKET,
  COMPANY_PUBLIC_ASSETS_BUCKET,
  isCompanyVisualAssetPath,
  rewriteLegacyCompanyAssetImageUrls,
} from '@/lib/storage/companyStorageBuckets';

export const STORAGE_REFERENCE_UPDATES_TABLE = 'storage_reference_updates';
/** Troca condicional + auditoria na mesma transação (migration 20261223120000). */
export const STORAGE_REFERENCE_SWAP_RPC = 'storage_reference_swap';

const COMPANY_IMAGE_COLUMNS = [
  'logo_url',
  'signature_url',
  'company_stamp_url',
  'technical_signature_url',
  'technical_stamp_url',
] as const;

export type VisualAssetCopyOutcome =
  | 'COPIADO'
  | 'JA_COPIADO'
  | 'SIMULADO'
  | 'ORIGEM_INDISPONIVEL'
  | 'CONFLITO_DESTINO'
  | 'FALHA_VERIFICACAO';

export type VisualAssetCopyResult = {
  path: string;
  outcome: VisualAssetCopyOutcome;
  sha256?: string;
  size?: number;
  message?: string;
};

export type ReferenceUpdateOutcome = 'ATUALIZADO' | 'SIMULADO' | 'IGNORADO_ASSINADO' | 'NAO_APLICADO' | 'FALHA';

export type ReferenceUpdateResult = {
  table: 'companies' | 'brokers' | 'contracts';
  rowId: string;
  column: string;
  outcome: ReferenceUpdateOutcome;
  paths: string[];
  message?: string;
};

export type PublicAssetsMigrationResult = {
  runId: string;
  dryRun: boolean;
  copies: VisualAssetCopyResult[];
  references: ReferenceUpdateResult[];
  summary: { copies: Record<string, number>; references: Record<string, number> };
};

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function md5Hex(text: string): string {
  return createHash('md5').update(text).digest('hex');
}

async function download(
  admin: SupabaseClient,
  bucket: string,
  path: string,
): Promise<{ bytes: Uint8Array; type: string } | null> {
  const { data, error } = await admin.storage.from(bucket).download(path);
  if (error || !data) return null;
  return { bytes: new Uint8Array(await data.arrayBuffer()), type: data.type || 'application/octet-stream' };
}

/** Imagens de empresa em company-assets (pasta contracts/ fica de fora). */
export async function listLegacyCompanyVisualAssets(admin: SupabaseClient): Promise<string[]> {
  const found: string[] = [];
  const walk = async (prefix: string): Promise<void> => {
    for (let offset = 0; ; offset += 1000) {
      const { data, error } = await admin.storage
        .from(COMPANY_ASSETS_BUCKET)
        .list(prefix, { limit: 1000, offset, sortBy: { column: 'name', order: 'asc' } });
      if (error) throw new Error(`Listagem de ${COMPANY_ASSETS_BUCKET}/${prefix} falhou: ${error.message}`);
      const rows = data ?? [];
      for (const row of rows) {
        const name = String(row.name || '');
        if (!name || name === '.emptyFolderPlaceholder') continue;
        const full = prefix ? `${prefix}/${name}` : name;
        if (!prefix && name === 'contracts') continue;
        if (row.id === null) await walk(full);
        else if (isCompanyVisualAssetPath(full)) found.push(full);
      }
      if (rows.length < 1000) break;
    }
  };
  await walk('');
  return found.sort();
}

export async function copyCompanyVisualAsset(
  admin: SupabaseClient,
  path: string,
  dryRun: boolean,
): Promise<VisualAssetCopyResult> {
  if (!isCompanyVisualAssetPath(path)) {
    return { path, outcome: 'ORIGEM_INDISPONIVEL', message: 'Caminho não é imagem de empresa.' };
  }
  const source = await download(admin, COMPANY_ASSETS_BUCKET, path);
  if (!source || source.bytes.byteLength === 0) return { path, outcome: 'ORIGEM_INDISPONIVEL' };
  const sha256 = sha256Hex(source.bytes);
  const base = { path, sha256, size: source.bytes.byteLength };

  const existing = await download(admin, COMPANY_PUBLIC_ASSETS_BUCKET, path);
  if (existing) {
    return sha256Hex(existing.bytes) === sha256
      ? { ...base, outcome: 'JA_COPIADO' }
      : { ...base, outcome: 'CONFLITO_DESTINO', message: 'Destino já existe com outro conteúdo; nada foi sobrescrito.' };
  }
  if (dryRun) return { ...base, outcome: 'SIMULADO' };

  const { error } = await admin.storage
    .from(COMPANY_PUBLIC_ASSETS_BUCKET)
    .upload(path, Buffer.from(source.bytes), {
      contentType: source.type,
      cacheControl: '3600',
      upsert: false,
    });
  if (error) {
    const again = await download(admin, COMPANY_PUBLIC_ASSETS_BUCKET, path);
    if (!again || sha256Hex(again.bytes) !== sha256) {
      return { ...base, outcome: 'FALHA_VERIFICACAO', message: error.message };
    }
    return { ...base, outcome: 'JA_COPIADO' };
  }
  const stored = await download(admin, COMPANY_PUBLIC_ASSETS_BUCKET, path);
  if (!stored || sha256Hex(stored.bytes) !== sha256) {
    return { ...base, outcome: 'FALHA_VERIFICACAO', message: 'Hash de destino diferente do hash de origem.' };
  }
  return { ...base, outcome: 'COPIADO' };
}

type UpdateCandidate = {
  table: ReferenceUpdateResult['table'];
  rowId: string;
  column: string;
  oldValue: string;
  newValue: string;
  paths: string[];
};

async function applyReferenceUpdate(
  admin: SupabaseClient,
  candidate: UpdateCandidate,
  ctx: { runId: string; actor: string; dryRun: boolean },
): Promise<ReferenceUpdateResult> {
  const base = {
    table: candidate.table,
    rowId: candidate.rowId,
    column: candidate.column,
    paths: candidate.paths,
  };
  if (ctx.dryRun) return { ...base, outcome: 'SIMULADO' };

  const { data, error } = await admin.rpc(STORAGE_REFERENCE_SWAP_RPC, {
    p_run_id: ctx.runId,
    p_table: candidate.table,
    p_row_id: candidate.rowId,
    p_column: candidate.column,
    p_old_md5: md5Hex(candidate.oldValue),
    p_new_value: candidate.newValue,
    p_paths: candidate.paths,
    p_actor: ctx.actor,
  });
  if (error) return { ...base, outcome: 'FALHA', message: error.message || error.code || 'erro sem mensagem' };
  const outcome = String(data || '');
  if (outcome === 'ATUALIZADO' || outcome === 'IGNORADO_ASSINADO') return { ...base, outcome };
  return { ...base, outcome: 'NAO_APLICADO', message: 'Valor mudou desde a leitura.' };
}

function candidateFor(
  table: UpdateCandidate['table'],
  rowId: string,
  column: string,
  value: unknown,
  projectUrl: string,
  copied: ReadonlySet<string>,
): UpdateCandidate | null {
  const oldValue = typeof value === 'string' ? value : '';
  if (!oldValue.includes(`/object/public/${COMPANY_ASSETS_BUCKET}/`)) return null;
  const { text, replaced } = rewriteLegacyCompanyAssetImageUrls(oldValue, projectUrl, copied);
  if (!replaced.length || text === oldValue) return null;
  return { table, rowId, column, oldValue, newValue: text, paths: [...new Set(replaced)] };
}

async function contractHasSignatureEvidence(admin: SupabaseClient, contractId: string): Promise<boolean> {
  const [signatures, frozen] = await Promise.all([
    admin.from('contract_signatures').select('id', { count: 'exact', head: true }).eq('contract_id', contractId),
    admin.from('contract_signature_documents').select('id', { count: 'exact', head: true }).eq('contract_id', contractId),
  ]);
  if (signatures.error || frozen.error) return true;
  return (signatures.count ?? 0) > 0 || (frozen.count ?? 0) > 0;
}

export async function updateLegacyVisualAssetReferences(
  admin: SupabaseClient,
  ctx: { runId: string; actor: string; dryRun: boolean; projectUrl: string; copied: ReadonlySet<string> },
): Promise<ReferenceUpdateResult[]> {
  const like = `%/object/public/${COMPANY_ASSETS_BUCKET}/%`;
  const results: ReferenceUpdateResult[] = [];

  for (const column of COMPANY_IMAGE_COLUMNS) {
    const { data, error } = await admin.from('companies').select(`id, ${column}`).like(column, like);
    if (error) {
      if (/column .* does not exist|42703/i.test(error.message)) continue;
      throw new Error(`Leitura de companies.${column} falhou: ${error.message}`);
    }
    for (const row of (data ?? []) as unknown as Record<string, unknown>[]) {
      const c = candidateFor('companies', String(row.id), column, row[column], ctx.projectUrl, ctx.copied);
      if (c) results.push(await applyReferenceUpdate(admin, c, ctx));
    }
  }

  {
    const { data, error } = await admin.from('brokers').select('id, avatar_url').like('avatar_url', like);
    if (error) throw new Error(`Leitura de brokers.avatar_url falhou: ${error.message}`);
    for (const row of (data ?? []) as Record<string, unknown>[]) {
      const c = candidateFor('brokers', String(row.id), 'avatar_url', row.avatar_url, ctx.projectUrl, ctx.copied);
      if (c) results.push(await applyReferenceUpdate(admin, c, ctx));
    }
  }

  {
    const { data, error } = await admin
      .from('contracts')
      .select('id, signature_status, generated_html')
      .like('generated_html', like);
    if (error) throw new Error(`Leitura de contracts.generated_html falhou: ${error.message}`);
    for (const row of (data ?? []) as Record<string, unknown>[]) {
      const id = String(row.id);
      const c = candidateFor('contracts', id, 'generated_html', row.generated_html, ctx.projectUrl, ctx.copied);
      if (!c) continue;
      if (String(row.signature_status || '').trim() || (await contractHasSignatureEvidence(admin, id))) {
        results.push({ table: 'contracts', rowId: id, column: 'generated_html', outcome: 'IGNORADO_ASSINADO', paths: c.paths });
        continue;
      }
      results.push(await applyReferenceUpdate(admin, c, ctx));
    }
  }

  return results;
}

function countBy<T extends { outcome: string }>(items: T[]): Record<string, number> {
  return items.reduce<Record<string, number>>((acc, item) => {
    acc[item.outcome] = (acc[item.outcome] || 0) + 1;
    return acc;
  }, {});
}

export async function migrateCompanyVisualAssets(
  admin: SupabaseClient,
  options: { runId: string; actor: string; dryRun: boolean; projectUrl: string },
): Promise<PublicAssetsMigrationResult> {
  const paths = await listLegacyCompanyVisualAssets(admin);
  const copies: VisualAssetCopyResult[] = [];
  for (const path of paths) copies.push(await copyCompanyVisualAsset(admin, path, options.dryRun));

  const verified = new Set(
    copies
      .filter((c) => c.outcome === 'COPIADO' || c.outcome === 'JA_COPIADO' || (options.dryRun && c.outcome === 'SIMULADO'))
      .map((c) => c.path),
  );
  const references = await updateLegacyVisualAssetReferences(admin, { ...options, copied: verified });
  return {
    runId: options.runId,
    dryRun: options.dryRun,
    copies,
    references,
    summary: { copies: countBy(copies), references: countBy(references) },
  };
}
