/**
 * node .\node_modules\tsx\dist\cli.mjs .\scripts\mandatory-supabase-project-guard-tests.ts
 * As credenciais deste arquivo são fixtures parciais. O runner é tsx, sem typecheck.
 */
// @ts-nocheck
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import {
  DEVELOP_PROJECT_REF,
  HOMOLOG_OUTBOUND_BLOCKED_MESSAGE,
  PRODUCTION_PROJECT_REF,
  RETIRED_DEVELOP_PROJECT_REF,
} from '../lib/homolog/env';
import { isExecutionEnvironmentBlockingRealOutbound } from '../lib/homolog/executionEnvironment';
import { isC6RemoteOperationBlocked } from '../lib/banking/c6/c6EmitGuard';
import {
  assessSupabaseProject,
  resetSupabaseProjectGuardForTests,
  probeSupabaseKeyAcceptance,
  publicClientGate,
  serviceClientGate,
  validateSupabaseProject,
  supabaseReadProbePath,
  warmSupabaseProjectGuard,
} from '../lib/security/supabaseProjectGuard';

const SENTINEL = 'sentinel-do-not-print-7f3a';
let pass = 0;
let total = 0;

function assert(name: string, ok: boolean): void {
  total += 1;
  console.log(`${ok ? 'PASSOU' : 'FALHOU'} — ${name}`);
  if (ok) pass += 1;
}

function jwt(role: string, ref: string, marker = 'sig'): string {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify({ role, ref, marker: SENTINEL })).toString('base64url');
  return `${header}.${body}.${marker}`;
}

function host(ref: string): string {
  return `https://${ref}.supabase.co`;
}

function configured(
  environment: 'production' | 'preview' | 'development',
  ref: string,
  overrides: NodeJS.ProcessEnv = {},
): NodeJS.ProcessEnv {
  const anonRole = overrides.NEXT_PUBLIC_SUPABASE_ANON_KEY ? undefined : 'anon';
  const serviceRole = overrides.SUPABASE_SERVICE_ROLE_KEY ? undefined : 'service_role';
  return {
    VERCEL_ENV: environment,
    NEXT_PUBLIC_SUPABASE_URL: host(ref),
    NEXT_PUBLIC_SUPABASE_ANON_KEY: anonRole ? jwt('anon', ref) : overrides.NEXT_PUBLIC_SUPABASE_ANON_KEY,
    SUPABASE_SERVICE_ROLE_KEY: serviceRole ? jwt('service_role', ref) : overrides.SUPABASE_SERVICE_ROLE_KEY,
    ...overrides,
    VERCEL_ENV: overrides.VERCEL_ENV ?? environment,
    NEXT_PUBLIC_SUPABASE_URL: overrides.NEXT_PUBLIC_SUPABASE_URL ?? host(ref),
  };
}

