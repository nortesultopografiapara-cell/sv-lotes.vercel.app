/**
 * SEC.AUTH.02. Não abre banco, não cria usuário e não chama rede.
 * npx tsx scripts/mandatory-sec-auth02-tests.ts
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { authorizeBrokerCreate } from '../lib/security/usersIdentityGuard';
import { authorizePlatformAdminRequest, useAdminAuthDepsForTests } from '../lib/security/adminAuthorization';
import { privilegedProfileStatusDecision } from '../lib/security/privilegedCallerStatus';
import { isServerPlatformAdminRole } from '../lib/security/platformAdminRole';
import { GET as setupGet } from '../app/api/setup/route';
import { POST as changePassword } from '../app/api/super-admin/change-password/route';
import { usePasswordChangeDepsForTests, useSetupClientForTests } from '../lib/security/authRouteTestHooks';

const root = resolve(__dirname, '..');
let failed = 0;

function assert(condition: boolean, message: string) {
  if (!condition) {
    failed += 1;
    console.error('FAIL', message);
  }
}

function session(userId: string | null, configError: string | null = null) {
  useAdminAuthDepsForTests({
    getRequestAuthUser: async () => ({ user: userId ? { id: userId } : null, configError }),
    loadCaller: async () => load(userId || ''),
  });
}

let load: (id: string) => Promise<
  | { ok: true; caller: { role: string; status: string | null } }
  | { ok: false; reason: 'not_found' | 'lookup_failed' }
> = async () => ({ ok: false, reason: 'not_found' });

function asRole(role: string, status: string | null = 'ACTIVE') {
  return { ok: true as const, caller: { role, status } };
}

async function main() {
  for (const status of [null, '', 'BLOCKED', 'SUSPENDED']) {
    assert(!privilegedProfileStatusDecision(status).allow, `status ${String(status)} não autoriza`);
  }
  assert(privilegedProfileStatusDecision('ACTIVE').allow, 'ACTIVE autoriza');
  assert(!privilegedProfileStatusDecision('inactive').allow, 'INACTIVE não autoriza');
  assert(isServerPlatformAdminRole(' SUPER_ADMIN '), 'SUPER_ADMIN exato');
  assert(!isServerPlatformAdminRole('MASTER_ADMIN'), 'MASTER_ADMIN não é papel de plataforma');
  assert(!isServerPlatformAdminRole('MASTER-ADMIN'), 'MASTER-ADMIN não é papel de plataforma');
  assert(!isServerPlatformAdminRole('SUPER_MASTER'), 'SUPER_MASTER não é papel de plataforma');

  for (const role of ['MASTER_ADMIN', 'MASTER-ADMIN', 'SUPER_MASTER']) {
    const decision = authorizeBrokerCreate({
      sessionUserId: 'alias',
      callerRole: role,
      callerStatus: 'ACTIVE',
      callerTenantId: null,
      requestedTenantId: 'empresa-b',
    });
    assert(!decision.allow && decision.status === 403, `${role} não cadastra corretor como plataforma`);
  }

  const inactiveAdmin = authorizeBrokerCreate({
    sessionUserId: 'admin-a',
    callerRole: 'ADMIN',
    callerStatus: 'INACTIVE',
    callerTenantId: 'empresa-a',
    requestedTenantId: 'empresa-a',
  });
  assert(!inactiveAdmin.allow && inactiveAdmin.status === 403, 'administrador inativo não cadastra corretor');

  const sameCompany = authorizeBrokerCreate({
    sessionUserId: 'admin-a',
    callerRole: 'ADMIN',
    callerStatus: 'ACTIVE',
    callerTenantId: 'empresa-a',
    requestedTenantId: 'empresa-a',
  });
  assert(sameCompany.allow, 'administrador ativo permanece na própria empresa');

  session(null);
  const noSession = await setupGet(new Request('http://localhost/api/setup'));
  assert(noSession.status === 401, 'setup sem sessão responde 401');
  const noSessionBody = await noSession.json();
  assert(typeof noSessionBody.error === 'string' && noSessionBody.error.length > 0, 'setup sem sessão é JSON de autenticação');

  session(null, 'Sessão inválida: jwt');
  const invalid = await setupGet(new Request('http://localhost/api/setup'));
  assert(invalid.status === 401, 'setup com token inválido responde 401');

  for (const role of ['USER', 'BROKER', 'OWNER', 'ADMIN', 'ADMIN_EMPRESA', 'MASTER_ADMIN']) {
    session('actor');
    load = async () => asRole(role);
    const response = await setupGet(new Request('http://localhost/api/setup'));
    assert(response.status === 403, `${role} não abre setup`);
  }

  session('super-1');
  load = async () => asRole('SUPER_ADMIN', 'INACTIVE');
  const inactiveSuper = await setupGet(new Request('http://localhost/api/setup'));
  assert(inactiveSuper.status === 403, 'SUPER_ADMIN inativo não abre setup');

  session('super-1');
  load = async () => asRole('SUPER_ADMIN', null);
  const missingStatus = await setupGet(new Request('http://localhost/api/setup'));
  assert(missingStatus.status === 403, 'SUPER_ADMIN sem status não abre setup');

  session('super-1');
  load = async () => ({ ok: false, reason: 'lookup_failed' });
  const lookup = await setupGet(new Request('http://localhost/api/setup'));
  assert(lookup.status === 503, 'falha de consulta impede o setup');

  let queried = false;
  useSetupClientForTests({
    from() {
      queried = true;
      return {
        select() {
          return { limit: async () => ({ error: null }) };
        },
      };
    },
  } as never);
  session('super-1');
  load = async () => asRole('SUPER_ADMIN', 'ACTIVE');
  const allowed = await setupGet(new Request('http://localhost/api/setup'));
  const allowedBody = await allowed.json();
  assert(allowed.status === 200 && allowedBody.ok === true, 'SUPER_ADMIN ativo passa do setup');
  assert(!allowedBody.exists && !allowedBody.error && !allowedBody.address, 'setup não devolve estrutura interna');
  assert(queried, 'a leitura só ocorre depois da autorização');
  useSetupClientForTests(null);

  session(null);
  const passwordAnon = await changePassword(new Request('http://localhost/api/super-admin/change-password', {
    method: 'POST',
    body: JSON.stringify({ currentPassword: 'antiga123', newPassword: 'nova1234' }),
  }));
  assert(passwordAnon.status === 401, 'troca de senha sem sessão responde 401');

  let updates = 0;
  const service = {
    from() {
      return {
        select() {
          return { eq: () => ({ maybeSingle: async () => ({ data: { is_demo: false }, error: null }) }) };
        },
        insert: async () => ({ error: null }),
      };
    },
    auth: {
      admin: {
        getUserById: async () => ({ data: { user: { id: 'super-1', email: 'oculto@example.invalid' } }, error: null }),
        updateUserById: async (id: string) => {
          updates += 1;
          assert(id === 'super-1', 'a senha alterada é a do usuário da sessão');
          return { error: null };
        },
      },
    },
  };

  usePasswordChangeDepsForTests({
    serviceClient: service as never,
    verify: async () => ({ userId: null, accessToken: null }),
  });
  session('super-1');
  load = async () => asRole('SUPER_ADMIN', 'ACTIVE');
  const wrong = await changePassword(new Request('http://localhost/api/super-admin/change-password', {
    method: 'POST',
    body: JSON.stringify({ currentPassword: 'errada123', newPassword: 'nova12345' }),
  }));
  assert(wrong.status === 401, 'senha atual incorreta responde 401');
  assert(updates === 0, 'senha incorreta não grava senha nova');

  const missing = await changePassword(new Request('http://localhost/api/super-admin/change-password', {
    method: 'POST',
    body: JSON.stringify({ newPassword: 'nova12345' }),
  }));
  assert(missing.status === 400, 'senha atual ausente responde 400');
  assert(updates === 0, 'senha ausente não grava senha nova');

  usePasswordChangeDepsForTests({
    serviceClient: service as never,
    verify: async () => ({ userId: 'super-1', accessToken: null }),
  });
  const ok = await changePassword(new Request('http://localhost/api/super-admin/change-password', {
    method: 'POST',
    body: JSON.stringify({ currentPassword: 'antiga123', newPassword: 'nova12345', email: 'outra@example.invalid' }),
  }));
  assert(ok.status === 200, 'senha atual correta autoriza a troca da própria senha');
  assert(updates === 1, 'a troca correta grava uma vez');
  usePasswordChangeDepsForTests(null);
  useAdminAuthDepsForTests(null);

  const middleware = readFileSync(resolve(root, 'middleware.ts'), 'utf8');
  const publicBlock = middleware.slice(middleware.indexOf('const publicRoutes'), middleware.indexOf('const isCompanyExportApi'));
  for (const path of ['/login', '/portal-cliente', '/api/sign', '/api/company-lookup']) {
    assert(publicBlock.includes(`'${path}'`), `${path} permanece público`);
  }
  assert(!publicBlock.includes("'/api/setup'"), 'setup não está mais na lista pública');

  const passwordRoute = readFileSync(resolve(root, 'app/api/super-admin/change-password/route.ts'), 'utf8');
  const passwordBody = passwordRoute.slice(passwordRoute.indexOf('export async function POST'));
  assert(!passwordRoute.includes('is_super_admin'), 'troca de senha não usa is_super_admin');
  assert(!passwordRoute.includes('console.log'), 'troca de senha não registra log de identidade');
  assert(passwordBody.indexOf('authorizePlatformAdminRequest') < passwordBody.indexOf('createServiceSupabase'), 'autorização antes da service role');

  const recovery = readFileSync(resolve(root, 'lib/auth/passwordRecovery.ts'), 'utf8');
  assert(!recovery.includes('currentPassword'), 'recuperação de senha comum não foi acoplada à senha atual do master');

  if (failed > 0) {
    console.error(`${failed} teste(s) falharam`);
    process.exit(1);
  }
  console.log('sec auth 02: ok');
}

void main();
