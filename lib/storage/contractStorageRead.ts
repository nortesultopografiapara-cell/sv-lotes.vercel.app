/**
 * Leitura de documentos contratuais pelo servidor, sem depender de URL pública ou de
 * link temporário gravado no banco: o objeto é lido pela service role e, se o original
 * legado não estiver mais no bucket público, pela cópia privada conferida.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { readVerifiedLegacyCopy } from '@/lib/legacyDocuments/legacyPublicDocuments';

export type StorageObjectRef = { bucket: string; path: string };

/** Extrai bucket/caminho de URL do Storage deste projeto (pública, assinada ou autenticada). */
export function parseProjectStorageUrl(
  url: string,
  projectUrl: string | undefined = process.env.NEXT_PUBLIC_SUPABASE_URL,
): StorageObjectRef | null {
  if (!url || !projectUrl) return null;
  let parsed: URL;
  let project: URL;
  try {
    parsed = new URL(url);
    project = new URL(projectUrl);
  } catch {
    return null;
  }
  if (parsed.host !== project.host) return null;
  const match = parsed.pathname.match(/^\/storage\/v1\/object\/(?:public|sign|authenticated)\/([^/]+)\/(.+)$/);
  if (!match) return null;
  let path: string;
  try {
    path = match[2].split('/').map(decodeURIComponent).join('/');
  } catch {
    return null;
  }
  if (path.split('/').some((s) => s === '' || s === '.' || s === '..')) return null;
  return { bucket: decodeURIComponent(match[1]), path };
}

export async function downloadContractStorageObject(
  admin: SupabaseClient,
  ref: StorageObjectRef,
): Promise<Uint8Array | null> {
  const { data, error } = await admin.storage.from(ref.bucket).download(ref.path);
  if (!error && data) return new Uint8Array(await data.arrayBuffer());
  return readVerifiedLegacyCopy(admin, ref.bucket, ref.path);
}