async function assertNextConfigLoadsCentralGuard(): Promise<void> {
  const require = createRequire(path.join(process.cwd(), 'package.json'));
  const { transpileConfig } = require('next/dist/build/next-config-ts/transpile-config') as {
    transpileConfig: (input: { nextConfigPath: string; configFileName: string; cwd: string }) => Promise<{
      default?: () => Promise<unknown>;
    }>;
  };
  const saved = {
    vercel: process.env.VERCEL_ENV,
    url: process.env.NEXT_PUBLIC_SUPABASE_URL,
    anon: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
    service: process.env.SUPABASE_SERVICE_ROLE_KEY,
  };
  const restore = () => {
    if (saved.vercel === undefined) delete process.env.VERCEL_ENV;
    else process.env.VERCEL_ENV = saved.vercel;
    if (saved.url === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    else process.env.NEXT_PUBLIC_SUPABASE_URL = saved.url;
    if (saved.anon === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    else process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = saved.anon;
    if (saved.service === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = saved.service;
  };
  try {
    delete process.env.VERCEL_ENV;
    const loaded = await transpileConfig({
      nextConfigPath: path.join(process.cwd(), 'next.config.ts'),
      configFileName: 'next.config.ts',
      cwd: process.cwd(),
    });
    const readConfig = loaded.default;
    if (!readConfig) throw new Error('next.config sem export padrão');
    const config = await readConfig();
    assert('next.config local carrega sem o validador', Boolean((config as { reactStrictMode?: boolean }).reactStrictMode));

    const direct = spawnSync(
      process.execPath,
      [path.join(process.cwd(), 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(process.cwd(), 'scripts', 'env', 'assert-deployed-supabase-project.ts')],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          VERCEL_ENV: 'preview',
          NEXT_PUBLIC_SUPABASE_URL: host(RETIRED_DEVELOP_PROJECT_REF),
          NEXT_PUBLIC_SUPABASE_ANON_KEY: `invalid-${SENTINEL}`,
          SUPABASE_SERVICE_ROLE_KEY: `invalid-${SENTINEL}`,
        },
        encoding: 'utf8',
      },
    );
    const output = `${direct.stdout || ''}\n${direct.stderr || ''}`;
    assert(
      'script central recusa o projeto aposentado',
      direct.status === 1 && output.includes('aposentado') && !output.includes(SENTINEL),
    );

    process.env.VERCEL_ENV = 'preview';
    process.env.NEXT_PUBLIC_SUPABASE_URL = host(RETIRED_DEVELOP_PROJECT_REF);
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = `invalid-${SENTINEL}`;
    process.env.SUPABASE_SERVICE_ROLE_KEY = `invalid-${SENTINEL}`;
    let blocked = false;
    let failure = '';
    try {
      await readConfig();
    } catch (error) {
      failure = error instanceof Error ? error.message : '';
      blocked = failure.includes('[supabase-project]') && !failure.includes('Cannot find module');
    }
    assert('next.config de preview executa o validador central', blocked && !failure.includes(SENTINEL));
  } finally {
    restore();
  }
}

async function assertOpaqueKeysAreNotSentAsBearer(): Promise<void> {
  const calls: Array<{ url: string; authorization: string | null; apikey: string }> = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const apikey = headers.get('apikey') || '';
    calls.push({
      url: String(input),
      authorization: headers.get('authorization'),
      apikey,
    });
    if ((apikey.startsWith('sb_publishable_') || apikey.startsWith('sb_secret_')) && headers.get('authorization')) {
      return new Response(null, { status: 401 });
    }
    return new Response('{}', { status: 200 });
  }) as typeof fetch;
  try {
    const anon = await probeSupabaseKeyAcceptance(host(DEVELOP_PROJECT_REF), 'sb_publishable_develop_public');
    const service = await probeSupabaseKeyAcceptance(host(DEVELOP_PROJECT_REF), 'sb_secret_develop_server');
    const legacy = await probeSupabaseKeyAcceptance(host(DEVELOP_PROJECT_REF), jwt('anon', DEVELOP_PROJECT_REF));
    assert(
      'publishable segue só no apikey',
      anon === 'accepted' && calls[0]?.authorization == null && calls[0]?.apikey.startsWith('sb_publishable_'),
    );
    assert(
      'secret segue só no apikey',
      service === 'accepted' && calls[1]?.authorization == null && calls[1]?.url.endsWith('/rest/v1/'),
    );
    assert(
      'jwt legado mantém bearer',
      legacy === 'accepted' && calls[2]?.authorization?.startsWith('Bearer ') === true,
    );
    assert(
      'sonda permanece no projeto já validado',
      calls.every((call) => call.url.startsWith(host(DEVELOP_PROJECT_REF))),
    );

    resetSupabaseProjectGuardForTests();
    let warmed = false;
    try {
      await warmSupabaseProjectGuard(
        configured('preview', DEVELOP_PROJECT_REF, {
          NEXT_PUBLIC_SUPABASE_ANON_KEY: 'sb_publishable_develop_public',
          SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_develop_server',
        }),
      );
      warmed = true;
    } catch {
      warmed = false;
    }
    assert('chave nova confirmada não derruba o runtime', warmed);
  } finally {
    globalThis.fetch = original;
    resetSupabaseProjectGuardForTests();
  }
}

