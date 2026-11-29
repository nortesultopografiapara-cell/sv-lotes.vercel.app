/**
 * Validador do projeto Supabase por ambiente.
 * A decodificação de JWT legado lê somente ref e role. Não prova assinatura.
 * A aceitação da chave é uma leitura em /auth/v1/health ou /rest/v1/, sem tabela e sem corpo registrado.
 * Chaves sb_publishable_ e sb_secret_ seguem só no header apikey. Não são JWT e o Bearer faz o gateway recusar uma chave válida.
 * O resultado fica em memória do processo. Não há endpoint de diagnóstico.
 */

import {
  DEVELOP_PROJECT_REF,
  PRODUCTION_PROJECT_REF,
  RETIRED_DEVELOP_PROJECT_REF,
  resolveSupabaseProjectRef,
} from '@/lib/homolog/env';
import { resolveExecutionEnvironment, type ExecutionEnvironment } from '@/lib/homolog/executionEnvironment';

export type SupabaseKeyRole = 'anon' | 'service_role';
export type ProbeStatus =
  | 'accepted'
  | 'rejected'
  | 'redirect'
  | 'not-found'
  | 'rate-limited'
  | 'upstream-error'
  | 'timeout'
  | 'dns'
  | 'tls'
  | 'connection'
  | 'abort'
  | 'fetch-error'
  | 'invalid-response';

export type CredentialKind = 'publishable' | 'secret' | 'legacy-anon' | 'legacy-service' | 'unknown';

export type SupabaseCredentialProbeStatus = 'accepted' | 'rejected' | 'unavailable' | 'not-run';

export type SupabaseKeyInspection = {
  format: 'legacy-jwt' | 'publishable' | 'secret' | 'invalid';
  ref: string | null;
  role: SupabaseKeyRole | null;
  reason: string | null;
};

export type SupabaseProjectAssessment = {
  ok: boolean;
  message: string;
  executionEnvironment: ExecutionEnvironment;
  expectedRef: string | null;
  publicRef: string | null;
  privateRef: string | null;
  anon: SupabaseKeyInspection | null;
  serviceRole: SupabaseKeyInspection | null;
  probe: 'not-run' | ProbeStatus;
};

type Probe = (url: string, key: string) => Promise<ProbeStatus>;

type CacheEntry = {
  fingerprint: string;
  status: ProbeStatus;
  expiresAt: number;
  permanent: boolean;
};

const ACCEPTED_CACHE_MS = 5 * 60 * 1000;
const TRANSIENT_COOLDOWN_MS = 15 * 1000;
const DEFAULT_PROBE_TIMEOUT_MS = 4_000;
const MAX_PROBE_ATTEMPTS = 2;
const DEFAULT_PROBE_BACKOFF_MS = 200;
const TRANSIENT_PROBE_STATUSES = new Set<ProbeStatus>([
  'timeout',
  'dns',
  'tls',
  'connection',
  'abort',
  'fetch-error',
  'rate-limited',
  'upstream-error',
]);

type GuardRuntime = {
  probeCache: CacheEntry | null;
  probeTimeoutMs: number;
  probeBackoffMs: number;
  probeInflight: Map<string, Promise<SupabaseProjectAssessment>>;
};

function guardRuntime(): GuardRuntime {
  const host = globalThis as typeof globalThis & { __svLotesSupabaseGuard?: GuardRuntime };
  if (!host.__svLotesSupabaseGuard) {
    host.__svLotesSupabaseGuard = {
      probeCache: null,
      probeTimeoutMs: DEFAULT_PROBE_TIMEOUT_MS,
      probeBackoffMs: DEFAULT_PROBE_BACKOFF_MS,
      probeInflight: new Map(),
    };
  }
  return host.__svLotesSupabaseGuard;
}

const SENSITIVE_MARKER = /SENSITIVE|REDACTED/i;
const OFFICIAL_REFS = [DEVELOP_PROJECT_REF, PRODUCTION_PROJECT_REF, RETIRED_DEVELOP_PROJECT_REF];

export function resetSupabaseProjectGuardForTests(): void {
  const runtime = guardRuntime();
  runtime.probeCache = null;
  runtime.probeInflight.clear();
  runtime.probeTimeoutMs = DEFAULT_PROBE_TIMEOUT_MS;
  runtime.probeBackoffMs = DEFAULT_PROBE_BACKOFF_MS;
}

