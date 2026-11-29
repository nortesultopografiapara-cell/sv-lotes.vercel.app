/**
 * npx tsx scripts/mandatory-auth07b4-regression-tests.ts
 * Regressões da SEC.AUTH.07B.4. Não grava banco e não emite cobrança.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { activeTenantLookupPlan, resolveActiveTenantId } from '../lib/activeTenant';
import {
  contractListSelectFromColumnNames,
  loadContractsListForTenant,
  runContractsSelectWithFallback,
} from '../lib/contractsListService';
import { financeModuleLoadDecision } from '../lib/finance/financeModuleLoadDecision';
import { parseMissingContractColumn } from '../lib/contractRegeneration';
import { authorizeBrokerCreate } from '../lib/security/usersIdentityGuard';

async function main() {
let failed = 0;
function assert(name: string, ok: boolean) {
  console.log(`${ok ? 'PASSOU' : 'FALHOU'} — ${name}`);
  if (!ok) failed += 1;
}

const superUser = { id: 'c3000001-0000-4000-8000-000000000001', role: 'SUPER_ADMIN', tenant_id: null };
assert(
  'super administrador sem empresa não consulta o banco',
  activeTenantLookupPlan(superUser) === 'impersonation',
);
assert(
  'resolve do super administrador não lança ReferenceError',
  (await resolveActiveTenantId(superUser)) === null,
);
assert(
  'usuário com tenant usa o perfil',
  activeTenantLookupPlan({ id: 'u', role: 'ADMIN', tenant_id: 'empresa-a' }) === 'profile',
);
assert(
  'usuário comum sem tenant ainda pode consultar o próprio perfil no browser',
  activeTenantLookupPlan({ id: 'u', role: 'USER', tenant_id: null }) === 'database',
);
assert(
  'consulta de tenant no servidor sem janela devolve nulo',
  (await resolveActiveTenantId({ id: 'u', role: 'USER', tenant_id: null })) === null,
);

const selectCompany = financeModuleLoadDecision({ isSuperAdmin: true, tenantId: null });
assert('super administrador sem empresa não inicia a carga', selectCompany.action === 'stop' && Boolean(selectCompany.message));
assert(
  'empresa selecionada libera a carga',
  financeModuleLoadDecision({ isSuperAdmin: true, tenantId: 'empresa-a' }).action === 'load',
);
assert(
  'usuário sem empresa para sem mensagem de seleção',
  financeModuleLoadDecision({ isSuperAdmin: false, tenantId: null }).message === null,
);

let contractQueries = 0;
const untouched = {
  from() {
    contractQueries += 1;
    throw new Error('consulta sem empresa');
  },
};
const blocked = await loadContractsListForTenant(untouched as never, {
  tenantId: null,
  isPlatformAdmin: true,
});
assert('contratos do super administrador sem empresa não consultam a tabela', contractQueries === 0);
assert(
  'a lista pede a empresa em vez de acusar coluna ausente',
  blocked.rows.length === 0 &&
    Boolean(blocked.error?.includes('Selecione uma empresa')) &&
    !blocked.error?.includes('needs_regenerar'),
);

assert(
  'o parser reconhece a coluna ausente',
  parseMissingContractColumn('column contracts.needs_regenerar does not exist') === 'needs_regenerar',
);
assert(
  'amostra sem a coluna não a coloca no select',
  !contractListSelectFromColumnNames(['id', 'contract_number', 'status']).includes('needs_regenerar'),
);
assert(
  'o select desejado continua pedindo needs_regenerar quando a coluna existe',
  contractListSelectFromColumnNames(['id', 'contract_number', 'status', 'needs_regenerar']).includes('needs_regenerar'),
);

const fallbackClient = {
  from() {
    return {
      select(select: string) {
        const query = {
          or() {
            return query;
          },
          eq() {
            return query;
          },
          order() {
            if (select.includes('needs_regenerar')) {
              return Promise.resolve({
                data: null,
                error: { message: 'column contracts.needs_regenerar does not exist' },
              });
            }
            return Promise.resolve({ data: [{ id: 'contrato-1' }], error: null });
          },
          limit() {
            return Promise.resolve({ data: [], error: null });
          },
        };
        return query;
      },
    };
  },
};
const fallback = await runContractsSelectWithFallback(fallbackClient as never, 'empresa-a');
assert('fallback remove needs_regenerar e conclui a lista', fallback.error === null && fallback.rows.length === 1);
assert('o select usado não depende da coluna ausente', !fallback.selectUsed.includes('needs_regenerar'));

const createRoute = readFileSync(path.join(process.cwd(), 'app/api/users/create/route.ts'), 'utf8');
const profileSelect = createRoute.slice(createRoute.indexOf('.from(\'users\')'), createRoute.indexOf('maybeSingle()'));
assert('o perfil do corretor não seleciona users.company_id', !profileSelect.includes('company_id'));
assert('o perfil do corretor lê papel, status e tenant', profileSelect.includes('role, status, tenant_id'));

const companyA = 'a1a1a1a1-a1a1-41a1-81a1-a1a1a1a1a1a1';
const companyB = 'b2b2b2b2-b2b2-42b2-82b2-b2b2b2b2b2b2';
const crossA = authorizeBrokerCreate({
  sessionUserId: 'admin-a',
  callerRole: 'ADMIN',
  callerStatus: 'ACTIVE',
  callerTenantId: companyA,
  requestedTenantId: companyB,
});
const crossB = authorizeBrokerCreate({
  sessionUserId: 'admin-b',
  callerRole: 'ADMIN',
  callerStatus: 'ACTIVE',
  callerTenantId: companyB,
  requestedTenantId: companyA,
});
const common = authorizeBrokerCreate({
  sessionUserId: 'comum',
  callerRole: 'USER',
  callerStatus: 'ACTIVE',
  callerTenantId: companyA,
  requestedTenantId: companyA,
});
const broker = authorizeBrokerCreate({
  sessionUserId: 'corretor',
  callerRole: 'BROKER',
  callerStatus: 'ACTIVE',
  callerTenantId: companyA,
  requestedTenantId: companyA,
});
const owner = authorizeBrokerCreate({
  sessionUserId: 'proprietario',
  callerRole: 'OWNER',
  callerStatus: 'ACTIVE',
  callerTenantId: companyA,
  requestedTenantId: companyA,
});
const inactive = authorizeBrokerCreate({
  sessionUserId: 'inativo',
  callerRole: 'ADMIN',
  callerStatus: 'INACTIVE',
  callerTenantId: companyA,
  requestedTenantId: companyA,
});
const missing = authorizeBrokerCreate({
  sessionUserId: null,
  callerRole: 'ADMIN',
  callerStatus: 'ACTIVE',
  callerTenantId: companyA,
  requestedTenantId: companyA,
});
const sameCompany = authorizeBrokerCreate({
  sessionUserId: 'admin-a',
  callerRole: 'ADMIN',
  callerStatus: 'ACTIVE',
  callerTenantId: companyA,
  requestedTenantId: companyA,
});
const platform = authorizeBrokerCreate({
  sessionUserId: 'super',
  callerRole: 'SUPER_ADMIN',
  callerStatus: 'ACTIVE',
  callerTenantId: null,
  requestedTenantId: companyA,
});
assert('administrador A na empresa B recebe 403', !crossA.allow && crossA.status === 403);
assert('administrador B na empresa A recebe 403', !crossB.allow && crossB.status === 403);
assert('usuário comum recebe 403', !common.allow && common.status === 403);
assert('corretor recebe 403', !broker.allow && broker.status === 403);
assert('proprietário recebe 403', !owner.allow && owner.status === 403);
assert('usuário inativo recebe 403', !inactive.allow && inactive.status === 403);
assert('sessão ausente recebe 401', !missing.allow && missing.status === 401);
assert('administrador na própria empresa passa', sameCompany.allow && sameCompany.reason === 'same_tenant');
assert('SUPER_ADMIN exato passa', platform.allow && platform.reason === 'platform_admin');

const activeTenantSource = readFileSync(path.join(process.cwd(), 'lib/activeTenant.ts'), 'utf8');
assert(
  'a consulta de tenant importa o cliente antes de usá-lo',
  activeTenantSource.includes("const { supabase } = await import('@/lib/supabase')"),
);
assert(
  'a consulta de users não pede company_id',
  activeTenantSource.includes(".select('tenant_id')") &&
    !activeTenantSource.includes(".select('tenant_id, company_id')"),
);
assert(
  'a consulta importada fica depois do plano de impersonação',
  activeTenantSource.indexOf("plan === 'impersonation'") < activeTenantSource.indexOf("await import('@/lib/supabase')"),
);

if (failed > 0) {
  console.error(`${failed} teste(s) falharam`);
  process.exit(1);
}
console.log('auth 07b4 regression: ok');
}

main();