async function assertTransientProbeFailureKeepsInstanceUp(): Promise<void> {
  const productionEnv = configured('production', PRODUCTION_PROJECT_REF, {
    NEXT_PUBLIC_SUPABASE_ANON_KEY: 'sb_publishable_fixture_public',
    SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_fixture_server',
  });
  const noDelay = { retryDelayMs: 0 };

  const original = globalThis.fetch;
  const statuses: ProbeStatusForTest[] = [];
  for (const status of [429, 500, 503]) {
    globalThis.fetch = (async () => new Response(null, { status })) as typeof fetch;
    statuses.push(await probeSupabaseKeyAcceptance(host(PRODUCTION_PROJECT_REF), 'sb_publishable_fixture_public'));
  }
  globalThis.fetch = (async () => {
    throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
  }) as typeof fetch;
  statuses.push(await probeSupabaseKeyAcceptance(host(PRODUCTION_PROJECT_REF), 'sb_publishable_fixture_public'));
  globalThis.fetch = original;
  assert('429, 5xx e tempo-limite contam como indisponível, não como recusa', statuses.every((s) => s === 'unreachable'));

  resetSupabaseProjectGuardForTests();
  let calls = 0;
  const recovered = await validateSupabaseProject(
    productionEnv,
    async () => {
      calls += 1;
      return calls <= 2 ? 'unreachable' : 'accepted';
    },
    noDelay,
  );
  assert('falha momentânea da sonda é refeita', recovered.ok && calls === 4);

  const savedError = console.error;
  console.error = () => undefined;
  try {
    resetSupabaseProjectGuardForTests();
    let available = false;
    let backgroundCalls = 0;
    const probe = async (): Promise<ProbeStatusForTest> => {
      backgroundCalls += 1;
      return available ? 'accepted' : 'unreachable';
    };
    let survived = false;
    try {
      await warmSupabaseProjectGuard(productionEnv, probe, { ...noDelay, backgroundDelaysMs: [20] });
      survived = true;
    } catch {
      survived = false;
    }
    assert('Supabase indisponível na partida não derruba a instância', survived);
    assert(
      'rotas seguem bloqueadas enquanto o projeto não confirma',
      !publicClientGate(productionEnv).ok && !serviceClientGate(productionEnv).ok,
    );
    const cachedUnreachable = await validateSupabaseProject(productionEnv, async () => 'accepted', noDelay);
    assert('indisponibilidade não fica como resultado final', cachedUnreachable.ok);
    resetSupabaseProjectGuardForTests();

    await warmSupabaseProjectGuard(productionEnv, probe, { ...noDelay, backgroundDelaysMs: [20] });
    const before = backgroundCalls;
    available = true;
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert(
      'nova tentativa em segundo plano libera as rotas quando o projeto confirma',
      backgroundCalls > before && publicClientGate(productionEnv).ok && serviceClientGate(productionEnv).ok,
    );

    resetSupabaseProjectGuardForTests();
    let rejectedBlocked = false;
    try {
      await warmSupabaseProjectGuard(productionEnv, async () => 'rejected', noDelay);
    } catch (error) {
      rejectedBlocked = error instanceof Error && error.message.includes('não foi aceita');
    }
    assert('chave recusada continua impedindo a partida', rejectedBlocked);
    assert('chave recusada bloqueia as rotas', !publicClientGate(productionEnv).ok && !serviceClientGate(productionEnv).ok);
  } finally {
    console.error = savedError;
    globalThis.fetch = original;
    resetSupabaseProjectGuardForTests();
  }
}

type ProbeStatusForTest = 'accepted' | 'rejected' | 'unreachable';

