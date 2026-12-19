import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  resolveOwnersAdminContext,
  resolveOwnersRequestCaller,
} from '../lib/ownersAdmin';
import { extractOwnersApiErrorMessage } from '../lib/ownersApiClient';

function createMockAdmin(usersById: Record<string, Record<string, unknown>>): SupabaseClient {
  return {
    from(table: string) {
      assert.equal(table, 'users');
      return {
        select() {
          return {
            eq(_col: string, id: string) {
              return {
                async maybeSingle() {
                  return { data: usersById[id] || null, error: null };
                },
              };
            },
          };
        },
      };
    },
  } as unknown as SupabaseClient;
}

async function run() {
  // 1. Sem sessão, mesmo com callerUserId forjado -> HTTP 401
  {
    const req = new Request('https://www.svlotes.com.br/api/owners?callerUserId=admin-1');
    const admin = createMockAdmin({
      'admin-1': { id: 'admin-1', role: 'COMPANY_ADMIN', tenant_id: 'tenant-a', status: 'ACTIVE' },
    });
    const res = await resolveOwnersRequestCaller(req, admin, {
      callerUserId: 'admin-1',
      tenantId: 'tenant-a',
    });
    assert.equal(res.ok, false);
    assert.equal(res.status, 401);
    console.log('OK testNoSessionRejectsForgedCallerUserIdWith401');
  }

  // 2. Usuário autenticado sem permissão administrativa (OWNER / BROKER / USER) -> HTTP 403
  for (const role of ['OWNER', 'BROKER', 'CORRETOR', 'USER']) {
    const admin = createMockAdmin({
      'u-1': { id: 'u-1', role, tenant_id: 'tenant-a', status: 'ACTIVE' },
    });
    const res = await resolveOwnersAdminContext(admin, 'u-1', null, 'tenant-a');
    assert.equal(res.ok, false);
    assert.equal(res.status, 403);
  }
  console.log('OK testNonAdminRolesRejectedWith403');

  // 3. Admin inativo -> HTTP 403
  {
    const admin = createMockAdmin({
      'admin-inactive': { id: 'admin-inactive', role: 'COMPANY_ADMIN', tenant_id: 'tenant-a', status: 'INACTIVE' },
    });
    const res = await resolveOwnersAdminContext(admin, 'admin-inactive', null, 'tenant-a');
    assert.equal(res.ok, false);
    assert.equal(res.status, 403);
    console.log('OK testInactiveAdminRejectedWith403');
  }

  // 4. Admin tentando acessar outra empresa -> HTTP 403
  {
    const admin = createMockAdmin({
      'admin-a': { id: 'admin-a', role: 'COMPANY_ADMIN', tenant_id: 'tenant-a', status: 'ACTIVE' },
    });
    const res = await resolveOwnersAdminContext(admin, 'admin-a', null, 'tenant-b');
    assert.equal(res.ok, false);
    assert.equal(res.status, 403);
    console.log('OK testCrossTenantAccessRejectedWith403');
  }

  // 5. Admin sem tenant_id tentando injetar tenantIdOverride -> HTTP 403
  {
    const admin = createMockAdmin({
      'admin-no-tenant': { id: 'admin-no-tenant', role: 'COMPANY_ADMIN', tenant_id: null, status: 'ACTIVE' },
    });
    const res = await resolveOwnersAdminContext(admin, 'admin-no-tenant', null, 'tenant-b');
    assert.equal(res.ok, false);
    assert.equal(res.status, 403);
    console.log('OK testAdminWithoutTenantCannotInjectTenantOverride');
  }

  // 6. Admin legítimo da empresa correta -> permitido
  {
    const admin = createMockAdmin({
      'admin-a': { id: 'admin-a', role: 'COMPANY_ADMIN', tenant_id: 'tenant-a', status: 'ACTIVE' },
    });
    const res = await resolveOwnersAdminContext(admin, 'admin-a', null, 'tenant-a');
    assert.equal(res.ok, true);
    assert.equal(res.tenantId, 'tenant-a');
    assert.equal(res.callerId, 'admin-a');
    console.log('OK testLegitimateCompanyAdminAllowed');
  }

  // 7. Sanitização de erro no client -> nunca [object Object]
  {
    assert.equal(extractOwnersApiErrorMessage({ message: 'Forbidden' }, 403), 'Forbidden');
    assert.equal(
      extractOwnersApiErrorMessage({}, 403),
      'Acesso negado ao módulo de sócios/proprietários (HTTP 403).',
    );
    assert.equal(
      extractOwnersApiErrorMessage('[object Object]', 401),
      'Sua sessão expirou. Faça login novamente.',
    );
    assert.ok(!extractOwnersApiErrorMessage({ code: 'WAF' }, 403).includes('[object Object]'));
    console.log('OK testOwnersApiClientSanitizesErrorMessages');
  }

  // 8. Verificação estática: lib/ownersAdmin.ts não usa fallback callerUserIdFromClient
  {
    const source = fs.readFileSync(path.join(process.cwd(), 'lib/ownersAdmin.ts'), 'utf8');
    assert.ok(!source.includes('user?.id || callerUserIdFromClient'));
    console.log('OK testNoCallerUserIdFallbackInSource');
  }

  console.log('mandatory-owners-security-regression-tests: all passed');
}

void run();
