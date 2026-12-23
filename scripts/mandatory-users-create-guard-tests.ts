/**
 * Autorização do cadastro de corretor em /api/users/create.
 * Não abre banco, não cria usuário e não chama a service role.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { authorizeBrokerCreate } from '../lib/security/usersIdentityGuard';
import { existingBrokerProfileDecision } from '../lib/security/brokerCreateExistingUser';

const root = resolve(__dirname, '..');
let failed = 0;
let passed = 0;

function assert(condition: boolean, message: string) {
  if (condition) {
    passed += 1;
  } else {
    failed += 1;
    console.error('FAIL', message);
  }
}

const base = { callerStatus: 'ACTIVE', callerTenantId: 'empresa-a', requestedTenantId: 'empresa-a' };

const anonymous = authorizeBrokerCreate({ ...base, sessionUserId: null, callerRole: 'ADMIN' });
assert(!anonymous.allow && anonymous.status === 401, 'sem sessão: 401');

for (const role of ['USER', 'BROKER', 'CORRETOR', 'OWNER', 'MANAGER', '', 'MASTER']) {
  const decision = authorizeBrokerCreate({ ...base, sessionUserId: 'actor', callerRole: role });
  assert(!decision.allow && decision.status === 403 && decision.reason === 'not_admin', `${role || 'sem papel'}: 403`);
}

for (const role of ['ADMIN', 'COMPANY_ADMIN', 'ADMIN_EMPRESA']) {
  const same = authorizeBrokerCreate({ ...base, sessionUserId: 'admin-a', callerRole: role });
  assert(same.allow && same.reason === 'same_tenant', `${role} cadastra na própria empresa`);
  const foreign = authorizeBrokerCreate({ ...base, sessionUserId: 'admin-a', callerRole: role, requestedTenantId: 'empresa-b' });
  assert(!foreign.allow && foreign.status === 403 && foreign.reason === 'foreign_tenant', `${role} não cadastra em outra empresa`);
}

const adminWithoutTenant = authorizeBrokerCreate({ ...base, sessionUserId: 'admin-x', callerRole: 'ADMIN', callerTenantId: null });
assert(!adminWithoutTenant.allow && adminWithoutTenant.reason === 'foreign_tenant', 'administrador sem empresa: 403');

const missingTenant = authorizeBrokerCreate({ ...base, sessionUserId: 'admin-a', callerRole: 'ADMIN', requestedTenantId: '' });
assert(!missingTenant.allow && missingTenant.reason === 'missing_tenant', 'pedido sem empresa: 403');

for (const status of ['INACTIVE', '', null, 'BLOCKED']) {
  const decision = authorizeBrokerCreate({ ...base, sessionUserId: 'admin-a', callerRole: 'ADMIN', callerStatus: status });
  assert(!decision.allow && decision.status === 403, `administrador com status ${String(status)}: 403`);
}

const master = authorizeBrokerCreate({ ...base, sessionUserId: 'master', callerRole: 'SUPER_ADMIN', callerTenantId: null, requestedTenantId: 'empresa-b' });
assert(master.allow && master.reason === 'platform_admin', 'Master SaaS ativo cadastra na empresa selecionada');
const inactiveMaster = authorizeBrokerCreate({ ...base, sessionUserId: 'master', callerRole: 'SUPER_ADMIN', callerStatus: 'INACTIVE' });
assert(!inactiveMaster.allow && inactiveMaster.status === 403, 'Master SaaS inativo: 403');

const fresh = existingBrokerProfileDecision({ existing: { tenant_id: null, role: 'USER' }, requestedTenantId: 'empresa-a', accountCreatedNow: true });
assert(fresh.allow && fresh.mode === 'update', 'perfil criado pelo gatilho na mesma chamada recebe a empresa');
assert(
  existingBrokerProfileDecision({ existing: null, requestedTenantId: 'empresa-a', accountCreatedNow: true }).allow,
  'conta nova sem perfil: insere',
);
const foreignAccount = existingBrokerProfileDecision({ existing: { tenant_id: 'empresa-b', role: 'BROKER' }, requestedTenantId: 'empresa-a', accountCreatedNow: false });
assert(!foreignAccount.allow, 'conta de outra empresa não é transferida');
const orphanAccount = existingBrokerProfileDecision({ existing: { tenant_id: null, role: 'USER' }, requestedTenantId: 'empresa-a', accountCreatedNow: false });
assert(!orphanAccount.allow, 'conta antiga sem empresa não é capturada');
const orphanLogin = existingBrokerProfileDecision({ existing: null, requestedTenantId: 'empresa-a', accountCreatedNow: false });
assert(!orphanLogin.allow, 'login antigo sem perfil não é capturado');
const adminAccount = existingBrokerProfileDecision({ existing: { tenant_id: 'empresa-a', role: 'ADMIN' }, requestedTenantId: 'empresa-a', accountCreatedNow: false });
assert(!adminAccount.allow, 'administrador existente não é rebaixado a corretor');
const sameBroker = existingBrokerProfileDecision({ existing: { tenant_id: 'empresa-a', role: 'BROKER' }, requestedTenantId: 'empresa-a', accountCreatedNow: false });
assert(sameBroker.allow && sameBroker.mode === 'update', 'corretor existente da mesma empresa é atualizado');

const route = readFileSync(resolve(root, 'app/api/users/create/route.ts'), 'utf8');
const authAt = route.indexOf('getRequestAuthUser(req)');
const serviceAt = route.indexOf('createClient(');
const gateAt = route.indexOf('authorizeBrokerCreate(');
const createAt = route.indexOf('auth.admin.createUser(');
assert(authAt > 0 && authAt < serviceAt, 'sessão é exigida antes de abrir a service role');
assert(gateAt > serviceAt && gateAt < createAt, 'autorização ocorre antes de criar a conta');
assert(!/callerRole\s*=\s*'USER'/.test(route), 'ausência de sessão não vira papel USER');
assert(!/user_metadata\?\.role/.test(route), 'papel do chamador não vem dos metadados da conta');
assert(route.includes("role: brokerUserRole") && !/role:\s*role\b/.test(route), 'papel gravado é sempre corretor');
assert(route.includes("from('companies')"), 'empresa pedida precisa existir');
assert(route.includes('accountCreatedNow: !isExisting'), 'conta existente passa pela regra de mesma empresa');

const usersSelectsCompanyId = /from\('users'\)\s*\.select\('[^']*\bcompany_id\b/;
const assetsRoute = readFileSync(resolve(root, 'app/api/assets/route.ts'), 'utf8');
assert(!usersSelectsCompanyId.test(route), 'perfil do chamador não lê users.company_id (coluna inexistente)');
assert(!usersSelectsCompanyId.test(assetsRoute), '/api/assets não lê users.company_id (coluna inexistente)');

console.log(`users/create guard: ${passed} ok, ${failed} falha(s)`);
if (failed > 0) process.exit(1);