export function setSupabaseProbeTimingForTests(timing: { timeoutMs?: number; backoffMs?: number }): void {
  const runtime = guardRuntime();
  if (timing.timeoutMs !== undefined) runtime.probeTimeoutMs = timing.timeoutMs;
  if (timing.backoffMs !== undefined) runtime.probeBackoffMs = timing.backoffMs;
}

export function expireSupabaseCredentialCacheForTests(): void {
  const runtime = guardRuntime();
  if (runtime.probeCache) runtime.probeCache.expiresAt = 0;
}

export function inspectSupabaseKey(raw: string, expectedRole: SupabaseKeyRole): SupabaseKeyInspection {
  const value = String(raw || '').trim().replace(/^["']|["']$/g, '');
  if (!value) return { format: 'invalid', ref: null, role: null, reason: 'ausente' };
  if (SENSITIVE_MARKER.test(value)) {
    return { format: 'invalid', ref: null, role: null, reason: 'marcador-sensitive' };
  }
  if (value.startsWith('sb_publishable_') || value.startsWith('sb_secret_')) {
    const format = value.startsWith('sb_publishable_') ? 'publishable' : 'secret';
    const role: SupabaseKeyRole = format === 'publishable' ? 'anon' : 'service_role';
    const embedded = OFFICIAL_REFS.find((ref) => value.includes(ref)) || null;
    if (role !== expectedRole) {
      return { format, ref: embedded, role, reason: 'papel-incorreto' };
    }
    return { format, ref: embedded, role, reason: null };
  }
  const parts = value.split('.');
  if (parts.length !== 3 || !parts[0].startsWith('eyJ')) {
    return { format: 'invalid', ref: null, role: null, reason: 'formato-invalido' };
  }
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as {
      ref?: unknown;
      role?: unknown;
    };
    const ref = typeof payload.ref === 'string' ? payload.ref : null;
    const role = payload.role === 'anon' || payload.role === 'service_role' ? payload.role : null;
    if (!ref || !role) {
      return { format: 'legacy-jwt', ref, role, reason: 'jwt-sem-claims' };
    }
    if (role !== expectedRole) {
      return { format: 'legacy-jwt', ref, role, reason: 'papel-incorreto' };
    }
    return { format: 'legacy-jwt', ref, role, reason: null };
  } catch {
    return { format: 'invalid', ref: null, role: null, reason: 'jwt-invalido' };
  }
}

function expectedRefFor(environment: ExecutionEnvironment): string | null {
  if (environment === 'production') return PRODUCTION_PROJECT_REF;
  if (environment === 'preview' || environment === 'development') return DEVELOP_PROJECT_REF;
  return null;
}

function sameProject(left: string | null, right: string | null): boolean {
  return Boolean(left && right && left === right);
}

export function assessSupabaseProject(
  env: NodeJS.ProcessEnv = process.env,
  options?: { requireAnon?: boolean; requireServiceRole?: boolean },
): SupabaseProjectAssessment {
  const requireAnon = options?.requireAnon !== false;
  const requireServiceRole = options?.requireServiceRole !== false;
  const executionEnvironment = resolveExecutionEnvironment(env);
  const expectedRef = expectedRefFor(executionEnvironment);
  const publicRef = resolveSupabaseProjectRef(env.NEXT_PUBLIC_SUPABASE_URL || '');
  const privateRaw = String(env.SUPABASE_URL || '').trim();
  const privateRef = privateRaw ? resolveSupabaseProjectRef(privateRaw) : null;
  const anonRaw = String(env.NEXT_PUBLIC_SUPABASE_ANON_KEY || '').trim();
  const serviceRaw = String(env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  const anon = anonRaw || requireAnon ? inspectSupabaseKey(anonRaw, 'anon') : null;
  const serviceRole = serviceRaw || requireServiceRole ? inspectSupabaseKey(serviceRaw, 'service_role') : null;
  const base = {
    executionEnvironment,
    expectedRef,
    publicRef,
    privateRef,
    anon,
    serviceRole,
    probe: 'not-run' as const,
  };

  const fail = (message: string): SupabaseProjectAssessment => ({ ...base, ok: false, message });

  if (!expectedRef) {
    return fail('Ambiente de execução desconhecido. A validação foi interrompida.');
  }
  if (!publicRef) {
    return fail('URL pública do Supabase ausente ou sem projeto identificável.');
  }
  if (
    publicRef === RETIRED_DEVELOP_PROJECT_REF ||
    privateRef === RETIRED_DEVELOP_PROJECT_REF ||
    anon?.ref === RETIRED_DEVELOP_PROJECT_REF ||
    serviceRole?.ref === RETIRED_DEVELOP_PROJECT_REF
  ) {
    return fail('Projeto Supabase aposentado bloqueado.');
  }
  if (publicRef !== expectedRef) {
    return fail(`Ambiente ${executionEnvironment} aceita somente o projeto ${expectedRef}.`);
  }
  if (privateRaw && privateRef !== expectedRef) {
    return fail('URL privada do Supabase não corresponde ao projeto do ambiente.');
  }
  if ((anon && anon.reason) || (serviceRole && serviceRole.reason)) {
    return fail('Chave do Supabase incompatível com o papel esperado.');
  }
  if (anon?.ref && anon.ref !== expectedRef) {
    return fail('Anon key pertence a outro projeto Supabase.');
  }
  if (serviceRole?.ref && serviceRole.ref !== expectedRef) {
    return fail('Service role pertence a outro projeto Supabase.');
  }
  if (anon?.ref && serviceRole?.ref && !sameProject(anon.ref, serviceRole.ref)) {
    return fail('URL e chaves apontam para projetos diferentes.');
  }
  return {
    ...base,
    ok: true,
    message: `Projeto ${expectedRef} compatível com o ambiente ${executionEnvironment}.`,
  };
}

function isOpaqueSupabaseKey(key: string): boolean {
  return key.startsWith('sb_publishable_') || key.startsWith('sb_secret_');
}

export function credentialKindForSupabaseKey(key: string): CredentialKind {
  const value = String(key || '').trim();
  if (value.startsWith('sb_publishable_')) return 'publishable';
  if (value.startsWith('sb_secret_')) return 'secret';
  const asService = inspectSupabaseKey(value, 'service_role');
  if (asService.role === 'service_role' && !asService.reason) return 'legacy-service';
  const asAnon = inspectSupabaseKey(value, 'anon');
  if (asAnon.role === 'anon' && !asAnon.reason) return 'legacy-anon';
  return 'unknown';
}

function errorCode(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null;
  const code = (error as { code?: unknown }).code;
  if (typeof code === 'string' && code.trim()) return code.trim().slice(0, 80);
  const cause = (error as { cause?: unknown }).cause;
  return cause ? errorCode(cause) : null;
}

function errorName(error: unknown): string | null {
  return error instanceof Error && error.name ? error.name.slice(0, 80) : null;
}

export function classifyProbeFailure(error: unknown, abortedByTimeout: boolean): ProbeStatus {
  if (abortedByTimeout) return 'timeout';
  const name = errorName(error);
  const code = errorCode(error);
  if (name === 'AbortError' || code === 'ABORT_ERR' || code === 'UND_ERR_ABORTED') return 'abort';
  if (code === 'UND_ERR_CONNECT_TIMEOUT' || code === 'ETIMEDOUT') return 'timeout';
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || code === 'EAI_NODATA') return 'dns';
  if (
    code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' ||
    code === 'CERT_HAS_EXPIRED' ||
    code === 'DEPTH_ZERO_SELF_SIGNED_CERT' ||
    code === 'ERR_TLS_CERT_ALTNAME_INVALID' ||
    code === 'UNABLE_TO_GET_ISSUER_CERT'
  ) {
    return 'tls';
  }
  if (
    code === 'ECONNREFUSED' ||
    code === 'ECONNRESET' ||
    code === 'EHOSTUNREACH' ||
    code === 'ENETUNREACH' ||
    code === 'EPIPE' ||
    code === 'UND_ERR_SOCKET'
  ) {
    return 'connection';
  }
  return 'fetch-error';
}

export function isPrivilegedOpenApiCatalog(body: string): boolean {
  const sample = String(body || '').slice(0, 256);
  return /"(?:swagger|openapi)"\s*:/.test(sample);
}

async function readProbePrefix(response: Response, limit: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < limit) {
      const step = await reader.read();
      if (step.done || !step.value) break;
      chunks.push(step.value);
      total += step.value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const merged = new Uint8Array(Math.min(total, limit));
  let offset = 0;
  for (const chunk of chunks) {
    const take = Math.min(chunk.byteLength, limit - offset);
    if (take <= 0) break;
    merged.set(chunk.subarray(0, take), offset);
    offset += take;
  }
  return new TextDecoder().decode(merged);
}

export function classifyProbeHttpStatus(status: number): ProbeStatus {
  if (status >= 200 && status < 300) return 'accepted';
  if (status === 301 || status === 302 || status === 303 || status === 307 || status === 308) return 'redirect';
  if (status === 401 || status === 403) return 'rejected';
  if (status === 404) return 'not-found';
  if (status === 429) return 'rate-limited';
  if (status >= 500 && status <= 599) return 'upstream-error';
  return 'invalid-response';
}

function isTransientProbeStatus(status: ProbeStatus): boolean {
  return TRANSIENT_PROBE_STATUSES.has(status);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export function supabaseReadProbePath(key: string): '/rest/v1/' | '/auth/v1/health' {
  const value = String(key || '').trim();
  if (value.startsWith('sb_secret_')) return '/rest/v1/';
  const inspection = inspectSupabaseKey(value, 'service_role');
  return inspection.role === 'service_role' ? '/rest/v1/' : '/auth/v1/health';
}

async function probeSupabaseKeyOnce(url: string, key: string): Promise<ProbeStatus> {
  const value = String(key || '').trim();
  const ref = resolveSupabaseProjectRef(url);
  if (!ref || ref === RETIRED_DEVELOP_PROJECT_REF) return 'rejected';
  let endpoint: URL;
  try {
    endpoint = new URL(supabaseReadProbePath(value), url);
  } catch {
    return 'invalid-response';
  }
  if (endpoint.hostname !== `${ref}.supabase.co`) return 'rejected';
  const headers: Record<string, string> = { apikey: value };
  if (!isOpaqueSupabaseKey(value)) headers.Authorization = `Bearer ${value}`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), guardRuntime().probeTimeoutMs);
  let abortedByTimeout = false;
  const onAbort = () => {
    abortedByTimeout = true;
  };
  controller.signal.addEventListener('abort', onAbort, { once: true });
  try {
    const response = await fetch(endpoint, {
      method: 'GET',
      redirect: 'manual',
      headers,
      signal: controller.signal,
    });
    const status = classifyProbeHttpStatus(response.status);
    const privileged = supabaseReadProbePath(value) === '/rest/v1/';
    if (status !== 'accepted' || !privileged) {
      await response.body?.cancel().catch(() => undefined);
      return status;
    }
    const prefix = await readProbePrefix(response, 256);
    return isPrivilegedOpenApiCatalog(prefix) ? 'accepted' : 'invalid-response';
  } catch (error) {
    return classifyProbeFailure(error, abortedByTimeout || controller.signal.aborted);
  } finally {
    clearTimeout(timeout);
    controller.signal.removeEventListener('abort', onAbort);
  }
}

