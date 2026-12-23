/**
 * Substitutos locais dos testes. Não podem ser instalados em produção.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import type { verifyPasswordWithEphemeralAuth } from '@/lib/primaryAdminReauthServer';

type PasswordVerify = typeof verifyPasswordWithEphemeralAuth;

let setupClient: SupabaseClient | null = null;
let passwordVerify: PasswordVerify | null = null;
let passwordServiceClient: SupabaseClient | null = null;

function assertTestHookAllowed() {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('Dependência de teste da autenticação não pode ser usada em produção.');
  }
}

export function useSetupClientForTests(client: SupabaseClient | null) {
  assertTestHookAllowed();
  setupClient = client;
}

export function getSetupClientForTests(): SupabaseClient | null {
  return process.env.NODE_ENV === 'production' ? null : setupClient;
}

export function usePasswordChangeDepsForTests(deps: {
  verify?: PasswordVerify | null;
  serviceClient?: SupabaseClient | null;
} | null) {
  assertTestHookAllowed();
  passwordVerify = deps?.verify || null;
  passwordServiceClient = deps?.serviceClient || null;
}

export function getPasswordChangeTestDeps(): {
  verify: PasswordVerify | null;
  serviceClient: SupabaseClient | null;
} {
  if (process.env.NODE_ENV === 'production') {
    return { verify: null, serviceClient: null };
  }
  return { verify: passwordVerify, serviceClient: passwordServiceClient };
}
