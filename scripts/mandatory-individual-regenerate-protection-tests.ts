/**
 * Regeneração individual e primeira gravação de HTML: mesma proteção ampliada da regeneração em massa.
 * Estados reproduzem os grupos encontrados em Production (somente leitura, 22/12/2026).
 * Banco simulado em memória — não acessa Supabase.
 * npx tsx scripts/mandatory-individual-regenerate-protection-tests.ts
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  assessContractProtection,
  CONTRACT_PROTECTION_MESSAGES,
} from '../lib/bulkContractRegenerateGuard';
import { persistGeneratedContractHtml } from '../lib/contractRegeneration';
import { FakeDb, type Row } from './fakes/inMemorySupabase';

const root = path.join(__dirname, '..');

function contract(id: string, extra: Row = {}): Row {
  return {
    id,
    tenant_id: 'company-a',
    company_id: 'company-a',
    sale_id: `sale-${id}`,
    status: 'ativo',
    signature_status: null,
    pdf_signed_url: null,
    signed_at: null,
    is_current: true,
    generated_html: null,
    ...extra,
  };
}

function db(contracts: Row[], extra: Partial<Record<string, Row[]>> = {}) {
  return new FakeDb({
    contracts,
    contract_signatures: [],
    contract_signature_parties: [],
    sale_contract_revisions: [],
    ...extra,
  });
}

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

async function decision(d: FakeDb, id: string) {
  const result = await assessContractProtection(d.client(), id);
  return { ...result, reason: result.eligible ? null : result.reason };
}

test('grupo dos 45: espelho PENDING com processo SIGNED é assinado', async () => {
  const d = db([contract('c1', { signature_status: 'PENDING' })], {
    contract_signatures: [{ id: 's1', contract_id: 'c1', signature_status: 'SIGNED' }],
  });
  assert.deepEqual(await decision(d, 'c1'), { eligible: false, reason: 'signed', signed: true });
});

test('grupo dos 61: participante assinado com espelho PENDING é assinatura parcial', async () => {
  const d = db([contract('c1', { signature_status: 'PENDING' })], {
    contract_signatures: [{ id: 's1', contract_id: 'c1', signature_status: 'CLIENT_SIGNED' }],
    contract_signature_parties: [{ id: 'p1', contract_id: 'c1', status: 'SIGNED', signed_at: '2026-12-11T18:28:00Z' }],
  });
  assert.deepEqual(await decision(d, 'c1'), { eligible: false, reason: 'partially_signed', signed: true });
});

test('grupo dos 2: data de assinatura sem status assinado é assinado', async () => {
  const d = db([contract('c1', { status: 'cancelado', signature_status: 'CLIENT_SIGNED', signed_at: '2026-07-01T10:00:00Z' })]);
  assert.equal((await decision(d, 'c1')).reason, 'signed');
});

test('PARTIALLY_SIGNED no processo bloqueia', async () => {
  const d = db([contract('c1')], {
    contract_signatures: [{ id: 's1', contract_id: 'c1', signature_status: 'PARTIALLY_SIGNED' }],
  });
  assert.equal((await decision(d, 'c1')).reason, 'partially_signed');
});

test('assinatura em andamento (PENDING/VIEWED) bloqueia até o cancelamento da solicitação', async () => {
  const d = db([contract('c1', { signature_status: 'VIEWED' }), contract('c2')], {
    contract_signatures: [{ id: 's2', contract_id: 'c2', signature_status: 'PENDING' }],
  });
  assert.equal((await decision(d, 'c1')).reason, 'signature_in_progress');
  assert.equal((await decision(d, 'c2')).reason, 'signature_in_progress');
  assert.equal(CONTRACT_PROTECTION_MESSAGES.signature_in_progress.code, 'SIGNATURE_IN_PROGRESS');
});

test('processo cancelado ou expirado, sem ninguém assinado, libera a regeneração', async () => {
  const d = db([contract('c1', { signature_status: 'CANCELLED' })], {
    contract_signatures: [
      { id: 's1', contract_id: 'c1', signature_status: 'CANCELLED' },
      { id: 's2', contract_id: 'c1', signature_status: 'EXPIRED' },
    ],
    contract_signature_parties: [{ id: 'p1', contract_id: 'c1', status: 'CANCELLED', signed_at: null }],
  });
  assert.deepEqual(await decision(d, 'c1'), { eligible: true, reason: null });
});

test('versão histórica, cancelado e revisão formal bloqueiam', async () => {
  const d = db(
    [
      contract('old', { status: 'superseded', is_current: false }),
      contract('can', { status: 'cancelado' }),
      contract('rev', { is_current: false }),
    ],
    { sale_contract_revisions: [{ id: 'r1', source_contract_id: 'src', new_contract_id: 'rev' }] },
  );
  assert.equal((await decision(d, 'old')).reason, 'historical_version');
  assert.equal((await decision(d, 'can')).reason, 'cancelled');
  assert.equal((await decision(d, 'rev')).reason, 'contract_revision');
});

test('contrato vigente sem assinatura continua regenerável', async () => {
  const d = db([contract('c1')]);
  assert.deepEqual(await decision(d, 'c1'), { eligible: true, reason: null });
});

test('contrato inexistente ou falha de leitura das assinaturas: bloqueia', async () => {
  const d = db([contract('c1')]);
  assert.equal((await decision(d, 'nao-existe')).eligible, false);
  d.failSelect.add('contract_signatures');
  assert.equal((await decision(d, 'c1')).eligible, false);
});

test('primeira gravação de HTML: grava em contrato novo e recusa contrato com assinatura parcial', async () => {
  const d = db(
    [contract('novo'), contract('parcial', { signature_status: 'PENDING' })],
    { contract_signature_parties: [{ id: 'p1', contract_id: 'parcial', status: 'SIGNED', signed_at: '2026-12-01T00:00:00Z' }] },
  );
  assert.equal(await persistGeneratedContractHtml(d.client(), 'novo', '<p>novo</p>', null), true);
  assert.equal(d.row('contracts', 'novo').generated_html, '<p>novo</p>');
  assert.equal(await persistGeneratedContractHtml(d.client(), 'parcial', '<p>x</p>', null), false);
  assert.equal(d.row('contracts', 'parcial').generated_html, null);
  assert.equal(d.writes.filter((w) => w.ids.includes('parcial')).length, 0);
});

test('rota individual aplica a proteção antes de qualquer geração e mantém a revisão de vencimentos', () => {
  const route = fs.readFileSync(path.join(root, 'app/api/contracts/[id]/regenerate/route.ts'), 'utf8');
  const guardAt = route.indexOf('assessContractProtection(supabase, resolvedContractId)');
  const revisionAt = route.indexOf('loadPendingRevisionForSourceContract');
  const regenAt = route.indexOf('await regenerateSaleContract(');
  assert.ok(guardAt > 0, 'rota avalia a proteção');
  assert.ok(guardAt < revisionAt && revisionAt < regenAt, 'proteção, depois revisão pendente, depois regeneração');
  assert.ok(route.includes("protection.reason !== 'signed'"), 'só contrato totalmente assinado segue para a revisão formal');
  assert.ok(route.includes('CONTRACT_REVISION_VERSION'), 'nova versão de revisão continua sem regeneração isolada');
});

test('regenerateSaleContract confere a proteção antes da troca de versão no banco', () => {
  const src = fs.readFileSync(path.join(root, 'lib/contractRegeneration.ts'), 'utf8');
  const fn = src.slice(src.indexOf('export async function regenerateSaleContract('));
  const guardAt = fn.indexOf('assessContractProtection(supabase');
  const rpcAt = fn.indexOf("rpc('replace_current_contract_version'");
  assert.ok(guardAt > 0 && guardAt < rpcAt);
});

async function main() {
  let failed = 0;
  for (const [name, fn] of tests) {
    try {
      await fn();
      console.log(`  ok  ${name}`);
    } catch (err) {
      failed += 1;
      console.log(`  FALHA  ${name}\n        ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  console.log(`\n${tests.length - failed} ok, ${failed} falha(s)`);
  if (failed > 0) process.exit(1);
}

void main();