export async function probeSupabaseKeyAcceptance(url: string, key: string): Promise<ProbeStatus> {
  let last: ProbeStatus = 'fetch-error';
  for (let attempt = 1; attempt <= MAX_PROBE_ATTEMPTS; attempt += 1) {
    last = await probeSupabaseKeyOnce(url, key);
    if (!isTransientProbeStatus(last) || attempt === MAX_PROBE_ATTEMPTS) return last;
    await sleep(guardRuntime().probeBackoffMs);
  }
  return last;
}

function fingerprint(env: NodeJS.ProcessEnv): string {
  const source = [
    resolveExecutionEnvironment(env),
    env.NEXT_PUBLIC_SUPABASE_URL || '',
    env.SUPABASE_URL || '',
    env.NEXT_PUBLIC_SUPABASE_ANON_KEY || '',
    env.SUPABASE_SERVICE_ROLE_KEY || '',
  ].join('\n');
  const seeds = [2166136261, 16777619, 374761393, 668265263];
  const parts = seeds.map((seed) => {
    let hash = seed;
    for (let index = 0; index < source.length; index += 1) {
      hash ^= source.charCodeAt(index);
      hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0).toString(16).padStart(8, '0');
  });
  return parts.join('');
}

function cacheIsUsable(entry: CacheEntry, id: string, now: number): boolean {
  if (entry.fingerprint !== id) return false;
  if (entry.permanent) return true;
  return entry.expiresAt > now;
}

