/**
 * Status de perfil nas rotas privilegiadas.
 * O cadastro usa ACTIVE e INACTIVE. Vazio ou desconhecido não é tratado como ativo.
 * Esta verificação não invalida JWT no PostgREST.
 */
export function privilegedProfileStatusDecision(status: string | null | undefined):
  | { allow: true }
  | { allow: false; reason: 'inactive' | 'unknown' } {
  const value = String(status ?? '').trim().toUpperCase();
  if (value === 'ACTIVE') return { allow: true };
  if (value === 'INACTIVE') return { allow: false, reason: 'inactive' };
  return { allow: false, reason: 'unknown' };
}
