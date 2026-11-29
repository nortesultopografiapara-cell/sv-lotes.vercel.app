import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { ensureSupabaseProjectConfirmation } from '@/lib/security/supabaseProjectGuard';

type ChainOp =
  | { kind: 'get'; prop: PropertyKey }
  | { kind: 'apply'; args: unknown[] };

function replay(target: unknown, ops: ChainOp[]): unknown {
  let current = target;
  for (const op of ops) {
    if (op.kind === 'get') {
      const parent = current;
      const value = (parent as Record<PropertyKey, unknown>)[op.prop];
      current = typeof value === 'function' ? value.bind(parent) : value;
      continue;
    }
    current = (current as (...args: unknown[]) => unknown)(...op.args);
  }
  return current;
}

function chain(url: string, key: string, ops: ChainOp[]): unknown {
  const builder = new Proxy(function proxyChain() {}, {
    get(_target, prop) {
      if (prop === 'then' || prop === 'catch' || prop === 'finally') {
        const promise = execute(url, key, ops.slice());
        return (promise[prop] as (...args: unknown[]) => unknown).bind(promise);
      }
      return chain(url, key, [...ops, { kind: 'get', prop }]);
    },
    apply(_target, _thisArg, args) {
      return chain(url, key, [...ops, { kind: 'apply', args: [...args] }]);
    },
  });
  return builder;
}

async function execute(url: string, key: string, ops: ChainOp[]): Promise<unknown> {
  const env = {
    ...process.env,
    NEXT_PUBLIC_SUPABASE_URL: url,
    SUPABASE_SERVICE_ROLE_KEY: key,
  };
  const ready = await ensureSupabaseProjectConfirmation(env);
  if (!ready.ok) {
    return { data: null, error: { message: ready.error, code: 'SUPABASE_GUARD' }, count: null };
  }
  const real = createClient(url, key, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  const result = replay(real, ops);
  if (result && typeof (result as Promise<unknown>).then === 'function') return result;
  return result;
}

export function createRevalidatingServiceClient(url: string, key: string): SupabaseClient {
  return new Proxy({} as SupabaseClient, {
    get(_target, prop) {
      return chain(url, key, [{ kind: 'get', prop }]);
    },
  });
}
