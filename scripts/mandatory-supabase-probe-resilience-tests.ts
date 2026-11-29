// @ts-nocheck
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  classifyProbeFailure,
  classifyProbeHttpStatus,
  credentialKindForSupabaseKey,
  expireSupabaseCredentialCacheForTests,
  probeSupabaseKeyAcceptance,
  publicClientGate,
  resetSupabaseProjectGuardForTests,
  serviceClientGate,
  setSupabaseProbeTimingForTests,
  supabaseReadProbePath,
  validateSupabaseProject,
  warmSupabaseProjectGuard,
  getSupabaseCredentialProbeStatus,
} from '../lib/security/supabaseProjectGuard.ts';
import { isRealExternalEffectAllowed } from '../lib/homolog/executionEnvironment.ts';

const DEVELOP = 'hoynysmynxncdlptuzub';
const PRODUCTION = 'aezktedncttwpqeunjej';
const RETIRED = 'zumwvcxgrpxggyxomzic';
const SENTINEL = 'sentinel-do-not-print-7f3a';

function b64url(value) {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

function jwt(role, ref) {
  return `${b64url({ alg: 'none', typ: 'JWT' })}.${b64url({ role, ref })}.fixture`;
}

function configured(vercel, ref, extra = {}) {
  return {
    VERCEL_ENV: vercel,
    NEXT_PUBLIC_SUPABASE_URL: `https://${ref}.supabase.co`,
    NEXT_PUBLIC_SUPABASE_ANON_KEY: jwt('anon', ref),
    SUPABASE_SERVICE_ROLE_KEY: jwt('service_role', ref),
    ...extra,
  };
}

function assertSafe(label, text) {
  assert.equal(text.includes(SENTINEL), false, label);
  assert.equal(text.includes('eyJ'), false, label);
  assert.equal(/sb_secret_[A-Za-z0-9]{8,}/.test(text), false, label);
}

async function main() {
  resetSupabaseProjectGuardForTests();
  const originalFetch = globalThis.fetch;
  const logs = [];
  const originalError = console.error;
  console.error = (...args) => {
    logs.push(args.map((item) => String(item)).join(' '));
  };

  try {
    assert.equal(classifyProbeHttpStatus(200), 'accepted');
    assert.equal(classifyProbeHttpStatus(401), 'rejected');
    assert.equal(classifyProbeHttpStatus(403), 'rejected');
    assert.equal(classifyProbeHttpStatus(404), 'not-found');
    assert.equal(classifyProbeHttpStatus(429), 'rate-limited');
    assert.equal(classifyProbeHttpStatus(503), 'upstream-error');
    assert.equal(classifyProbeHttpStatus(302), 'redirect');
    assert.equal(classifyProbeHttpStatus(418), 'invalid-response');
    assert.equal(classifyProbeFailure(Object.assign(new Error('dns'), { code: 'ENOTFOUND' }), false), 'dns');
    assert.equal(
      classifyProbeFailure(Object.assign(new Error('tls'), { code: 'CERT_HAS_EXPIRED' }), false),
      'tls',
    );
    assert.equal(
      classifyProbeFailure(Object.assign(new Error('down'), { code: 'ECONNREFUSED' }), false),
      'connection',
    );
    assert.equal(classifyProbeFailure(new DOMException('The operation was aborted.', 'AbortError'), false), 'abort');
    assert.equal(classifyProbeFailure(new Error('fetch failed'), true), 'timeout');
    assert.equal(classifyProbeFailure(new Error('fetch failed'), false), 'fetch-error');

    assert.equal(credentialKindForSupabaseKey('sb_publishable_example'), 'publishable');
    assert.equal(credentialKindForSupabaseKey('sb_secret_example'), 'secret');
    assert.equal(credentialKindForSupabaseKey(jwt('anon', DEVELOP)), 'legacy-anon');
    assert.equal(credentialKindForSupabaseKey(jwt('service_role', DEVELOP)), 'legacy-service');
    assert.equal(supabaseReadProbePath('sb_secret_example'), '/rest/v1/');
    assert.equal(supabaseReadProbePath('sb_publishable_example'), '/auth/v1/health');

    const legacy = configured('development', DEVELOP);
    const beforeProbe = serviceClientGate(legacy);
    assert.equal(beforeProbe.ok, false, 'jwt legado sem sonda não autoriza');
    assert.equal(getSupabaseCredentialProbeStatus(legacy), 'not-run');

    const accepted = await validateSupabaseProject(legacy, async () => 'accepted');
    assert.equal(accepted.ok, true);
    assert.equal(serviceClientGate(legacy).ok, true, 'jwt legado aceito libera');
    assert.equal(publicClientGate(legacy).ok, true);
    assert.equal(getSupabaseCredentialProbeStatus(legacy), 'accepted');

    expireSupabaseCredentialCacheForTests();
    assert.equal(serviceClientGate(legacy).ok, false, 'cache vencido não libera');
    assert.equal(getSupabaseCredentialProbeStatus(legacy), 'unavailable');

    resetSupabaseProjectGuardForTests();
    const modern = configured('preview', DEVELOP, {
      NEXT_PUBLIC_SUPABASE_ANON_KEY: 'sb_publishable_develop_public',
      SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_develop_server',
    });
    const modernOk = await validateSupabaseProject(modern, async () => 'accepted');
    assert.equal(modernOk.ok, true, 'chave moderna aceita');
    assert.equal(serviceClientGate(modern).ok, true);

    resetSupabaseProjectGuardForTests();
    const invalidPublic = await validateSupabaseProject(
      configured('development', DEVELOP, { NEXT_PUBLIC_SUPABASE_ANON_KEY: 'not-a-key' }),
      async () => 'accepted',
    );
    assert.equal(invalidPublic.ok, false, 'chave pública inválida');
    assert.equal(invalidPublic.probe, 'not-run');

    const invalidSecret = await validateSupabaseProject(
      configured('development', DEVELOP, { SUPABASE_SERVICE_ROLE_KEY: 'not-a-key' }),
      async () => 'accepted',
    );
    assert.equal(invalidSecret.ok, false, 'chave secreta inválida');

    const wrongProject = await validateSupabaseProject(
      configured('preview', PRODUCTION),
      async () => 'accepted',
    );
    assert.equal(wrongProject.ok, false, 'projeto incorreto');

    const retired = await validateSupabaseProject(configured('development', RETIRED), async () => 'accepted');
    assert.equal(retired.ok, false, 'projeto descontinuado');

    const publicAsSecret = await validateSupabaseProject(
      configured('development', DEVELOP, { SUPABASE_SERVICE_ROLE_KEY: 'sb_publishable_develop_public' }),
      async () => 'accepted',
    );
    assert.equal(publicAsSecret.ok, false, 'chave pública no lugar da privilegiada');
    assert.equal(serviceClientGate(configured('development', DEVELOP, {
      SUPABASE_SERVICE_ROLE_KEY: 'sb_publishable_develop_public',
    })).ok, false);

    const secretAsPublic = publicClientGate(configured('development', DEVELOP, {
      NEXT_PUBLIC_SUPABASE_ANON_KEY: 'sb_secret_develop_server',
    }));
    assert.equal(secretAsPublic.ok, false, 'credencial privilegiada no frontend');

    setSupabaseProbeTimingForTests({ timeoutMs: 30, backoffMs: 0 });
    globalThis.fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('The operation was aborted.', 'AbortError'));
        });
      });
    const timeout = await probeSupabaseKeyAcceptance(`https://${DEVELOP}.supabase.co`, 'sb_publishable_develop_public');
    assert.equal(timeout, 'timeout');

    let dnsCalls = 0;
    globalThis.fetch = async () => {
      dnsCalls += 1;
      throw Object.assign(new TypeError('fetch failed'), { code: 'ENOTFOUND' });
    };
    const dns = await probeSupabaseKeyAcceptance(`https://${DEVELOP}.supabase.co`, 'sb_publishable_develop_public');
    assert.equal(dns, 'dns');
    assert.equal(dnsCalls, 2, 'falha transitória tem uma nova tentativa');

    globalThis.fetch = async () => {
      throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'CERT_HAS_EXPIRED' } });
    };
    assert.equal(
      await probeSupabaseKeyAcceptance(`https://${DEVELOP}.supabase.co`, 'sb_secret_develop_server'),
      'tls',
    );

    globalThis.fetch = async () => new Response('', { status: 429 });
    assert.equal(
      await probeSupabaseKeyAcceptance(`https://${DEVELOP}.supabase.co`, 'sb_publishable_develop_public'),
      'rate-limited',
    );
    globalThis.fetch = async () => new Response('', { status: 502 });
    assert.equal(
      await probeSupabaseKeyAcceptance(`https://${DEVELOP}.supabase.co`, 'sb_secret_develop_server'),
      'upstream-error',
    );

    let recoveryCalls = 0;
    globalThis.fetch = async () => {
      recoveryCalls += 1;
      if (recoveryCalls === 1) throw Object.assign(new TypeError('fetch failed'), { code: 'ECONNRESET' });
      return new Response('{}', { status: 200 });
    };
    assert.equal(
      await probeSupabaseKeyAcceptance(`https://${DEVELOP}.supabase.co`, 'sb_publishable_develop_public'),
      'accepted',
      'falha transitória seguida de recuperação',
    );

    resetSupabaseProjectGuardForTests();
    let rejectedCalls = 0;
    const rejectedEnv = configured('development', DEVELOP, {
      NEXT_PUBLIC_SUPABASE_ANON_KEY: 'sb_publishable_develop_public',
      SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_develop_server',
    });
    const firstReject = await validateSupabaseProject(rejectedEnv, async () => {
      rejectedCalls += 1;
      return 'rejected';
    });
    const secondReject = await validateSupabaseProject(rejectedEnv, async () => {
      rejectedCalls += 1;
      return 'accepted';
    });
    assert.equal(firstReject.probe, 'rejected');
    assert.equal(secondReject.probe, 'rejected', 'credencial rejeitada não é tentada de novo');
    assert.equal(rejectedCalls, 1);
    assert.equal(serviceClientGate(rejectedEnv).ok, false);

    resetSupabaseProjectGuardForTests();
    let concurrent = 0;
    const concurrentEnv = configured('preview', DEVELOP);
    const pending = Promise.all([
      validateSupabaseProject(concurrentEnv, async () => {
        concurrent += 1;
        await new Promise((resolve) => setTimeout(resolve, 20));
        return 'accepted';
      }),
      validateSupabaseProject(concurrentEnv, async () => {
        concurrent += 1;
        await new Promise((resolve) => setTimeout(resolve, 20));
        return 'accepted';
      }),
    ]);
    const [left, right] = await pending;
    assert.equal(left.ok && right.ok, true);
    assert.equal(concurrent, 2, 'requisições concorrentes compartilham uma sonda');

    resetSupabaseProjectGuardForTests();
    assert.equal(serviceClientGate(concurrentEnv).ok, false, 'cold start sem confirmação');
    await validateSupabaseProject(concurrentEnv, async () => 'accepted');
    assert.equal(serviceClientGate(concurrentEnv).ok, true);
    const changed = configured('preview', DEVELOP, {
      SUPABASE_SERVICE_ROLE_KEY: jwt('service_role', DEVELOP).replace('fixture', 'changed'),
    });
    assert.equal(serviceClientGate(changed).ok, false, 'troca de configuração invalida a confirmação');

    resetSupabaseProjectGuardForTests();
    globalThis.fetch = async () => {
      throw Object.assign(new TypeError('fetch failed'), { code: 'ENOTFOUND' });
    };
    const transientEnv = configured('preview', DEVELOP, {
      NEXT_PUBLIC_SUPABASE_ANON_KEY: 'sb_publishable_develop_public',
      SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_develop_server',
    });
    let thrown = false;
    try {
      await warmSupabaseProjectGuard(transientEnv);
    } catch {
      thrown = true;
    }
    assert.equal(thrown, false, 'falha transitória não derruba o runtime');
    assert.equal(serviceClientGate(transientEnv).ok, false, 'falha transitória não libera efeito privilegiado');
    let structuralThrown = false;
    try {
      await warmSupabaseProjectGuard(configured('production', DEVELOP));
    } catch {
      structuralThrown = true;
    }
    assert.equal(structuralThrown, true, 'projeto incompatível continua fatal no deployment');

    const previewOutbound = isRealExternalEffectAllowed(configured('preview', DEVELOP));
    assert.equal(previewOutbound, false, 'preview continua sem efeito externo');
    const productionOutbound = isRealExternalEffectAllowed(configured('production', PRODUCTION));
    assert.equal(productionOutbound, true, 'produção estruturalmente compatível permanece autorizável');

    const buildInfo = readFileSync(resolve('app/api/build-info/route.ts'), 'utf8');
    assert.equal(buildInfo.includes('credentialProbe'), true);
    assert.equal(buildInfo.includes('databaseHealthy'), false);
    assert.equal(buildInfo.includes('SUPABASE_SERVICE_ROLE_KEY'), false);

    const serverClient = readFileSync(resolve('lib/supabase/server.ts'), 'utf8');
    assert.equal(serverClient.includes('serviceClientGate'), true);
    assert.equal(serverClient.includes("'use client'"), false);
    for (const file of [
      'app/api/companies/status/route.ts',
      'app/api/companies/update/route.ts',
      'app/api/companies/delete/route.ts',
      'app/api/companies/create/route.ts',
      'app/api/companies/cleanup/route.ts',
      'app/api/companies/delete-test/route.ts',
      'app/api/companies/dependency-report/route.ts',
      'app/api/finance/inter/webhook/internal/route.ts',
      'app/api/finance/preview-inter-charge-lookup/route.ts',
      'lib/apiSuperAdmin.ts',
    ]) {
      assert.equal(readFileSync(resolve(file), 'utf8').includes('serviceClientGate'), true, file);
    }
    const logged = logs.join('\n');
    assertSafe('logs da sonda', logged);
    console.error = originalError;
    console.log('supabase probe resilience: ok');
  } finally {
    console.error = originalError;
    globalThis.fetch = originalFetch;
    resetSupabaseProjectGuardForTests();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.name : 'probe-resilience-failed');
  process.exit(1);
});
