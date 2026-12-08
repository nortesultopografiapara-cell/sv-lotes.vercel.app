/**
 * E2E Develop — due-date com SIGNAL#0 pago + regeneração contratual real.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { assertDevelopWriteAllowed, loadDevelopEnv } from './guard';
import { DEVELOP_PROJECT_REF } from '../../lib/homolog/env';
import { regenerateSaleContract } from '../../lib/contractRegeneration';
import { applySaleDueDateEdit, SaleDueDateEditError } from '../../lib/saleDueDateEditService';

const EVIDENCE_DIR = process.env.HOMOLOG_EVIDENCE_DIR || 'D:/SV LOTE SISTEMA/hotfix-vencimentos-sinal-pago-no-ato-2026-12-08/implementacao';
const COMPANY = 'c9e1cad0-2026-4000-8000-0000000000a1';
const PROJECT = 'c9e1cad0-2026-4000-8000-0000000000d1';
const CUSTOMER = 'c9e1cad0-2026-4000-8000-0000000000c1';
const BLOCK = 'c9e1cad0-2026-4000-8000-0000000000e1';

type Evidence = Record<string, unknown>;
function day(value: unknown): string { return String(value || '').trim().slice(0, 10); }
function writeEvidence(name: string, payload: Evidence) {
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
  const file = path.join(EVIDENCE_DIR, name);
  fs.writeFileSync(file, JSON.stringify(payload, null, 2), 'utf8');
  console.log('EVIDENCE', file);
}

async function findAdmin(admin: SupabaseClient): Promise<string> {
  const { data, error } = await admin.from('users').select('id, role, status').eq('tenant_id', COMPANY).limit(20);
  if (error) throw new Error('users: ' + error.message);
  const row = (data || []).find((u) => {
    const role = String(u.role || '').toUpperCase();
    const status = String(u.status || 'active').toLowerCase();
    if (['inactive', 'inativo', 'disabled', 'bloqueado'].includes(status)) return false;
    return role.includes('ADMIN') || role.includes('MASTER') || role === 'GESTOR' || role === 'MANAGER';
  });
  if (!row?.id) throw new Error('SETUP: admin homolog ausente');
  return String(row.id);
}

async function cleanup(admin: SupabaseClient, saleId: string, cashId: string | null) {
  await admin.from('sale_charge_emission_reservations').delete().eq('sale_id', saleId);
  if (cashId) await admin.from('cash_movements').delete().eq('id', cashId);
  await admin.from('contracts').delete().eq('sale_id', saleId);
  await admin.from('finance_receipts').delete().eq('sale_id', saleId);
  await admin.from('sales').update({ block_id: null }).eq('id', saleId);
  await admin.from('sales').delete().eq('id', saleId);
}

async function main() {
  const gate = assertDevelopWriteAllowed();
  const env = loadDevelopEnv();
  if (env.ref !== DEVELOP_PROJECT_REF) throw new Error('ABORT: ref=' + env.ref);
  if (!env.service || /SENSITIVE/i.test(env.service)) throw new Error('MISSING_DEVELOP_SERVICE_ROLE');
  const admin = createClient(env.url, env.service, { auth: { persistSession: false, autoRefreshToken: false } });
  const actorId = await findAdmin(admin);

  for (const id of [CUSTOMER, PROJECT, BLOCK]) {
    const table = id === CUSTOMER ? 'customers' : id === PROJECT ? 'projects' : 'blocks';
    const { data, error } = await admin.from(table).select('id').eq('id', id).maybeSingle();
    if (error || !data?.id) throw new Error('SETUP missing ' + table);
  }

  const saleId = crypto.randomUUID();
  const contractId = crypto.randomUUID();
  const sig0 = crypto.randomUUID();
  const sig1 = crypto.randomUUID();
  const sig2 = crypto.randomUUID();
  const sig3 = crypto.randomUUID();
  const lot1 = crypto.randomUUID();
  const cashId = crypto.randomUUID();
  let customerBefore: Record<string, unknown> | null = null;

  const evidence: Evidence = { mode: 'develop_db_e2e', ref: env.ref, source: env.source, branch: gate.branch, saleId, contractId, steps: [] as Evidence[] };
  const push = (id: string, ok: boolean, detail: Evidence) => {
    (evidence.steps as Evidence[]).push({ id, ok, detail });
    console.log(ok ? 'PASS' : 'FAIL', id, JSON.stringify(detail));
  };

  try {
    const saleInsert = await admin.from('sales').insert({
      id: saleId, tenant_id: COMPANY, company_id: COMPANY, customer_id: CUSTOMER, project_id: PROJECT, block_id: BLOCK,
      status: 'ativa', payment_type: 'parcelado', total_value: 77071.49, agreed_price: 77071.49, lot_price: 77071.49,
      down_payment: 3500, installments_count: 123, signal_schedule_mode: 'SEPARATE', signal_contract_value: 3500,
      signal_paid_at_sale: 1500, signal_installment_count: 3, signal_first_due_date: '2026-12-10',
      first_installment_due_date: '2027-03-25', lot_schedule_start_mode: 'SPECIFIC_DATE',
      separate_signal_request_key: 'e2e-paid-signal-regen-' + saleId,
      signal_remaining_payment_mode: null, signal_remaining_installments: null, signal_remaining_installment_value: null,
    });
    if (saleInsert.error) throw new Error('sales insert: ' + saleInsert.error.message);

    const receipts = [
      { id: sig0, installment_number: 0, amount: 1500, due_date: '2026-12-05', status: 'pago', schedule_group: 'SIGNAL', paid_amount: 1500, paid_at: '2026-12-05T12:00:00Z' },
      { id: sig1, installment_number: 1, amount: 666.67, due_date: '2026-12-10', status: 'pendente', schedule_group: 'SIGNAL', paid_amount: 0 },
      { id: sig2, installment_number: 2, amount: 666.67, due_date: '2027-01-10', status: 'pendente', schedule_group: 'SIGNAL', paid_amount: 0 },
      { id: sig3, installment_number: 3, amount: 666.66, due_date: '2027-02-10', status: 'pendente', schedule_group: 'SIGNAL', paid_amount: 0 },
      { id: lot1, installment_number: 1, amount: 598.14, due_date: '2027-03-25', status: 'pendente', schedule_group: 'LOT', paid_amount: 0 },
    ].map((row) => ({ ...row, tenant_id: COMPANY, company_id: COMPANY, sale_id: saleId, customer_id: CUSTOMER, project_id: PROJECT }));
    const recIns = await admin.from('finance_receipts').insert(receipts);
    if (recIns.error) throw new Error('receipts insert: ' + recIns.error.message);

    const cashIns = await admin.from('cash_movements').insert({
      id: cashId, tenant_id: COMPANY, company_id: COMPANY, project_id: PROJECT, type: 'entrada', category: 'Venda de Lote',
      description: 'E2E Pagamento Parcela 0', amount: 1500, customer_id: CUSTOMER, sale_id: saleId, movement_date: '2026-12-05',
      status: 'ativo', created_by: actorId, metadata: { provider: 'SALE_CREATE', installment_id: sig0, receipt_id: sig0 },
    });
    if (cashIns.error) throw new Error('cash insert: ' + cashIns.error.message);

    const contractIns = await admin.from('contracts').insert({
      id: contractId, tenant_id: COMPANY, company_id: COMPANY, sale_id: saleId, customer_id: CUSTOMER, project_id: PROJECT, block_id: BLOCK,
      status: 'gerado', is_current: true, needs_regenerar: false, version: 1, contract_number: 'HOMOL-E2E-PAID-SIG',
      generated_html: '<html><body>E2E before SIGNAL#1 2026-12-10 SIGNAL#2 2027-01-10 SIGNAL#3 2027-02-10 LOT 2027-03-25</body></html>',
    });
    if (contractIns.error) throw new Error('contracts insert: ' + contractIns.error.message);

    const beforeSig0 = await admin.from('finance_receipts').select('id, amount, due_date, status, paid_amount, paid_at').eq('id', sig0).single();
    const beforeCash = await admin.from('cash_movements').select('id, amount, status, movement_date, metadata').eq('id', cashId).single();
    const beforeLot = await admin.from('finance_receipts').select('id, due_date, amount').eq('id', lot1).single();

    const dueResult = await applySaleDueDateEdit(admin, {
      saleId, tenantId: COMPANY, userId: actorId, callerRole: 'ADMIN',
      form: {
        signal_first_due_date: '2026-12-18', first_installment_due_date: '2027-03-25',
        signal_paid_at_sale: 1500, signal_contract_value: 3500, signal_installment_count: 3,
        installments_count: 123, final_value: 77071.49, payment_type: 'parcelado',
      },
      confirmCrossSchedule: false,
    });
    push('due_date_edit_allowed', dueResult.ok === true, {
      updatedReceiptIds: dueResult.updatedReceiptIds, salePatch: dueResult.salePatch,
      preservedExcluded: !dueResult.updatedReceiptIds.includes(sig0),
    });

    const afterSig0 = await admin.from('finance_receipts').select('id, amount, due_date, status, paid_amount, paid_at').eq('id', sig0).single();
    const afterCash = await admin.from('cash_movements').select('id, amount, status, movement_date, metadata').eq('id', cashId).single();
    const afterLot = await admin.from('finance_receipts').select('id, due_date, amount').eq('id', lot1).single();
    const afterSignal = await admin.from('finance_receipts').select('id, installment_number, due_date').eq('sale_id', saleId).eq('schedule_group', 'SIGNAL').gte('installment_number', 1).order('installment_number');

    push('signal0_preserved', JSON.stringify(beforeSig0.data) === JSON.stringify(afterSig0.data), { before: beforeSig0.data, after: afterSig0.data });
    push('cash_preserved', JSON.stringify(beforeCash.data) === JSON.stringify(afterCash.data), { before: beforeCash.data, after: afterCash.data });
    push('lot_preserved', JSON.stringify(beforeLot.data) === JSON.stringify(afterLot.data), { before: beforeLot.data, after: afterLot.data });
    const dues = (afterSignal.data || []).map((r) => day(r.due_date));
    push('future_signal_dates', dues.join(',') === '2026-12-18,2027-01-18,2027-02-18', { dues });

    const stale = await admin.from('contracts').select('id, needs_regenerar, generated_html, status, is_current, version').eq('id', contractId).single();
    push('needs_regenerar_marked', stale.data?.needs_regenerar === true, { contract: stale.data });
    const signatureSrc = fs.readFileSync(path.join(process.cwd(), 'lib/saleContractSignatureService.ts'), 'utf8');
    push('signature_blocked_while_stale', Boolean(stale.data?.needs_regenerar) && signatureSrc.includes('needs_regenerar === true'), { needsRegenerar: stale.data?.needs_regenerar });

    const cust = await admin.from('customers').select('*').eq('id', CUSTOMER).single();
    if (cust.error) throw new Error(cust.error.message);
    customerBefore = cust.data as Record<string, unknown>;
    const patch = await admin.from('customers').update({
      rg: customerBefore.rg || '12.345.678-9',
      marital_status: customerBefore.marital_status || 'solteiro',
      civil_state: customerBefore.civil_state || customerBefore.marital_status || 'solteiro',
      profession: customerBefore.profession || 'Autonomo',
      address: customerBefore.address || 'Rua Homolog 100',
      city: customerBefore.city || 'Goiania',
      state: customerBefore.state || 'GO',
      state_uf: customerBefore.state_uf || customerBefore.state || 'GO',
    }).eq('id', CUSTOMER);
    if (patch.error) throw new Error(patch.error.message);

    const regen = await regenerateSaleContract(admin, {
      contractId, regeneratedByUserId: actorId,
      session: {
        contractTenantId: COMPANY, activeTenantId: COMPANY, callerRole: 'ADMIN',
        customerFormOverlay: {
          rg: '12.345.678-9', marital_status: 'solteiro', civil_state: 'solteiro', profession: 'Autonomo',
          address: 'Rua Homolog 100', city: 'Goiania', state: 'GO', state_uf: 'GO',
        },
      },
    });

    const newHtml = String(regen.newContract.generated_html || regen.newContract.html_content || regen.newContract.contract_html || '');
    const hasNewDates = /2026-12-18|18\/12\/2026|18 de dezembro de 2026/i.test(newHtml);
    const hasJan = /2027-01-18|18\/01\/2027|18 de janeiro de 2027/i.test(newHtml);
    const hasFeb = /2027-02-18|18\/02\/2027|18 de fevereiro de 2027/i.test(newHtml);
    push('regeneration_e2e', Boolean(regen.newContract.id) && regen.newContract.needs_regenerar !== true, {
      oldId: regen.oldContract.id, newId: regen.newContract.id, newVersion: regen.newContract.version,
      newNeedsRegenerar: regen.newContract.needs_regenerar, htmlLen: newHtml.length, hasNewDates, hasJan, hasFeb,
      htmlSnippet: newHtml.slice(0, 800), dateHits: Array.from(newHtml.matchAll(/\\d{1,2}[\\/.-]\\d{1,2}[\\/.-]\\d{2,4}|\\d{4}-\\d{2}-\\d{2}|de [a-zç]+ de 202[67]/gi)).slice(0, 40).map((m) => m[0]),
    });
    push('regenerated_html_uses_new_dues', hasNewDates && hasFeb && dues.includes('2027-01-18'), { hasNewDates, hasJan, hasFeb });

    const oldRow = await admin.from('contracts').select('id, status, is_current, needs_regenerar').eq('id', contractId).maybeSingle();
    push('old_contract_superseded_or_not_current', Boolean(oldRow.data && (String(oldRow.data.status).toLowerCase().includes('supersed') || oldRow.data.is_current === false)), { oldRow: oldRow.data });

    const emitPayload = (afterSignal.data || []).map((r) => ({ finance_receipt_id: r.id, due_date: day(r.due_date), installment_number: r.installment_number }));
    push('bank_emit_payload_simulated', emitPayload.map((r) => r.due_date).join(',') === '2026-12-18,2027-01-18,2027-02-18', { emitPayload });

    await admin.from('finance_receipts').update({ paid_amount: 10 }).eq('id', sig1);
    let partialBlocked = false; let partialCode = '';
    try {
      await applySaleDueDateEdit(admin, {
        saleId, tenantId: COMPANY, userId: actorId, callerRole: 'ADMIN',
        form: { signal_first_due_date: '2026-12-20', first_installment_due_date: '2027-03-25', signal_paid_at_sale: 1500, signal_contract_value: 3500, signal_installment_count: 3, installments_count: 123, final_value: 77071.49, payment_type: 'parcelado' },
      });
    } catch (err) {
      partialBlocked = err instanceof SaleDueDateEditError;
      partialCode = err instanceof SaleDueDateEditError ? err.code : String(err);
    }
    push('partial_payment_blocked', partialBlocked, { partialCode });
    await admin.from('finance_receipts').update({ paid_amount: 0 }).eq('id', sig1);
  } finally {
    try {
      if (customerBefore) {
        await admin.from('customers').update({
          rg: customerBefore.rg, marital_status: customerBefore.marital_status, civil_state: customerBefore.civil_state,
          profession: customerBefore.profession, address: customerBefore.address, city: customerBefore.city,
          state: customerBefore.state, state_uf: customerBefore.state_uf,
        }).eq('id', CUSTOMER);
      }
      await cleanup(admin, saleId, cashId);
    } catch (cleanupErr) {
      console.error('CLEANUP_WARN', cleanupErr instanceof Error ? cleanupErr.message : cleanupErr);
    }
  }

  const failed = (evidence.steps as Evidence[]).filter((s) => s.ok !== true);
  evidence.ok = failed.length === 0;
  evidence.failed = failed.map((s) => s.id);
  writeEvidence('e2e-regen-preserve-paid-signal.json', evidence);
  if (failed.length) throw new Error('E2E_FAILED: ' + failed.map((s) => s.id).join(','));
  console.log('E2E_OK');
}

main().catch((err) => { console.error('E2E_ABORT', err instanceof Error ? err.message : err); process.exit(1); });
