/**
 * Storage do PDF assinado de contrato de compra e venda.
 * Bucket único e existente no projeto (mesmo do SaaS / company assets).
 */

import type { SupabaseClient } from '@supabase/supabase-js';

/** Bucket padrão — já usado por contratos SaaS e assets da empresa. */
export const SALE_CONTRACT_STORAGE_BUCKET_DEFAULT = 'company-assets';

/**
 * Resolve o bucket de PDF assinado de venda.
 * Override opcional via SALE_CONTRACT_STORAGE_BUCKET (Preview/Produção).
 */
export function getSaleContractBucket(): string {
  const fromEnv = String(process.env.SALE_CONTRACT_STORAGE_BUCKET || '').trim();
  return fromEnv || SALE_CONTRACT_STORAGE_BUCKET_DEFAULT;
}

/**
 * Versões posteriores do mesmo número de contrato ganham sufixo próprio:
 * o upload usa upsert e não pode sobrescrever o PDF assinado de outra versão.
 */
export function buildSignedSaleContractStoragePath(
  tenantId: string,
  contractNumber: string,
  version?: unknown,
): string {
  const safeName = String(contractNumber || 'contrato').replace(/[^\w-]+/g, '_');
  const v = Number(version);
  const suffix = Number.isInteger(v) && v > 1 ? `-v${v}` : '';
  return `contracts/sale-signed/${tenantId}/${safeName}${suffix}.pdf`;
}

export function buildPhysicalSaleContractStoragePath(
  tenantId: string,
  contractNumber: string,
  contractId?: string | null,
): string {
  const safeName = String(contractNumber || 'contrato').replace(/[^\w-]+/g, '_');
  const id = String(contractId || '').trim();
  if (id) {
    return `contracts/sale-physical/${tenantId}/${safeName}/${id}.pdf`;
  }
  return `contracts/sale-physical/${tenantId}/${safeName}.pdf`;
}

export function buildLegacyPhysicalSaleContractStoragePath(
  tenantId: string,
  contractNumber: string,
): string {
  return buildPhysicalSaleContractStoragePath(tenantId, contractNumber);
}

/**
 * Garante que o bucket existe e é acessível com a service role.
 * Não cria bucket novo automaticamente (evita surpresa em produção).
 */
export async function assertSaleContractBucketReady(
  supabaseAdmin: SupabaseClient,
): Promise<string> {
  const bucket = getSaleContractBucket();
  const { data, error } = await supabaseAdmin.storage.getBucket(bucket);

  if (error || !data) {
    throw new Error(
      `Bucket de contratos de venda indisponível (${bucket}): ${
        error?.message || 'não encontrado'
      }. Configure SALE_CONTRACT_STORAGE_BUCKET ou crie o bucket '${SALE_CONTRACT_STORAGE_BUCKET_DEFAULT}'.`,
    );
  }

  return bucket;
}
