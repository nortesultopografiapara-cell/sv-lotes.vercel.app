/**
 * Separação definitiva do Storage:
 * - company-public-assets (público): só imagens de identidade visual (logo, assinatura, carimbo, avatar).
 * - company-assets (legado): passa a ser privado; guarda os PDFs contratuais antigos e as imagens originais.
 * - saas-contracts (privado): contratos administrativos do Master SaaS, separados dos documentos das vendas.
 */

export const COMPANY_ASSETS_BUCKET = 'company-assets';
export const COMPANY_PUBLIC_ASSETS_BUCKET = 'company-public-assets';
export const SAAS_CONTRACTS_BUCKET = 'saas-contracts';

export const COMPANY_PUBLIC_IMAGE_MIME_TYPES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/svg+xml',
] as const;

const STORAGE_URL =
  /^(https?:\/\/[^/]+)\/storage\/v1\/object\/(public|sign|authenticated)\/([^/?#]+)\/([^?#]+)(\?[^#]*)?$/i;

const PUBLIC_IMAGE_PATH =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[A-Za-z0-9._/-]+\.(png|jpe?g|webp|gif|svg)$/i;

/** Caminho de imagem de identidade visual: {empresa}/... com extensão de imagem, sem travessia. */
export function isCompanyVisualAssetPath(path: string): boolean {
  if (!PUBLIC_IMAGE_PATH.test(path)) return false;
  return !path.split('/').some((segment) => segment === '' || segment === '.' || segment === '..');
}

export function companyPublicAssetUrl(projectUrl: string, path: string): string {
  const base = String(projectUrl || '').replace(/\/+$/, '');
  const encoded = path.split('/').map(encodeURIComponent).join('/');
  return `${base}/storage/v1/object/public/${COMPANY_PUBLIC_ASSETS_BUCKET}/${encoded}`;
}

/**
 * URL pública antiga de imagem em company-assets → caminho do objeto.
 * Só URLs do próprio projeto e só caminhos de imagem de empresa (nunca contracts/**).
 */
export function legacyCompanyAssetImagePath(url: string, projectUrl: string): string | null {
  const m = String(url || '').trim().match(STORAGE_URL);
  if (!m) return null;
  const host = String(projectUrl || '').replace(/\/+$/, '').toLowerCase();
  if (!host || m[1].toLowerCase() !== host) return null;
  if (m[2].toLowerCase() !== 'public' || m[3] !== COMPANY_ASSETS_BUCKET) return null;
  let path: string;
  try {
    path = decodeURIComponent(m[4]);
  } catch {
    return null;
  }
  return isCompanyVisualAssetPath(path) ? path : null;
}

/**
 * Troca, num texto (URL ou HTML), as URLs públicas antigas de imagem pelas do bucket público novo.
 * `copiedPaths` null: troca toda imagem de empresa (exibição; a cópia é byte a byte no mesmo caminho).
 */
export function rewriteLegacyCompanyAssetImageUrls(
  text: string,
  projectUrl: string,
  copiedPaths: ReadonlySet<string> | null,
): { text: string; replaced: string[] } {
  const host = String(projectUrl || '').replace(/\/+$/, '');
  if (!host || !text) return { text, replaced: [] };
  const escaped = host.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(
    `${escaped}/storage/v1/object/public/${COMPANY_ASSETS_BUCKET}/([^"'\\s)<>?#]+)(\\?[^"'\\s)<>#]*)?`,
    'g',
  );
  const replaced: string[] = [];
  const out = text.replace(pattern, (whole, rawPath: string, query: string | undefined) => {
    let path: string;
    try {
      path = decodeURIComponent(rawPath);
    } catch {
      return whole;
    }
    if (!isCompanyVisualAssetPath(path) || (copiedPaths && !copiedPaths.has(path))) return whole;
    replaced.push(path);
    return companyPublicAssetUrl(host, path) + (query || '');
  });
  return { text: out, replaced };
}

/** Só para renderizar: o HTML gravado (inclusive de contrato assinado) não é alterado. */
export function withPublicCompanyAssetImages(html: string): string {
  const projectUrl = String(process.env.NEXT_PUBLIC_SUPABASE_URL || '').trim();
  if (!projectUrl || !html || !html.includes(`/${COMPANY_ASSETS_BUCKET}/`)) return html;
  return rewriteLegacyCompanyAssetImageUrls(html, projectUrl, null).text;
}
