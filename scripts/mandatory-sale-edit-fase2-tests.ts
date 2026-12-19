/**
 * Fase 2 — edição de venda: titularidade x correção de CPF, vencimentos efetivos de venda antiga,
 * edição no lugar preservando pagas e boletos, elegibilidade de parcelas antigas identificadas.
 * Sem banco e sem rede.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  classifySaleCadastralEdit,
  customerChangeLooksLikeTitleTransfer,
  SALE_CADASTRAL_EDIT_TITLE_TRANSFER_MESSAGE,
} from '../lib/saleCadastralEdit';
import { withEffectiveSaleDueDates } from '../lib/saleDueDateEdit';
import {
  IN_PLACE_PROTECTED_RECEIPT_MESSAGE,
  planInPlaceScheduleEdit,
  SIGNAL_REVERSAL_REQUIRED_MESSAGE,
  type FinanceReceiptPayload,
  type FinanceReceiptRow,
} from '../lib/saleEditFinanceRecalc';
import {
  assertSeparateScheduleReleaseSupported,
  groupedScheduleFollowsLegacyRules,
  SEPARATE_SIGNAL_RELEASE_BLOCKED_MESSAGE,
} from '../lib/finance/recantoReceiptSchedule';
import { asaasSeparateScheduleChargeAllowed } from '../lib/finance/asaasSeparateScheduleCharge';

const root = path.resolve(__dirname, '..');

function schedule(group: (n: number) => string | null): FinanceReceiptRow[] {
  const rows: FinanceReceiptRow[] = [
    { id: 'r0', installment_number: 0, amount: 2500, due_date: '2026-12-01', status: 'pago', paid_at: '2026-12-01', schedule_group: group(0) } as FinanceReceiptRow,
  ];
  for (let n = 1; n <= 75; n += 1) {
    const month = (11 + n - 1) % 12 + 1;
    const year = 2026 + Math.floor((11 + n - 1) / 12);
    rows.push({ id: `r${n}`, installment_number: n, amount: 1000, due_date: `${year}-${String(month).padStart(2, '0')}-10`, status: 'pendente', schedule_group: group(n) } as FinanceReceiptRow);
  }
  return rows;
}

function payloads(count: number, entry = 2500): FinanceReceiptPayload[] {
  const out: FinanceReceiptPayload[] = [{ installment_number: 0, amount: entry, due_date: '2026-12-01' } as FinanceReceiptPayload];
  const each = Math.round((75000 / count) * 100) / 100;
  for (let n = 1; n <= count; n += 1) {
    const amount = n === count ? Math.round((75000 - each * (count - 1)) * 100) / 100 : each;
    const month = (11 + n - 1) % 12 + 1;
    const year = 2026 + Math.floor((11 + n - 1) / 12);
    out.push({ installment_number: n, amount, due_date: `${year}-${String(month).padStart(2, '0')}-10` } as FinanceReceiptPayload);
  }
  return out;
}

function testTitleTransferVersusCpfCorrection() {
  const before = { name: 'MARIA APARECIDA DOS SANTOS', cpf_cnpj: '111.444.777-35' };
  assert.equal(customerChangeLooksLikeTitleTransfer(before, { name: 'MARIA APARECIDA DOS SANTOS', cpf_cnpj: '529.982.247-25' }), false);
  assert.equal(customerChangeLooksLikeTitleTransfer(before, { name: 'MARIA APARECIDA SANTOS SILVA', cpf_cnpj: '529.982.247-25' }), false);
  assert.equal(customerChangeLooksLikeTitleTransfer(before, { name: 'JOSE CARLOS PEREIRA', cpf_cnpj: '529.982.247-25' }), true);
  assert.equal(customerChangeLooksLikeTitleTransfer(before, { name: 'JOSE CARLOS PEREIRA', cpf_cnpj: '111.444.777-35' }), false);
  const classified = classifySaleCadastralEdit({
    saleBefore: {},
    customerBefore: before,
    form: { name: 'JOSE CARLOS PEREIRA', cpf_cnpj: '529.982.247-25' },
  });
  assert.equal(classified.intent, 'title_transfer');
  assert.equal(classified.reason, SALE_CADASTRAL_EDIT_TITLE_TRANSFER_MESSAGE);
  console.log('OK testTitleTransferVersusCpfCorrection');
}

function testEffectiveDueDatesForOldSales() {
  const rows = schedule(() => null);
  const sale = withEffectiveSaleDueDates({ id: 's', first_installment_due_date: null, down_payment_due_date: '' }, rows);
  assert.equal(sale.first_installment_due_date, '2026-12-10');
  assert.equal(sale.down_payment_due_date, '2026-12-01');
  const kept = withEffectiveSaleDueDates({ id: 's', first_installment_due_date: '2027-01-10' }, rows);
  assert.equal(kept.first_installment_due_date, '2027-01-10');
  const separate = { id: 's', signal_schedule_mode: 'SEPARATE', first_installment_due_date: null };
  assert.equal(withEffectiveSaleDueDates(separate, rows), separate);
  console.log('OK testEffectiveDueDatesForOldSales');
}

function testInPlaceEditPreservesPaidEntryAndIds() {
  for (const group of [() => null, (n: number) => (n === 0 ? 'SIGNAL' : 'LOT')]) {
    const rows = schedule(group);
    const plan = planInPlaceScheduleEdit({ receipts: rows, protectedIds: new Set(), payloads: payloads(70) });
    assert.equal(plan.blocked, null);
    assert.equal(plan.updates.length, 70);
    assert.ok(plan.updates.every((u) => u.id !== 'r0'));
    assert.deepEqual(plan.deleteIds, ['r71', 'r72', 'r73', 'r74', 'r75']);
    assert.equal(plan.inserts.length, 0);
    const grow = planInPlaceScheduleEdit({ receipts: rows, protectedIds: new Set(), payloads: payloads(80) });
    assert.equal(grow.inserts.length, 5);
    assert.ok(grow.inserts.every((row) => row.status === 'pendente'));
    assert.equal(grow.inserts[0]!.schedule_group, group(1) ? 'LOT' : undefined);
    const same = planInPlaceScheduleEdit({ receipts: rows, protectedIds: new Set(), payloads: payloads(75) });
    assert.deepEqual([same.updates.length, same.deleteIds.length, same.inserts.length], [0, 0, 0]);
  }
  console.log('OK testInPlaceEditPreservesPaidEntryAndIds');
}

function testInPlaceEditRefusals() {
  const rows = schedule(() => null);
  assert.equal(planInPlaceScheduleEdit({ receipts: rows, protectedIds: new Set(), payloads: payloads(75, 3000) }).blocked, SIGNAL_REVERSAL_REQUIRED_MESSAGE);
  const charged = new Set(['r75']);
  assert.equal(planInPlaceScheduleEdit({ receipts: rows, protectedIds: charged, payloads: payloads(70) }).blocked, IN_PLACE_PROTECTED_RECEIPT_MESSAGE);
  const shiftOnlyFirst = payloads(75).map((p) => (p.installment_number === 1 ? { ...p, due_date: '2027-01-10' } : p));
  assert.equal(planInPlaceScheduleEdit({ receipts: rows, protectedIds: new Set(['r40']), payloads: shiftOnlyFirst }).blocked, null);
  assert.equal(planInPlaceScheduleEdit({ receipts: rows, protectedIds: new Set(['r1']), payloads: shiftOnlyFirst }).blocked, IN_PLACE_PROTECTED_RECEIPT_MESSAGE);
  const duplicated = [...rows, { ...rows[1]!, id: 'dup1', schedule_group: 'SIGNAL' } as FinanceReceiptRow];
  assert.ok(planInPlaceScheduleEdit({ receipts: duplicated, protectedIds: new Set(), payloads: payloads(75) }).blocked);
  console.log('OK testInPlaceEditRefusals');
}

function testLegacyCompatibleEligibilityAndRelease() {
  const identified = schedule((n) => (n === 0 ? 'SIGNAL' : 'LOT'));
  assert.equal(groupedScheduleFollowsLegacyRules({ saleScheduleMode: null, receipts: identified }), true);
  assert.equal(groupedScheduleFollowsLegacyRules({ saleScheduleMode: 'SEPARATE', receipts: identified }), false);
  assert.doesNotThrow(() => assertSeparateScheduleReleaseSupported(identified, null));

  const recanto = [
    { id: 's1', installment_number: 1, schedule_group: 'SIGNAL', status: 'pendente' },
    { id: 's2', installment_number: 2, schedule_group: 'SIGNAL', status: 'pendente' },
    { id: 'l1', installment_number: 1, schedule_group: 'LOT', status: 'pendente' },
  ];
  assert.equal(groupedScheduleFollowsLegacyRules({ saleScheduleMode: null, receipts: recanto }), false);
  assert.throws(() => assertSeparateScheduleReleaseSupported(recanto, null), new RegExp(SEPARATE_SIGNAL_RELEASE_BLOCKED_MESSAGE.slice(0, 30)));
  assert.throws(() => assertSeparateScheduleReleaseSupported(identified, 'SEPARATE'));
  const cancelledCollision = [...recanto.slice(0, 2), { ...recanto[2]!, status: 'cancelado' }];
  assert.equal(groupedScheduleFollowsLegacyRules({ saleScheduleMode: null, receipts: cancelledCollision }), true);
  assert.equal(groupedScheduleFollowsLegacyRules({ saleScheduleMode: null, receipts: schedule(() => null) }), true);

  const charge = { scheduleGroup: 'LOT', companyId: 'empresa-sem-sinal-separado', projectId: 'projeto', env: {} as never };
  assert.equal(asaasSeparateScheduleChargeAllowed({ ...charge, legacyGroupedSchedule: true }), true);
  assert.equal(asaasSeparateScheduleChargeAllowed({ ...charge, legacyGroupedSchedule: false }), false);
  console.log('OK testLegacyCompatibleEligibilityAndRelease');
}

function testSourceWiring() {
  const read = (file: string) => fs.readFileSync(path.join(root, file), 'utf8');
  const saleEdit = read('lib/saleEdit.ts');
  assert.match(saleEdit, /planInPlaceScheduleEdit\(/);
  assert.match(saleEdit, /SALE_EDIT_SIGNED_FINANCE_LOCKED_MESSAGE/);
  assert.ok(saleEdit.indexOf('await persistCustomerPatch()') > saleEdit.indexOf('planInPlaceScheduleEdit('), 'cliente gravado depois do plano financeiro');
  assert.match(read('lib/finance/releaseLotService.ts'), /loadSaleSignalScheduleMode/);
  assert.match(read('lib/finance/asaasCompanyChargeService.ts'), /saleGroupedScheduleFollowsLegacyRules/);
  assert.match(read('lib/banking/inter/interSaleChargeService.ts'), /groupedScheduleFollowsLegacyRules/);
  assert.match(read('components/map/GISMap.tsx'), /DUE_DATE_EDIT_WITH_CADASTRAL_MESSAGE/);
  const proposal = read('supabase/proposals/20261219200000_fase2_sale_edit_rpc_guards.sql');
  assert.match(proposal, /'signed_amounts'/);
  assert.match(proposal, /REVOKE ALL ON FUNCTION public\.apply_sale_due_date_edit/);
  for (const locked of ['lib/mundoNovoContractSellers.ts', 'lib/project-form.ts']) {
    assert.ok(!saleEdit.includes(locked));
  }
  console.log('OK testSourceWiring');
}

testTitleTransferVersusCpfCorrection();
testEffectiveDueDatesForOldSales();
testInPlaceEditPreservesPaidEntryAndIds();
testInPlaceEditRefusals();
testLegacyCompatibleEligibilityAndRelease();
testSourceWiring();
console.log('ALL mandatory-sale-edit-fase2-tests PASSED');
