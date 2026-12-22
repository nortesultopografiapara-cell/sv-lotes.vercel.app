const PUBLIC_IMAGE_PATH =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[A-Za-z0-9._/-]+\.(png|jpe?g|webp|gif|svg)$/i;

/** Caminho do company-assets que pode ser servido sem autenticação (logo, assinatura, avatar). */
export function isPublicCompanyImagePath(path: string): boolean {
  if (!PUBLIC_IMAGE_PATH.test(path)) return false;
  return !path.split('/').some((segment) => segment === '' || segment === '.' || segment === '..');
}
