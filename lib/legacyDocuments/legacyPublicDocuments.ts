/**
 * PDFs contratuais legados no bucket público `company-assets` (`contracts/**`).
 *
 * Cópia privada não destrutiva: os bytes encontrados são gravados em `sale-documents`
 * (documentos das vendas) ou em `saas-contracts` (contratos administrativos do Master SaaS),
 * num caminho endereçado pelo SHA-256, conferidos e só então registrados.
 * Nada é regenerado, movido ou excluído; contratos, assinaturas e financeiro não mudam.
 * O hash prova apenas os bytes encontrados, não o conteúdo na data da assinatura.
 */

import { createHash } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { SAAS_CONTRACTS_BUCKET } from '@/lib/storage/companyStorageBuckets';

export const LEGACY_PUBLIC_SOURCE_BUCKET = 'company-assets';
export const LEGACY_PUBLIC_SOURCE_PREFIX = 'contracts';
export const LEGACY_PRIVATE_COPY_BUCKET = 'sale-documents';
export const LEGACY_SAAS_COPY_BUCKET = SAAS_CONTRACTS_BUCKET;

/** Contratos do Master SaaS não se misturam com os documentos das vendas das imobiliárias. */
export function legacyCopyBucketForKind(kind: string): string {
  return kind === 'saas' ? LEGACY_SAAS_COPY_BUCKET : LEGACY_PRIVATE_COPY_BUCKET;
}
export const LEGACY_COPIES_TABLE = 'legacy_public_document_copies';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NO_OWNER_FOLDER = '00000000-0000-0000-0000-000000000000';

export type LegacyLinkStatus =
  | 'REFERENCIADO_SAAS'
  | 'REFERENCIADO_REVISAO'
  | 'NOME_COM_PROCESSO_ASSINADO'
  | 'NOME_SEM_PROCESSO_ASSINADO'
  | 'AMBIGUO'
  | 'SEM_VINCULO';

export type LegacySourceObject = { path: string; size: number | null };

export type LegacySourceParts = { kind: string; owner: string; rest: string };

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** `contracts/{tipo}/{dono}/{resto}`; null fora do prefixo ou com segmentos inválidos. */
export function parseLegacySourcePath(path: string): LegacySourceParts | null {
  const segments = String(path || '').split('/');
  if (segments.length < 4 || segments[0] !== LEGACY_PUBLIC_SOURCE_PREFIX) return null;
  if (segments.some((s) => s === '' || s === '.' || s === '..')) return null;
  return { kind: segments[1], owner: segments[2], rest: segments.slice(3).join('/') };
}

export function legacyOwnerFolder(owner: string): string {
  return UUID.test(owner) ? owner.toLowerCase() : NO_OWNER_FOLDER;
}

/** Caminho da cópia privada: único por bytes, nunca reaproveitado para conteúdo diferente. */
export function buildLegacyCopyPath(parts: LegacySourceParts, sha256: string): string {
  const restBase = parts.rest.replace(/\.pdf$/i, '').replace(/[^A-Za-z0-9._/-]+/g, '_');
  const kind = parts.kind.replace(/[^A-Za-z0-9_-]+/g, '_');
  return `${legacyOwnerFolder(parts.owner)}/contracts/legacy-public/${kind}/${restBase}/${sha256}.pdf`;
}

async function downloadBytes(admin: SupabaseClient, bucket: string, path: string): Promise<Uint8Array | null> {
  const { data, error } = await admin.storage.from(bucket).download(path);
  if (error || !data) return null;
  return new Uint8Array(await data.arrayBuffer());
}

const PUBLIC_READ_TIMEOUT_MS = 30000;

