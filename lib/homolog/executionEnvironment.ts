/**
 * Ambiente efetivo de execução.
 * Não lê chave, não autoriza banco e não substitui o project ref do Supabase.
 * Production na Vercel é o único runtime em que efeito externo real permanece no comportamento já publicado.
 */

import {
  DEVELOP_PROJECT_REF,
  HOMOLOG_OUTBOUND_BLOCKED_MESSAGE,
  PRODUCTION_PROJECT_REF,
  RETIRED_DEVELOP_PROJECT_REF,
  resolveSupabaseProjectRef,
} from '@/lib/homolog/env';

export type ExecutionEnvironment = 'production' | 'preview' | 'development' | 'unknown';

export function resolveExecutionEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): ExecutionEnvironment {
  const vercel = String(env.VERCEL_ENV || '').trim().toLowerCase();
  if (vercel === 'production' || vercel === 'preview' || vercel === 'development') return vercel;
  if (vercel) return 'unknown';
  const nodeEnv = String(env.NODE_ENV || '').trim().toLowerCase();
  if (nodeEnv === 'development' || nodeEnv === 'test') return 'development';
  return 'unknown';
}

function keyMatchesProduction(raw: string, role: 'anon' | 'service_role'): boolean {
  const value = String(raw || '').trim().replace(/^["']|["']$/g, '');
  if (!value || /SENSITIVE|REDACTED/i.test(value)) return false;
  // Chave nova (sb_publishable_/sb_secret_) não traz o projeto: o vínculo com Production é
  // confirmado na partida por warmSupabaseProjectGuard (instrumentation), que derruba o deployment
  // se a chave não for aceita pelo projeto da URL.
  if (value.startsWith('sb_publishable_') || value.startsWith('sb_secret_')) {
    const expected = role === 'anon' ? 'sb_publishable_' : 'sb_secret_';
    if (!value.startsWith(expected)) return false;
    return !value.includes(DEVELOP_PROJECT_REF) && !value.includes(RETIRED_DEVELOP_PROJECT_REF);
  }
  const parts = value.split('.');
  if (parts.length !== 3 || !parts[0].startsWith('eyJ')) return false;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as {
      ref?: unknown;
      role?: unknown;
    };
    return payload.ref === PRODUCTION_PROJECT_REF && payload.role === role;
  } catch {
    return false;
  }
}

/**
 * Efeito externo real só abre com VERCEL_ENV exatamente production
 * e com URL e chaves do projeto Production. Qualquer outro caso fecha.
 */
export function isRealExternalEffectAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  if (String(env.VERCEL_ENV || '').trim().toLowerCase() !== 'production') return false;
  if (resolveSupabaseProjectRef(env.NEXT_PUBLIC_SUPABASE_URL || '') !== PRODUCTION_PROJECT_REF) return false;
  const privateUrl = String(env.SUPABASE_URL || '').trim();
  if (privateUrl && resolveSupabaseProjectRef(privateUrl) !== PRODUCTION_PROJECT_REF) return false;
  if (!keyMatchesProduction(String(env.NEXT_PUBLIC_SUPABASE_ANON_KEY || ''), 'anon')) return false;
  if (!keyMatchesProduction(String(env.SUPABASE_SERVICE_ROLE_KEY || ''), 'service_role')) return false;
  return true;
}

export function isExecutionEnvironmentBlockingRealOutbound(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return !isRealExternalEffectAllowed(env);
}

export function assertLiveExternalCallAllowed(env: NodeJS.ProcessEnv = process.env): void {
  if (isExecutionEnvironmentBlockingRealOutbound(env)) {
    throw new Error(HOMOLOG_OUTBOUND_BLOCKED_MESSAGE);
  }
}