function rememberProbe(id: string, status: ProbeStatus): void {
  const permanent = !isTransientProbeStatus(status);
  const runtime = guardRuntime();
  runtime.probeCache = {
    fingerprint: id,
    status,
    permanent,
    expiresAt: permanent
      ? Number.POSITIVE_INFINITY
      : Date.now() + (status === 'accepted' ? ACCEPTED_CACHE_MS : TRANSIENT_COOLDOWN_MS),
  };
  if (status === 'accepted') {
    runtime.probeCache.expiresAt = Date.now() + ACCEPTED_CACHE_MS;
    runtime.probeCache.permanent = false;
  }
}

function probeFailureMessage(status: ProbeStatus, credential: 'publica' | 'privilegiada'): string {
  if (status === 'rejected') return `A chave ${credential} não foi aceita pelo projeto esperado.`;
  if (status === 'redirect') return `A sonda da chave ${credential} recebeu um redirecionamento inesperado.`;
  if (status === 'not-found') return `A sonda da chave ${credential} não encontrou o endpoint.`;
  if (status === 'rate-limited') return `A sonda da chave ${credential} foi limitada pelo projeto.`;
  if (status === 'upstream-error') return `A sonda da chave ${credential} recebeu erro do projeto.`;
  if (status === 'timeout') return `A sonda da chave ${credential} expirou.`;
  if (status === 'dns') return `A sonda da chave ${credential} não resolveu o nome do projeto.`;
  if (status === 'tls') return `A sonda da chave ${credential} falhou na verificação TLS.`;
  if (status === 'connection') return `A sonda da chave ${credential} não conectou ao projeto.`;
  if (status === 'abort') return `A sonda da chave ${credential} foi cancelada.`;
  return `A sonda da chave ${credential} não pôde ser concluída.`;
}

