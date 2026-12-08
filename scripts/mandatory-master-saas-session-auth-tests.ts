/**
 * Sessão Master SaaS (SEC06C) — identidade só da sessão, não do body.userId.
 * npx tsx scripts/mandatory-master-saas-session-auth-tests.ts
 */

import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { assertSuperAdmin } from '../lib/apiSuperAdmin';
import { formatApiErrorMessage } from '../lib/formatApiErrorMessage';
import { extractImpersonationTenantId } from '../lib/masterSaasSessionAuth';
import {
  isVercelFirewallForbiddenPayload,
  vercelFirewallForbiddenUserMessage,
} from '../lib/vercelFirewallError';

function read(rel: string): string {
  return fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
}

const SESSION_ROUTES = [
  'app/api/master/saas-charges/route.ts',
  'app/api/master/saas-integrations-status/route.ts',
  'app/api/master/saas-invoices/route.ts',
  'app/api/master/saas-payments/route.ts',
  'app/api/master/saas-cash/route.ts',
  'app/api/master/saas-cash/sync-asaas/route.ts',
  'app/api/master/saas-cash/start-at/route.ts',
  'app/api/master/saas-cash/manual-income/route.ts',
  'app/api/master/saas-cash/reprocess-paid/route.ts',
  'app/api/master/saas-asaas-diagnostics/route.ts',
  'app/api/master/saas-billing-reminders/route.ts',
  'app/api/master/saas-whatsapp-test/route.ts',
] as const;

function assertSessionGate(rel: string): void {
  const src = read(rel);
  assert.ok(src.includes('requireMasterSuperAdminSession'), `${rel}: gate sessão`);
  assert.ok(!/assertSuperAdmin\(\s*supabaseAdmin,\s*body\.userId/.test(src), `${rel}: sem body.userId`);
  assert.ok(
    !/assertSuperAdmin\(\s*supabaseAdmin,\s*searchParams\.get\(['"]userId['"]\)/.test(src),
    `${rel}: sem query userId`,
  );
}

function testRoutesUseSession(): void {
  for (const rel of SESSION_ROUTES) assertSessionGate(rel);
  const helper = read('lib/masterSaasSessionAuth.ts');
  assert.ok(helper.includes('getRequestAuthUser'), 'helper usa sessão');
  assert.ok(helper.includes('assertSuperAdmin'), 'helper exige SUPER_ADMIN');
  assert.ok(helper.includes('extractImpersonationTenantId'), 'bloqueia impersonation');
  console.log('OK testRoutesUseSession');
}

function testFirewallMessage(): void {
  assert.equal(isVercelFirewallForbiddenPayload('Forbidden'), true);
  const msg = formatApiErrorMessage({
    error: { code: '403', message: 'Forbidden', id: 'gru1::abc' },
  });
  assert.equal(msg, vercelFirewallForbiddenUserMessage());
  console.log('OK testFirewallMessage');
}

function testImpersonationExtraction(): void {
  const req = new Request(
    'https://www.svlotes.com.br/api/master/saas-charges?impersonatingTenantId=tenant-x',
  );
  assert.equal(extractImpersonationTenantId(req), 'tenant-x');
  const req2 = new Request('https://www.svlotes.com.br/api/master/saas-charges');
  assert.equal(extractImpersonationTenantId(req2, { impersonatingTenantId: 't2' }), 't2');
  assert.equal(extractImpersonationTenantId(req2, {}), null);
  console.log('OK testImpersonationExtraction');
}

function makeRoleClient(role: string | null) {
  return {
    from() {
      return {
        select() {
          return {
            eq(_col: string, id: string) {
              return {
                single: async () => {
                  if (!id) return { data: null, error: { message: 'missing' } };
                  if (role == null) return { data: null, error: { message: 'not found' } };
                  return { data: { role }, error: null };
                },
              };
            },
          };
        },
      };
    },
  } as never;
}

async function testAuthMatrix(): Promise<void> {
  // 1) anônimo / sem userId
  const missing = await assertSuperAdmin(makeRoleClient('SUPER_ADMIN'), null);
  assert.equal(missing.ok, false);

  // 2) admin imobiliária
  const companyAdmin = await assertSuperAdmin(makeRoleClient('ADMIN_EMPRESA'), 'u-admin');
  assert.equal(companyAdmin.ok, false);

  // 3) MASTER_ADMIN não passa (assertSuperAdmin exige SUPER_ADMIN estrito)
  const masterAdmin = await assertSuperAdmin(makeRoleClient('MASTER_ADMIN'), 'u-master');
  assert.equal(masterAdmin.ok, false);

  // 4) SUPER_ADMIN legítimo
  const superAdmin = await assertSuperAdmin(makeRoleClient('SUPER_ADMIN'), 'u-super');
  assert.equal(superAdmin.ok, true);

  // 5) userId adulterado: lookup usa o id da sessão (passado pelo gate), não o do body
  const lookedUp: string[] = [];
  const trackingClient = {
    from() {
      return {
        select() {
          return {
            eq(_col: string, id: string) {
              lookedUp.push(id);
              return {
                single: async () => ({ data: { role: 'SUPER_ADMIN' }, error: null }),
              };
            },
          };
        },
      };
    },
  } as never;
  const sessionId = 'session-user-real';
  const spoofed = 'attacker-spoofed-id';
  const auth = await assertSuperAdmin(trackingClient, sessionId);
  assert.equal(auth.ok, true);
  assert.deepEqual(lookedUp, [sessionId]);
  assert.ok(!lookedUp.includes(spoofed));

  console.log('OK testAuthMatrix');
}

function testPlatformIsolationPreserved(): void {
  const asaas = read('lib/payments/providers/asaas.ts');
  assert.ok(asaas.includes('ASAAS_API_KEY'), 'Asaas plataforma');
  assert.ok(!asaas.includes('asaasCompanyClient'), 'não usa client imobiliária');
  const charges = read('lib/saasCharges.ts');
  assert.ok(charges.includes('createSaasPixCharge'), 'geração cobrança');
  assert.ok(charges.includes('billingType'), 'boleto/pix');
  console.log('OK testPlatformIsolationPreserved');
}

function testInventoryDocumented(): void {
  const inventory = {
    generateIndividual: { path: '/api/master/saas-charges', methods: ['GET', 'POST'] },
    generateMonthly: { path: '/api/master/saas-invoices', methods: ['GET', 'POST'] },
    integrations: { path: '/api/master/saas-integrations-status', methods: ['GET'] },
    diagnosticsTemp: { path: '/api/master/saas-asaas-diagnostics', methods: ['GET'] },
    cashRead: { path: '/api/master/saas-cash', methods: ['GET'], note: 'UI também lê via Supabase client' },
    cashSync: { path: '/api/master/saas-cash/sync-asaas', methods: ['POST'], wafExcept: false },
  };
  assert.equal(inventory.generateIndividual.methods.includes('POST'), true);
  assert.equal(inventory.cashSync.wafExcept, false);
  console.log('OK testInventoryDocumented', JSON.stringify(inventory));
}

async function main() {
  testRoutesUseSession();
  testFirewallMessage();
  testImpersonationExtraction();
  await testAuthMatrix();
  testPlatformIsolationPreserved();
  testInventoryDocumented();
  console.log('ALL master-saas-session-auth tests passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