async function storageObjectMetadata(
  admin: SupabaseClient,
  bucket: string,
  path: string,
): Promise<{ size: number; md5: string } | null> {
  const slash = path.lastIndexOf('/');
  const folder = path.slice(0, slash);
  const name = path.slice(slash + 1);
  const { data, error } = await admin.storage.from(bucket).list(folder, { limit: 100, search: name });
  if (error) return null;
  const row = (data || []).find((r) => r.name === name && r.id != null);
  const meta = (row?.metadata || {}) as { size?: number; eTag?: string };
  const size = Number(meta.size);
  const md5 = String(meta.eTag || '').replace(/"/g, '').toLowerCase();
  if (!Number.isInteger(size) || size <= 0 || !/^[0-9a-f]{32}$/.test(md5)) return null;
  return { size, md5 };
}

/**
 * Leitura de um original legado pela URL pública do próprio projeto, usada só quando a service role
 * não entrega os bytes. Aceita apenas PDF com tamanho e MD5 iguais aos metadados do objeto no Storage.
 * Depois que o bucket deixa de ser público, a URL não responde e o item continua indisponível.
 */
export async function readLegacySourceViaPublicUrl(
  admin: SupabaseClient,
  path: string,
  projectUrl: string | undefined = process.env.NEXT_PUBLIC_SUPABASE_URL,
  fetchImpl: typeof fetch = fetch,
): Promise<Uint8Array | null> {
  if (!parseLegacySourcePath(path) || !projectUrl) return null;
  let url: URL;
  try {
    const project = new URL(projectUrl);
    if (project.protocol !== 'https:' || !project.hostname.endsWith('.supabase.co')) return null;
    const encoded = path.split('/').map(encodeURIComponent).join('/');
    url = new URL(`/storage/v1/object/public/${LEGACY_PUBLIC_SOURCE_BUCKET}/${encoded}`, project.origin);
  } catch {
    return null;
  }
  const meta = await storageObjectMetadata(admin, LEGACY_PUBLIC_SOURCE_BUCKET, path);
  if (!meta) return null;
  let bytes: Uint8Array;
  try {
    const response = await fetchImpl(url, { redirect: 'manual', signal: AbortSignal.timeout(PUBLIC_READ_TIMEOUT_MS) });
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => undefined);
      return null;
    }
    bytes = new Uint8Array(await response.arrayBuffer());
  } catch {
    return null;
  }
  if (bytes.byteLength !== meta.size) return null;
  if (Buffer.from(bytes.subarray(0, 5)).toString('latin1') !== '%PDF-') return null;
  if (createHash('md5').update(bytes).digest('hex') !== meta.md5) return null;
  return bytes;
}

async function readLegacySourceBytes(
  admin: SupabaseClient,
  path: string,
): Promise<{ bytes: Uint8Array; viaPublicUrl: boolean } | null> {
  const direct = await downloadBytes(admin, LEGACY_PUBLIC_SOURCE_BUCKET, path);
  if (direct && direct.byteLength > 0) return { bytes: direct, viaPublicUrl: false };
  const viaPublic = await readLegacySourceViaPublicUrl(admin, path);
  return viaPublic ? { bytes: viaPublic, viaPublicUrl: true } : null;
}