function logProbeOutcome(input: {
  env: NodeJS.ProcessEnv;
  structural: SupabaseProjectAssessment;
  credential: 'publica' | 'privilegiada';
  key: string;
  status: ProbeStatus;
  durationMs: number;
}): void {
  console.error(
    JSON.stringify({
      source: 'supabase-project',
      probe: input.credential === 'publica' ? 'public' : 'privileged',
      credentialKind: credentialKindForSupabaseKey(input.key),
      environment: input.structural.executionEnvironment,
      expectedRef: input.structural.expectedRef,
      outcome: input.status,
      durationMs: input.durationMs,
      region: process.env.VERCEL_REGION || null,
    }),
  );
}

async function validateSupabaseProjectUncached(
  env: NodeJS.ProcessEnv,
  probe: Probe,
  structural: SupabaseProjectAssessment,
  id: string,
): Promise<SupabaseProjectAssessment> {
  const url = `https://${structural.publicRef}.supabase.co`;
  const anonKey = String(env.NEXT_PUBLIC_SUPABASE_ANON_KEY || '');
  const anonStarted = Date.now();
  const anonStatus = await probe(url, anonKey);
  if (anonStatus !== 'accepted') {
    rememberProbe(id, anonStatus);
    logProbeOutcome({
      env,
      structural,
      credential: 'publica',
      key: anonKey,
      status: anonStatus,
      durationMs: Date.now() - anonStarted,
    });
    return {
      ...structural,
      ok: false,
      probe: anonStatus,
      message: probeFailureMessage(anonStatus, 'publica'),
    };
  }
  const serviceKey = String(env.SUPABASE_SERVICE_ROLE_KEY || '');
  const serviceStarted = Date.now();
  const serviceStatus = await probe(url, serviceKey);
  rememberProbe(id, serviceStatus);
  if (serviceStatus !== 'accepted') {
    logProbeOutcome({
      env,
      structural,
      credential: 'privilegiada',
      key: serviceKey,
      status: serviceStatus,
      durationMs: Date.now() - serviceStarted,
    });
  }
  return {
    ...structural,
    ok: serviceStatus === 'accepted',
    probe: serviceStatus,
    message:
      serviceStatus === 'accepted'
        ? structural.message
        : probeFailureMessage(serviceStatus, 'privilegiada'),
  };
}

export async function validateSupabaseProject(
  env: NodeJS.ProcessEnv = process.env,
  probe: Probe = probeSupabaseKeyAcceptance,
): Promise<SupabaseProjectAssessment> {
  const structural = assessSupabaseProject(env);
  if (!structural.ok || !structural.publicRef) return structural;
  const id = fingerprint(env);
  const cached = guardRuntime().probeCache;
  if (cached && cacheIsUsable(cached, id, Date.now())) {
    return {
      ...structural,
      ok: cached.status === 'accepted',
      probe: cached.status,
      message:
        cached.status === 'accepted'
          ? structural.message
          : probeFailureMessage(cached.status, cached.status === 'rejected' ? 'privilegiada' : 'publica'),
    };
  }
  const runtime = guardRuntime();
  const existing = runtime.probeInflight.get(id);
  if (existing) return existing;
  const pending = validateSupabaseProjectUncached(env, probe, structural, id).finally(() => {
    runtime.probeInflight.delete(id);
  });
  runtime.probeInflight.set(id, pending);
  return pending;
}

