/**
 * Testes do diagnóstico GET-only Master SaaS Asaas (temporário Fase 03).
 * npx tsx scripts/mandatory-saas-asaas-diagnostics-tests.ts
 */

import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {
  isAllowedSaasAsaasDiagnosticAction,
  SAAS_ASAAS_DIAGNOSTIC_COMPANIES,
  SAAS_ASAAS_DIAGNOSTICS_TEMPORARY,
} from '../lib/master/saasAsaasDiagnostics';

function read(rel: string): string {
  return fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
}

function testAllowlist(): void {
  assert.equal(SAAS_ASAAS_DIAGNOSTICS_TEMPORARY, false);
  assert.equal(SAAS_ASAAS_DIAGNOSTIC_COMPANIES.length, 4);
  assert.ok(isAllowedSaasAsaasDiagnosticAction('config'));
  assert.ok(isAllowedSaasAsaasDiagnosticAction('december_charges'));
  assert.ok(isAllowedSaasAsaasDiagnosticAction('customer'));
  assert.equal(isAllowedSaasAsaasDiagnosticAction('delete'), false);
  assert.equal(isAllowedSaasAsaasDiagnosticAction('http://evil'), false);
  console.log('OK testAllowlist');
}

function testRouteGuards(): void {
  const route = read('app/api/master/saas-asaas-diagnostics/route.ts');
  assert.ok(route.includes('requireMasterSuperAdminSession'), 'exige sessão Master');
  assert.ok(route.includes("export async function GET"), 'somente GET');
  assert.ok(!route.includes('export async function POST'), 'sem POST');
  assert.ok(!route.includes('export async function PUT'), 'sem PUT');
  assert.ok(!route.includes('export async function DELETE'), 'sem DELETE');
  assert.ok(route.includes('isAllowedSaasAsaasDiagnosticAction'), 'allowlist action');
  assert.ok(route.includes('SAAS_ASAAS_DIAGNOSTIC_COMPANIES'), 'allowlist empresas');
  assert.ok(!route.includes('ASAAS_API_KEY'), 'não imprime chave');
  assert.ok(route.includes('TEMPORÁRIO') || route.includes('TEMPORARIO') || route.includes('TEMPORARY') || route.includes('temporário') || route.includes('Tempor'), 'marcado temporário');
  const helper = read('lib/masterSaasSessionAuth.ts');
  assert.ok(helper.includes('getRequestAuthUser'), 'helper sessão');
  assert.ok(helper.includes('assertSuperAdmin'), 'helper SUPER_ADMIN');
  console.log('OK testRouteGuards');
}

function testPlatformIsolation(): void {
  const lib = read('lib/master/saasAsaasDiagnostics.ts');
  assert.ok(lib.includes('ASAAS_API_KEY'), 'usa chave da plataforma');
  assert.ok(!lib.includes('asaasCompanyClient'), 'não usa client tenant');
  assert.ok(!lib.includes('bank_credentials'), 'não lê credencial imobiliária');
  assert.ok(lib.includes("method: 'GET'"), 'somente GET no cliente Asaas');
  assert.ok(!lib.includes("method: 'POST'"), 'sem POST Asaas');
  assert.ok(!lib.includes("method: 'DELETE'"), 'sem DELETE Asaas');
  assert.ok(lib.includes('usesCompanyTenantCredentials: false'), 'declara isolamento');
  console.log('OK testPlatformIsolation');
}

function testErrorFormattingShared(): void {
  const fetchHelper = read('lib/fetchJsonWithTimeout.ts');
  assert.ok(fetchHelper.includes('formatApiErrorMessage'));
  assert.ok(!fetchHelper.includes('String(body.error)'));
  const cashPanel = read('components/master/saas/SaasCashPanel.tsx');
  assert.ok(cashPanel.includes('formatApiErrorMessage'));
  console.log('OK testErrorFormattingShared');
}

function main() {
  testAllowlist();
  testRouteGuards();
  testPlatformIsolation();
  testErrorFormattingShared();
  console.log('ALL saas-asaas-diagnostics tests passed');
}

main();