/** Lista recursiva de `company-assets/contracts/**` pela service role. */
export async function listLegacyPublicContractObjects(admin: SupabaseClient): Promise<LegacySourceObject[]> {
  const out: LegacySourceObject[] = [];
  const queue = [LEGACY_PUBLIC_SOURCE_PREFIX];
  while (queue.length) {
    const folder = queue.shift()!;
    for (let offset = 0; ; offset += 1000) {
      const { data, error } = await admin.storage
        .from(LEGACY_PUBLIC_SOURCE_BUCKET)
        .list(folder, { limit: 1000, offset, sortBy: { column: 'name', order: 'asc' } });
      if (error) throw new Error(`Falha ao listar ${folder}: ${error.message}`);
      const rows = data || [];
      for (const row of rows) {
        const full = `${folder}/${row.name}`;
        if (row.id == null) queue.push(full);
        else out.push({ path: full, size: Number((row.metadata as { size?: number } | null)?.size ?? null) || null });
      }
      if (rows.length < 1000) break;
    }
  }
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

function safeContractName(contractNumber: unknown): string {
  return String(contractNumber || 'contrato').replace(/[^\w-]+/g, '_');
}

/** Vínculo por referência explícita ou convenção de nome. Só leitura. */
export async function classifyLegacyLink(
  admin: SupabaseClient,
  path: string,
): Promise<{ status: LegacyLinkStatus; contractIds: string[]; companyContractIds: string[]; revisionIds: string[] }> {
  const parts = parseLegacySourcePath(path);
  const empty = { contractIds: [] as string[], companyContractIds: [] as string[], revisionIds: [] as string[] };
  if (!parts) return { status: 'SEM_VINCULO', ...empty };

  if (parts.kind === 'saas') {
    const { data } = await admin
      .from('company_contracts')
      .select('id')
      .or(`pdf_signed_url.ilike.%${path}%,contract_url.ilike.%${path}%`);
    const ids = (data || []).map((r: { id: string }) => r.id);
    return { status: ids.length ? 'REFERENCIADO_SAAS' : 'SEM_VINCULO', ...empty, companyContractIds: ids };
  }

  if (parts.kind === 'sale-signed-archive') {
    const { data } = await admin.from('sale_contract_revisions').select('id').eq('source_signed_pdf_path', path);
    const ids = (data || []).map((r: { id: string }) => r.id);
    return { status: ids.length ? 'REFERENCIADO_REVISAO' : 'SEM_VINCULO', ...empty, revisionIds: ids };
  }

  if (!UUID.test(parts.owner) || (parts.kind !== 'sale-signed' && parts.kind !== 'sale-physical')) {
    return { status: 'SEM_VINCULO', ...empty };
  }
  const { data: contracts } = await admin
    .from('contracts')
    .select('id, contract_number, version, tenant_id, company_id')
    .or(`tenant_id.eq.${parts.owner},company_id.eq.${parts.owner}`);
  type Candidate = {
    id: string;
    contract_number: string | null;
    version: number | null;
    tenant_id: string | null;
    company_id: string | null;
  };
  const matches = ((contracts || []) as Candidate[]).filter((c) => {
    if (String(c.tenant_id || c.company_id || '').toLowerCase() !== parts.owner.toLowerCase()) return false;
    const safe = safeContractName(c.contract_number);
    if (parts.kind === 'sale-signed') {
      const v = Number(c.version);
      const suffix = Number.isInteger(v) && v > 1 ? `-v${v}` : '';
      return parts.rest === `${safe}${suffix}.pdf`;
    }
    return parts.rest === `${safe}.pdf` || parts.rest === `${safe}/${c.id}.pdf`;
  });
  const contractIds = matches.map((c) => c.id);
  if (contractIds.length === 0) return { status: 'SEM_VINCULO', ...empty };
  if (contractIds.length > 1) return { status: 'AMBIGUO', ...empty, contractIds };
  const { count } = await admin
    .from('contract_signatures')
    .select('id', { count: 'exact', head: true })
    .eq('contract_id', contractIds[0])
    .in('signature_status', ['SIGNED', 'signed']);
  return { status: (count || 0) > 0 ? 'NOME_COM_PROCESSO_ASSINADO' : 'NOME_SEM_PROCESSO_ASSINADO', ...empty, contractIds };
}

export type LegacyCopyOutcome =
  | 'COPIADO'
  | 'JA_COPIADO'
  | 'RETOMADO'
  | 'CONFLITO_DESTINO'
  | 'ORIGEM_INDISPONIVEL'
  | 'FALHA_VERIFICACAO'
  | 'FALHA_REGISTRO'
  | 'SIMULADO';

export type LegacyCopyItemResult = {
  path: string;
  outcome: LegacyCopyOutcome;
  sha256?: string;
  size?: number;
  destPath?: string;
  linkStatus?: LegacyLinkStatus;
  message?: string;
};

export type LegacyCopyOptions = {
  runId: string;
  actor: string;
  dryRun?: boolean;
  limit?: number;
  paths?: string[];
  /** Teste de interrupção: grava o objeto e para antes do registro. */
  stopAfterUploadFor?: string;
};

async function registeredCopy(admin: SupabaseClient, path: string, sha256: string) {
  const { data, error } = await admin
    .from(LEGACY_COPIES_TABLE)
    .select('id, dest_bucket, dest_path, dest_sha256')
    .eq('source_bucket', LEGACY_PUBLIC_SOURCE_BUCKET)
    .eq('source_path', path)
    .eq('source_sha256', sha256)
    .maybeSingle();
  if (error) throw new Error(`Registro de cópias indisponível: ${error.message}`);
  return data as { id: string; dest_bucket: string; dest_path: string; dest_sha256: string } | null;
}

export async function copyLegacyPublicDocument(
  admin: SupabaseClient,
  path: string,
  options: LegacyCopyOptions,
): Promise<LegacyCopyItemResult> {
  const parts = parseLegacySourcePath(path);
  if (!parts) return { path, outcome: 'ORIGEM_INDISPONIVEL', message: 'Caminho fora do padrão contracts/{tipo}/{dono}/...' };

  const read = await readLegacySourceBytes(admin, path);
  if (!read) return { path, outcome: 'ORIGEM_INDISPONIVEL' };
  const source = read.bytes;
  const sha256 = sha256Hex(source);
  const destPath = buildLegacyCopyPath(parts, sha256);
  const destBucket = legacyCopyBucketForKind(parts.kind);
  const base = {
    path,
    sha256,
    size: source.byteLength,
    destPath,
    ...(read.viaPublicUrl
      ? { message: 'Origem lida pela URL pública do projeto; tamanho e MD5 conferidos com o Storage.' }
      : {}),
  };

  const already = await registeredCopy(admin, path, sha256);
  if (already) {
    const stored = await downloadBytes(admin, already.dest_bucket, already.dest_path);
    if (!stored || sha256Hex(stored) !== sha256) {
      return { ...base, outcome: 'FALHA_VERIFICACAO', message: 'Cópia registrada ausente ou divergente.' };
    }
    return { ...base, outcome: 'JA_COPIADO' };
  }

  const link = await classifyLegacyLink(admin, path);
  if (options.dryRun) return { ...base, outcome: 'SIMULADO', linkStatus: link.status };

  let resumed = false;
  const { error: uploadError } = await admin.storage
    .from(destBucket)
    .upload(destPath, Buffer.from(source), { contentType: 'application/pdf', upsert: false });
  if (uploadError) {
    const existing = await downloadBytes(admin, destBucket, destPath);
    if (!existing) return { ...base, outcome: 'FALHA_REGISTRO', linkStatus: link.status, message: uploadError.message };
    if (sha256Hex(existing) !== sha256) {
      return { ...base, outcome: 'CONFLITO_DESTINO', linkStatus: link.status, message: 'Destino já existe com outro conteúdo; nada foi sobrescrito.' };
    }
    resumed = true;
  }

  if (options.stopAfterUploadFor === path) {
    throw new Error('INTERRUPCAO_SIMULADA');
  }

  const stored = await downloadBytes(admin, destBucket, destPath);
  if (!stored || sha256Hex(stored) !== sha256) {
    return { ...base, outcome: 'FALHA_VERIFICACAO', linkStatus: link.status, message: 'Hash de destino diferente do hash de origem.' };
  }

  const { error: insertError } = await admin.from(LEGACY_COPIES_TABLE).insert({
    owner_folder: legacyOwnerFolder(parts.owner),
    source_bucket: LEGACY_PUBLIC_SOURCE_BUCKET,
    source_path: path,
    source_kind: parts.kind,
    source_size: source.byteLength,
    source_sha256: sha256,
    dest_bucket: destBucket,
    dest_path: destPath,
    dest_sha256: sha256Hex(stored),
    link_status: link.status,
    linked_contract_ids: link.contractIds,
    linked_company_contract_ids: link.companyContractIds,
    linked_revision_ids: link.revisionIds,
    run_id: options.runId,
    copied_by: options.actor,
  });
  if (insertError) {
    if (await registeredCopy(admin, path, sha256)) return { ...base, outcome: 'JA_COPIADO', linkStatus: link.status };
    return { ...base, outcome: 'FALHA_REGISTRO', linkStatus: link.status, message: insertError.message };
  }
  return { ...base, outcome: resumed ? 'RETOMADO' : 'COPIADO', linkStatus: link.status };
}

export async function copyLegacyPublicDocuments(
  admin: SupabaseClient,
  options: LegacyCopyOptions,
): Promise<{
  runId: string;
  total: number;
  remaining: number;
  results: LegacyCopyItemResult[];
  summary: Record<string, number>;
}> {
  let listed: LegacySourceObject[];
  if (options.paths?.length) {
    listed = options.paths.map((path) => ({ path, size: null }));
  } else {
    const all = await listLegacyPublicContractObjects(admin);
    const copied = new Set<string>();
    for (let from = 0; ; from += 1000) {
      const { data, error } = await admin
        .from(LEGACY_COPIES_TABLE)
        .select('source_path')
        .eq('source_bucket', LEGACY_PUBLIC_SOURCE_BUCKET)
        .range(from, from + 999);
      if (error) throw new Error(`Registro de cópias indisponível: ${error.message}`);
      for (const row of data || []) copied.add((row as { source_path: string }).source_path);
      if (!data || data.length < 1000) break;
    }
    listed = all.filter((item) => !copied.has(item.path));
  }
  const selected = options.limit ? listed.slice(0, options.limit) : listed;
  const results: LegacyCopyItemResult[] = [];
  for (const item of selected) {
    try {
      results.push(await copyLegacyPublicDocument(admin, item.path, options));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message === 'INTERRUPCAO_SIMULADA') throw err;
      results.push({ path: item.path, outcome: 'FALHA_REGISTRO', message });
    }
  }
  const summary = results.reduce<Record<string, number>>((acc, r) => {
    acc[r.outcome] = (acc[r.outcome] || 0) + 1;
    return acc;
  }, {});
  const copiedNow = results.filter((r) => ['COPIADO', 'RETOMADO', 'JA_COPIADO'].includes(r.outcome)).length;
  return {
    runId: options.runId,
    total: selected.length,
    remaining: Math.max(listed.length - (options.dryRun ? 0 : copiedNow), 0),
    results,
    summary,
  };
}

/** Cópia conferida mais recente de um objeto legado (null se não houver ou se divergir). */
export async function readVerifiedLegacyCopy(
  admin: SupabaseClient,
  sourceBucket: string,
  sourcePath: string,
): Promise<Uint8Array | null> {
  if (sourceBucket !== LEGACY_PUBLIC_SOURCE_BUCKET || !parseLegacySourcePath(sourcePath)) return null;
  const { data, error } = await admin
    .from(LEGACY_COPIES_TABLE)
    .select('dest_bucket, dest_path, dest_sha256')
    .eq('source_bucket', sourceBucket)
    .eq('source_path', sourcePath)
    .order('copied_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error || !data) return null;
  const row = data as { dest_bucket: string; dest_path: string; dest_sha256: string };
  const bytes = await downloadBytes(admin, row.dest_bucket, row.dest_path);
  if (!bytes || sha256Hex(bytes) !== row.dest_sha256) {
    console.error('[LEGACY_COPY] cópia ausente ou divergente', { path: sourcePath });
    return null;
  }
  return bytes;
}