function confirmedProbe(env: NodeJS.ProcessEnv): ProbeStatus | null {
  const id = fingerprint(env);
  const runtime = guardRuntime();
  if (!runtime.probeCache || !cacheIsUsable(runtime.probeCache, id, Date.now())) return null;
  return runtime.probeCache.status;
}

export function serviceClientGate(env: NodeJS.ProcessEnv = process.env): { ok: true } | { ok: false; error: string } {
  const url = String(env.NEXT_PUBLIC_SUPABASE_URL || '').trim();
  const serviceKey = String(env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  if (!url || !serviceKey) return { ok: false, error: 'Service role não configurada.' };
  const assessment = assessSupabaseProject(env, { requireAnon: false });
  if (!assessment.ok) return { ok: false, error: assessment.message };
  const status = confirmedProbe(env);
  if (status === 'accepted') return { ok: true };
  if (status === 'rejected') return { ok: false, error: 'A chave privilegiada não foi aceita pelo projeto esperado.' };
  return { ok: false, error: 'Credencial privilegiada ainda sem confirmação do projeto.' };
}

export function publicClientGate(env: NodeJS.ProcessEnv = process.env): { ok: true } | { ok: false; error: string } {
  const url = String(env.NEXT_PUBLIC_SUPABASE_URL || '').trim();
  const anonKey = String(env.NEXT_PUBLIC_SUPABASE_ANON_KEY || '').trim();
  if (!url || !anonKey) return { ok: false, error: 'Configure NEXT_PUBLIC_SUPABASE_URL e NEXT_PUBLIC_SUPABASE_ANON_KEY.' };
  const assessment = assessSupabaseProject(env, { requireServiceRole: false });
  if (!assessment.ok) return { ok: false, error: assessment.message };
  const status = confirmedProbe(env);
  if (status === 'accepted') return { ok: true };
  if (status === 'rejected') return { ok: false, error: 'A chave pública não foi aceita pelo projeto esperado.' };
  return { ok: false, error: 'Credencial pública ainda sem confirmação do projeto.' };
}

export function getSupabaseCredentialProbeStatus(env: NodeJS.ProcessEnv = process.env): SupabaseCredentialProbeStatus {
  const status = confirmedProbe(env);
  if (!guardRuntime().probeCache) return 'not-run';
  if (status === 'accepted') return 'accepted';
  if (status === 'rejected') return 'rejected';
  return 'unavailable';
}

export async function ensureSupabaseProjectConfirmation(
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const structural = assessSupabaseProject(env);
  if (!structural.ok) return { ok: false, error: structural.message };
  const current = confirmedProbe(env);
  if (current === 'accepted') return { ok: true };
  if (current === 'rejected') {
    return { ok: false, error: 'A chave privilegiada não foi aceita pelo projeto esperado.' };
  }
  const result = await validateSupabaseProject(env);
  if (result.ok) return { ok: true };
  return { ok: false, error: result.message };
}

export async function assertConfirmedLiveExternalCall(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const { assertLiveExternalCallAllowed } = await import('@/lib/homolog/executionEnvironment');
  assertLiveExternalCallAllowed(env);
  const ready = await ensureSupabaseProjectConfirmation(env);
  if (!ready.ok) throw new Error(ready.error);
}

function isDeployedVercelEnvironment(env: NodeJS.ProcessEnv): boolean {
  const vercel = String(env.VERCEL_ENV || '').trim().toLowerCase();
  return vercel === 'preview' || vercel === 'production';
}

export async function warmSupabaseProjectGuard(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const deployed = isDeployedVercelEnvironment(env);
  const url = String(env.NEXT_PUBLIC_SUPABASE_URL || '').trim();
  const serviceKey = String(env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  if (!url || !serviceKey) {
    if (deployed) {
      throw new Error('[supabase-project] Credenciais do Supabase ausentes no deployment.');
    }
    return;
  }
  const structural = assessSupabaseProject(env);
  if (!structural.ok) {
    console.error(
      JSON.stringify({
        source: 'supabase-project',
        probe: 'structural',
        environment: structural.executionEnvironment,
        expectedRef: structural.expectedRef,
        outcome: 'configuration',
        region: process.env.VERCEL_REGION || null,
      }),
    );
    if (deployed) throw new Error(`[supabase-project] ${structural.message}`);
    return;
  }
  await validateSupabaseProject(env);
}