async function main(): Promise<void> {
  await assertNextConfigLoadsCentralGuard();
  assert('leitura anon', supabaseReadProbePath(jwt('anon', DEVELOP_PROJECT_REF)) === '/auth/v1/health');
  assert('leitura service role', supabaseReadProbePath(jwt('service_role', DEVELOP_PROJECT_REF)) === '/rest/v1/');
  assert('leitura publishable', supabaseReadProbePath('sb_publishable_develop_public') === '/auth/v1/health');
  assert('leitura secret', supabaseReadProbePath('sb_secret_develop_server') === '/rest/v1/');
  await assertOpaqueKeysAreNotSentAsBearer();
  assert('ref develop', DEVELOP_PROJECT_REF === 'hoynysmynxncdlptuzub');
  assert('ref production', PRODUCTION_PROJECT_REF === 'aezktedncttwpqeunjej');
  assert('ref aposentado', RETIRED_DEVELOP_PROJECT_REF === 'zumwvcxgrpxggyxomzic');

  resetSupabaseProjectGuardForTests();
  const develop = await validateSupabaseProject(configured('development', DEVELOP_PROJECT_REF), async () => 'accepted');
  assert('develop configurado', develop.ok && develop.probe === 'accepted' && develop.publicRef === DEVELOP_PROJECT_REF);

  resetSupabaseProjectGuardForTests();
  const production = await validateSupabaseProject(configured('production', PRODUCTION_PROJECT_REF), async () => 'accepted');
  assert('production configurada', production.ok && production.publicRef === PRODUCTION_PROJECT_REF);

  // Production usa chaves novas, que não trazem o projeto: efeito externo real continua aberto.
  const productionOpaque = configured('production', PRODUCTION_PROJECT_REF, {
    NEXT_PUBLIC_SUPABASE_ANON_KEY: 'sb_publishable_fixture_public',
    SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_fixture_server',
  });
  assert('production com chave nova libera efeito externo', isExecutionEnvironmentBlockingRealOutbound(productionOpaque) === false);
  assert(
    'production com chave nova trocada de papel bloqueia',
    isExecutionEnvironmentBlockingRealOutbound({
      ...productionOpaque,
      NEXT_PUBLIC_SUPABASE_ANON_KEY: 'sb_secret_fixture_server',
    }) === true,
  );
  assert(
    'production com chave nova do develop bloqueia',
    isExecutionEnvironmentBlockingRealOutbound({
      ...productionOpaque,
      SUPABASE_SERVICE_ROLE_KEY: `sb_secret_${DEVELOP_PROJECT_REF}_x`,
    }) === true,
  );
  assert(
    'preview com chave nova de production bloqueia',
    isExecutionEnvironmentBlockingRealOutbound({ ...productionOpaque, VERCEL_ENV: 'preview' }) === true,
  );
  assert(
    'production com URL do develop bloqueia',
    isExecutionEnvironmentBlockingRealOutbound({ ...productionOpaque, NEXT_PUBLIC_SUPABASE_URL: host(DEVELOP_PROJECT_REF) }) === true,
  );

  resetSupabaseProjectGuardForTests();
  let probes = 0;
  const crossedPreview = await validateSupabaseProject(
    configured('preview', PRODUCTION_PROJECT_REF),
    async () => {
      probes += 1;
      return 'accepted';
    },
  );
  assert('preview na production falha', !crossedPreview.ok && crossedPreview.publicRef === PRODUCTION_PROJECT_REF);
  assert('preview incorreto não consulta a rede', probes === 0);

  resetSupabaseProjectGuardForTests();
  probes = 0;
  const mixedKeys = await validateSupabaseProject(
    configured('development', DEVELOP_PROJECT_REF, {
      SUPABASE_SERVICE_ROLE_KEY: jwt('service_role', PRODUCTION_PROJECT_REF),
    }),
    async () => {
      probes += 1;
      return 'accepted';
    },
  );
  assert('url e service role de projetos diferentes', !mixedKeys.ok && probes === 0);

  resetSupabaseProjectGuardForTests();
  probes = 0;
  const retired = await validateSupabaseProject(configured('development', RETIRED_DEVELOP_PROJECT_REF), async () => {
    probes += 1;
    return 'accepted';
  });
  assert('projeto aposentado bloqueado', !retired.ok && retired.message.includes('aposentado') && probes === 0);

  const missing = serviceClientGate({ VERCEL_ENV: 'development', NEXT_PUBLIC_SUPABASE_URL: host(DEVELOP_PROJECT_REF) });
  assert('service role ausente', !missing.ok && missing.error === 'Service role não configurada.');

  const sensitive = assessSupabaseProject(
    configured('development', DEVELOP_PROJECT_REF, {
      SUPABASE_SERVICE_ROLE_KEY: '[SENSITIVE]',
    }),
  );
  assert('marcador sensitive recusado', !sensitive.ok && sensitive.serviceRole?.reason === 'marcador-sensitive');

  const wrongRole = assessSupabaseProject(
    configured('development', DEVELOP_PROJECT_REF, {
      SUPABASE_SERVICE_ROLE_KEY: jwt('anon', DEVELOP_PROJECT_REF),
    }),
  );
  assert('papel incorreto', !wrongRole.ok && wrongRole.serviceRole?.reason === 'papel-incorreto');

  const invalidJwt = assessSupabaseProject(
    configured('development', DEVELOP_PROJECT_REF, {
      SUPABASE_SERVICE_ROLE_KEY: `ainda-nao-e-jwt-${SENTINEL}`,
    }),
  );
  assert('jwt inválido', !invalidJwt.ok && invalidJwt.serviceRole?.reason === 'formato-invalido');

  const unknown = assessSupabaseProject(
    configured('development', DEVELOP_PROJECT_REF, { VERCEL_ENV: 'staging', NODE_ENV: '' }),
  );
  assert('ambiente desconhecido falha', !unknown.ok && unknown.executionEnvironment === 'unknown');

  const privateMismatch = assessSupabaseProject(
    configured('development', DEVELOP_PROJECT_REF, {
      SUPABASE_URL: host(PRODUCTION_PROJECT_REF),
    }),
  );
  assert('url privada divergente', !privateMismatch.ok && privateMismatch.privateRef === PRODUCTION_PROJECT_REF);

  resetSupabaseProjectGuardForTests();
  let newKeyProbes = 0;
  const modern = await validateSupabaseProject(
    configured('preview', DEVELOP_PROJECT_REF, {
      NEXT_PUBLIC_SUPABASE_ANON_KEY: 'sb_publishable_develop_public',
      SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_develop_server',
    }),
    async () => {
      newKeyProbes += 1;
      return 'accepted';
    },
  );
  assert('chave nova aceita depois da leitura', modern.ok && modern.anon?.format === 'publishable' && newKeyProbes === 2);
  const again = await validateSupabaseProject(
    configured('preview', DEVELOP_PROJECT_REF, {
      NEXT_PUBLIC_SUPABASE_ANON_KEY: 'sb_publishable_develop_public',
      SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_develop_server',
    }),
    async () => {
      newKeyProbes += 1;
      return 'accepted';
    },
  );
  assert('leitura não se repete no processo', again.ok && newKeyProbes === 2);
  const modernEnv = configured('preview', DEVELOP_PROJECT_REF, {
    NEXT_PUBLIC_SUPABASE_ANON_KEY: 'sb_publishable_develop_public',
    SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_develop_server',
  });
  const sharedStore = (globalThis as Record<symbol, { entry: { status: string } | null } | undefined>)[
    Symbol.for('svlotes.supabaseProjectGuard.probeCache')
  ];
  assert(
    'confirmação do instrumentation vale para as rotas do mesmo processo',
    sharedStore?.entry?.status === 'accepted' && publicClientGate(modernEnv).ok && serviceClientGate(modernEnv).ok,
  );
  resetSupabaseProjectGuardForTests();
  assert(
    'chave nova sem confirmação continua bloqueada nas rotas',
    !publicClientGate(modernEnv).ok && !serviceClientGate(modernEnv).ok && sharedStore?.entry === null,
  );

  resetSupabaseProjectGuardForTests();
  const modernRejected = await validateSupabaseProject(
    configured('development', DEVELOP_PROJECT_REF, {
      NEXT_PUBLIC_SUPABASE_ANON_KEY: 'sb_publishable_develop_public',
      SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_develop_server',
    }),
    async () => 'rejected',
  );
  assert('chave nova recusada pelo projeto', !modernRejected.ok && modernRejected.probe === 'rejected');

  const logs: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    logs.push(args.map((item) => String(item)).join(' '));
  };
  resetSupabaseProjectGuardForTests();
  let deploymentBlocked = false;
  try {
    await warmSupabaseProjectGuard(
      configured('preview', PRODUCTION_PROJECT_REF, {
        SUPABASE_SERVICE_ROLE_KEY: jwt('service_role', PRODUCTION_PROJECT_REF, SENTINEL),
      }),
    );
  } catch (error) {
    deploymentBlocked = error instanceof Error && error.message.includes('aceita somente o projeto');
  }
  console.error = original;
  const logged = logs.join('\n');
  assert('preview incorreto não sobe', deploymentBlocked);
  assert('log sem credencial', logged.length > 0 && !logged.includes(SENTINEL) && !logged.includes('eyJ'));

  await assertTransientProbeFailureKeepsInstanceUp();

  const child = spawnSync(
    process.execPath,
    ['node_modules/tsx/dist/cli.mjs', 'scripts/env/validate-supabase-project.ts'],
    {
      cwd: process.cwd(),
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        PATHEXT: process.env.PATHEXT,
        VERCEL_ENV: 'development',
        NEXT_PUBLIC_SUPABASE_URL: host(RETIRED_DEVELOP_PROJECT_REF),
        NEXT_PUBLIC_SUPABASE_ANON_KEY: jwt('anon', RETIRED_DEVELOP_PROJECT_REF, SENTINEL),
        SUPABASE_SERVICE_ROLE_KEY: jwt('service_role', RETIRED_DEVELOP_PROJECT_REF, SENTINEL),
      },
    },
  );
  const childText = `${child.stdout || ''}\n${child.stderr || ''}`;
  assert('script recusa aposentado sem imprimir chave', child.status === 1 && !childText.includes(SENTINEL) && !childText.includes('eyJ'));

  const saved = {
    vercel: process.env.VERCEL_ENV,
    node: process.env.NODE_ENV,
    url: process.env.NEXT_PUBLIC_SUPABASE_URL,
    zapiId: process.env.ZAPI_INSTANCE_ID,
    zapiToken: process.env.ZAPI_INSTANCE_TOKEN,
    asaas: process.env.ASAAS_ENV,
    cron: process.env.CRON_SECRET,
    anon: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
    service: process.env.SUPABASE_SERVICE_ROLE_KEY,
    privateUrl: process.env.SUPABASE_URL,
  };
  const restore = () => {
    const assign = (key: string, value: string | undefined) => {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    };
    assign('VERCEL_ENV', saved.vercel);
    assign('NODE_ENV', saved.node);
    assign('NEXT_PUBLIC_SUPABASE_URL', saved.url);
    assign('ZAPI_INSTANCE_ID', saved.zapiId);
    assign('ZAPI_INSTANCE_TOKEN', saved.zapiToken);
    assign('ASAAS_ENV', saved.asaas);
    assign('CRON_SECRET', saved.cron);
    assign('NEXT_PUBLIC_SUPABASE_ANON_KEY', saved.anon);
    assign('SUPABASE_SERVICE_ROLE_KEY', saved.service);
    assign('SUPABASE_URL', saved.privateUrl);
  };

  try {
    const { sendText } = await import('../lib/whatsapp/zapiProvider');
    const { asaasCompanyFetch } = await import('../lib/finance/asaasCompanyClient');
    let called = false;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      called = true;
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;

    process.env.VERCEL_ENV = 'preview';
    delete process.env.NODE_ENV;
    process.env.NEXT_PUBLIC_SUPABASE_URL = host(PRODUCTION_PROJECT_REF);
    process.env.ZAPI_INSTANCE_ID = 'inst-test';
    process.env.ZAPI_INSTANCE_TOKEN = 'token-test';
    called = false;
    const previewSend = await sendText({ phone: '5599999999999', message: 'teste ficticio' });
    assert(
      'preview não envia WhatsApp mesmo com URL de production',
      previewSend.ok === false && previewSend.error === HOMOLOG_OUTBOUND_BLOCKED_MESSAGE && called === false,
    );

    process.env.VERCEL_ENV = 'production';
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = jwt('anon', PRODUCTION_PROJECT_REF);
    process.env.SUPABASE_SERVICE_ROLE_KEY = jwt('service_role', PRODUCTION_PROJECT_REF);
    called = false;
    const productionSend = await sendText({ phone: '5599999999999', message: 'teste ficticio' });
    assert('production validada mantém o caminho do WhatsApp', productionSend.ok === true && called === true);

    process.env.SUPABASE_SERVICE_ROLE_KEY = jwt('service_role', DEVELOP_PROJECT_REF);
    called = false;
    const divergentSend = await sendText({ phone: '5599999999999', message: 'teste ficticio' });
    assert(
      'production com chave divergente não envia WhatsApp',
      divergentSend.ok === false && called === false,
    );
    process.env.SUPABASE_SERVICE_ROLE_KEY = jwt('service_role', PRODUCTION_PROJECT_REF);

    delete process.env.VERCEL_ENV;
    delete process.env.NODE_ENV;
    called = false;
    const localScriptSend = await sendText({ phone: '5599999999999', message: 'teste ficticio' });
    assert(
      'processo sem ambiente fica fechado',
      isExecutionEnvironmentBlockingRealOutbound() === true &&
        localScriptSend.ok === false &&
        localScriptSend.error === HOMOLOG_OUTBOUND_BLOCKED_MESSAGE &&
        called === false,
    );

    process.env.VERCEL_ENV = 'preview';
    process.env.NEXT_PUBLIC_SUPABASE_URL = host(PRODUCTION_PROJECT_REF);
    called = false;
    let sandboxBlocked = false;
    try {
      await asaasCompanyFetch('fake-sandbox-key', 'SANDBOX', '/myAccount');
    } catch (error) {
      sandboxBlocked = error instanceof Error && error.message === HOMOLOG_OUTBOUND_BLOCKED_MESSAGE;
    }
    assert('sandbox Asaas no preview não chama a rede', sandboxBlocked && called === false);

    called = false;
    let liveBlocked = false;
    try {
      await asaasCompanyFetch('fake-live-key', 'PRODUCTION', '/payments', { method: 'POST', body: '{}' });
    } catch (error) {
      liveBlocked = error instanceof Error && error.message === HOMOLOG_OUTBOUND_BLOCKED_MESSAGE;
    }
    assert('Asaas live não dispara no preview', liveBlocked && called === false);

    process.env.VERCEL_ENV = 'production';
    process.env.NEXT_PUBLIC_SUPABASE_URL = host(PRODUCTION_PROJECT_REF);
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = jwt('anon', PRODUCTION_PROJECT_REF);
    process.env.SUPABASE_SERVICE_ROLE_KEY = jwt('service_role', PRODUCTION_PROJECT_REF);
    called = false;
    await asaasCompanyFetch('fake-live-key', 'PRODUCTION', '/myAccount');
    assert('Asaas live na production validada segue o fluxo existente', called === true);

    delete process.env.VERCEL_ENV;
    called = false;
    let unknownBlocked = false;
    try {
      await asaasCompanyFetch('fake-live-key', 'PRODUCTION', '/myAccount');
    } catch (error) {
      unknownBlocked = error instanceof Error && error.message === HOMOLOG_OUTBOUND_BLOCKED_MESSAGE;
    }
    assert('Asaas com VERCEL_ENV ausente não chama a rede', unknownBlocked && called === false);
    process.env.VERCEL_ENV = 'production';

    process.env.VERCEL_ENV = 'preview';
    const sandboxC6 = isC6RemoteOperationBlocked('SANDBOX', host(DEVELOP_PROJECT_REF));
    const liveC6 = isC6RemoteOperationBlocked('PRODUCTION', host(PRODUCTION_PROJECT_REF), 'empresa-teste');
    process.env.VERCEL_ENV = 'production';
    const liveC6OnProductionRuntime = isC6RemoteOperationBlocked('SANDBOX', host(DEVELOP_PROJECT_REF));
    assert(
      'C6 sandbox no preview fica fechado e na production da Vercel preserva o fluxo publicado',
      sandboxC6 === true && liveC6OnProductionRuntime === false,
    );
    assert('C6 live não abre no preview', liveC6 === true);

    process.env.VERCEL_ENV = 'preview';
    process.env.CRON_SECRET = 'cron-teste-local';
    const cron = await import('../app/api/cron/saas-billing-reminders/route');
    const cronResponse = await cron.GET(
      new Request('http://127.0.0.1/api/cron/saas-billing-reminders', {
        headers: { authorization: 'Bearer cron-teste-local' },
      }),
    );
    const cronBody = (await cronResponse.json()) as { reason?: string };
    assert(
      'cron de cobrança no preview não inicia o runner',
      cronResponse.status === 403 && cronBody.reason === 'outbound-blocked',
    );
    delete process.env.CRON_SECRET;

    process.env.VERCEL_ENV = 'preview';
    const diag = await import('../app/api/cron/reconcile-meneses-canaa-charges/route');
    const diagResponse = await diag.GET(
      new Request('http://127.0.0.1/api/cron/reconcile-meneses-canaa-charges', {
        headers: { 'x-diag-token': 'sv-lotes-reconcile-canaa-20260716' },
      }),
    );
    const diagBody = (await diagResponse.json()) as { reason?: string };
    assert(
      'recuperação Menezes/Canaã no preview não inicia',
      diagResponse.status === 403 && diagBody.reason === 'outbound-blocked',
    );

    const { canManageRevenueSplit } = await import('../lib/rolePermissions');
    const { isServerPlatformAdminRole } = await import('../lib/security/platformAdminRole');
    assert(
      'alias não autoriza split nem plataforma',
      isServerPlatformAdminRole('MASTER_ADMIN') === false &&
        isServerPlatformAdminRole('MASTER-ADMIN') === false &&
        isServerPlatformAdminRole('SUPER_ADMIN') === true &&
        canManageRevenueSplit('MASTER_ADMIN') === false &&
        canManageRevenueSplit('ADMIN') === true,
    );

    globalThis.fetch = originalFetch;
  } finally {
    restore();
  }

  console.log(`${pass}/${total} passed`);
  if (pass !== total) process.exit(1);
}

void main();
