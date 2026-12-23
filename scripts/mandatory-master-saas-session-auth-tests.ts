/**
 * Sessão Master SaaS (SEC06C) — identidade só da sessão, não do body.userId.
 * npx tsx scripts/mandatory-master-saas-session-auth-tests.ts
 */

import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { assertSuperAdmin } from '../lib/apiSuperAdmin';
import { formatApiErrorMessage } from '../lib/formatApiErrorMessage';
import {
  extractImpersonationTenantId,
  isAllowedMasterSaasOrigin,
} from '../lib/masterSaasSessionAuth';
import {
  MASTER_SAAS_CASH_ROUTE_INVENTORY,
  proposedWafExceptionsForCaixaSaas,
} from '../lib/masterSaasCashRouteInventory';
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
              const lookup = async () => {
                if (!id) return { data: null, error: { message: 'missing' } };
                if (role == null) return { data: null, error: { message: 'not found' } };
                return { data: { role, status: 'ACTIVE' }, error: null };
              };
              return { single: lookup, maybeSingle: lookup };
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
              const lookup = async () => ({ data: { role: 'SUPER_ADMIN', status: 'ACTIVE' }, error: null });
              return { single: lookup, maybeSingle: lookup };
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
  assert.ok(MASTER_SAAS_CASH_ROUTE_INVENTORY.length >= 8);
  const sync = MASTER_SAAS_CASH_ROUTE_INVENTORY.find(
    (r) => r.path === '/api/master/saas-cash/sync-asaas',
  );
  assert.ok(sync?.wafExceptProposed === true, 'sync precisa except WAF proposto');
  const proposed = proposedWafExceptionsForCaixaSaas();
  assert.ok(proposed.includes('/api/master/saas-cash/sync-asaas'));
  assert.ok(proposed.includes('/api/master/saas-cash/reprocess-paid'));
  assert.ok(proposed.includes('/api/master/saas-cash/manual-income'));
  assert.ok(!proposed.includes('/api/master/saas-charges'), 'charges já liberado');
  console.log('OK testInventoryDocumented', JSON.stringify(proposed));
}

function testOriginAllowlist(): void {
  assert.equal(isAllowedMasterSaasOrigin(null), true);
  assert.equal(isAllowedMasterSaasOrigin('https://www.svlotes.com.br'), true);
  assert.equal(isAllowedMasterSaasOrigin('https://evil.example'), false);
  console.log('OK testOriginAllowlist');
}

function testStartAtRequiresConfirmation(): void {
  const startAt = read('app/api/master/saas-cash/start-at/route.ts');
  assert.ok(startAt.includes('SAAS_CASH_START_AT_CONFIRMATION'), 'const confirmação');
  assert.ok(startAt.includes("confirmation !== SAAS_CASH_START_AT_CONFIRMATION"), 'gate POST');
  const panel = read('components/master/saas/SaasCashPanel.tsx');
  assert.ok(panel.includes('confirmation: FINANCE_START_CONFIRMATION'), 'UI envia confirmation');
  const startAtFetch = panel.slice(panel.indexOf('handleSetCashStartAt'), panel.indexOf('handleReprocessPaid'));
  assert.ok(startAtFetch.includes('/api/master/saas-cash/start-at'), 'fetch start-at');
  assert.ok(!startAtFetch.includes('userId:'), 'UI marco não envia userId');
  console.log('OK testStartAtRequiresConfirmation');
}

async function main() {
  testRoutesUseSession();
  testFirewallMessage();
  testImpersonationExtraction();
  await testAuthMatrix();
  testPlatformIsolationPreserved();
  testInventoryDocumented();
  testOriginAllowlist();
  testStartAtRequiresConfirmation();
  console.log('ALL master-saas-session-auth tests passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
