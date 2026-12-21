/**
 * Testes unitários / estáticos — Termo Aditivo de Alteração de Vencimentos (V1).
 * Não acessa Production/Develop. Não usa credenciais.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  assessDueDateAmendmentEligibility,
  buildDueDateAmendmentPlan,
  receiptHasPayment,
  validateAmendmentReason,
  validateNewFirstDueDate,
  type AmendmentEligibilityInput,
  type AmendmentReceiptRow,
} from '../lib/saleDueDateAmendment/plan';
import { buildDueDateAmendmentHtml } from '../lib/saleDueDateAmendment/template';
import {
  DUE_DATE_AMENDMENT_MESSAGES,
  isDueDateAmendmentCancellable,
  isDueDateAmendmentFeatureEnabled,
  isDueDateAmendmentInFlight,
} from '../lib/saleDueDateAmendment/types';
import {
  canceledOriginalContractBlocksSignature,
  excludeTerminationSignatures,
  isAncillarySaleSignature,
  isDueDateAmendmentSaleSignature,
  isTerminationSaleSignature,
  pickLatestNonTerminationSignature,
} from '../lib/saleContractSignatureDocumentType';
import {
  DUE_DATE_EDIT_BALLOON_BLOCKED_MESSAGE,
  DUE_DATE_EDIT_IRREGULAR_BLOCKED_MESSAGE,
  lotScheduleShiftBlockReason,
} from '../lib/saleDueDateEdit';
import { addMonthsKeepingEndOfMonth } from '../lib/recantoBrokerageInstallments';
import { hashTerminationDocumentHtml } from '../lib/termination-documents/hash';

function pass(name: string) {
  console.log(`PASS ${name}`);
}

const root = process.cwd();
const read = (rel: string) => fs.readFileSync(path.join(root, rel), 'utf8');

const COMPANY = '11111111-1111-4111-8111-111111111111';
const OTHER_COMPANY = '22222222-2222-4222-8222-222222222222';
const SALE = '33333333-3333-4333-8333-333333333333';

function lotRows(count: number, first: string, amount = 1000, extra: Partial<AmendmentReceiptRow> = {}): AmendmentReceiptRow[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `lot-${i + 1}`,
    installment_number: i + 1,
    amount,
    due_date: addMonthsKeepingEndOfMonth(first, i),
    status: 'pendente',
    schedule_group: 'LOT',
    ...extra,
  }));
}

/** Caso de referência sintético (Remir, QD 02 LT 09): entrada paga + 75 × R$ 1.000 no dia 10. */
function remirLike(overrides: Partial<AmendmentEligibilityInput> = {}): AmendmentEligibilityInput {
  return {
    sale: {
      id: SALE,
      company_id: COMPANY,
      status: 'ativo',
      total_value: 77500,
      use_balloon_installments: false,
      installment_correction_type: 'FIXED',
    },
    companyId: COMPANY,
    contract: { id: 'contract-1', number: '000000160/2026', signed: true, current: true, cancelled: false },
    receipts: [
      {
        id: 'entry',
        installment_number: 0,
        amount: 2500,
        due_date: '2026-12-01',
        status: 'pago',
        paid_at: '2026-12-18T10:00:00Z',
        paid_amount: 2500,
        schedule_group: 'SIGNAL',
      },
      ...lotRows(75, '2026-12-10'),
    ],
    balloonCount: 0,
    chargeBlockReason: null,
    inFlight: false,
    signers: [
      { role: 'BUYER', name: 'Comprador Sintético', document: '12345678909' },
      { role: 'VENDOR', name: 'Vendedor Sintético', document: '98765432100' },
    ],
    ...overrides,
  };
}

function expectBlock(input: AmendmentEligibilityInput, code: keyof typeof DUE_DATE_AMENDMENT_MESSAGES) {
  const r = assessDueDateAmendmentEligibility(input);
  assert.equal(r.ok, false, `esperado bloqueio ${code}`);
  if (!r.ok) {
    assert.equal(r.code, code);
    assert.equal(r.message, DUE_DATE_AMENDMENT_MESSAGES[code]);
    assert.ok(r.message.length > 20, 'mensagem clara');
  }
}

// 1) Caso de referência — elegível, plano 10/01/2027 → 10/03/2033, entrada paga preservada
{
  const r = assessDueDateAmendmentEligibility(remirLike());
  assert.equal(r.ok, true);
  if (!r.ok) throw new Error('unreachable');
  assert.equal(r.lot.length, 75);
  assert.equal(r.oldFirstDueDate, '2026-12-10');
  assert.equal(r.oldLastDueDate, '2033-02-10');
  assert.equal(r.installmentAmount, 1000);
  assert.equal(r.residualLastAmount, null);
  assert.equal(r.preserved.length, 1);
  assert.equal(r.preserved[0].kind, 'ENTRY');
  assert.equal(r.preserved[0].paid, true);

  const plan = buildDueDateAmendmentPlan({
    eligibility: r,
    sale: remirLike().sale,
    companyId: COMPANY,
    contract: { id: 'contract-1', number: '000000160/2026' },
    newFirstDueDate: '2027-01-10',
    signers: remirLike().signers,
  });
  assert.equal(plan.newFirstDueDate, '2027-01-10');
  assert.equal(plan.newLastDueDate, '2033-03-10');
  assert.equal(plan.installmentsCount, 75);
  assert.equal(plan.updates[0].old_due_date, '2026-12-10');
  assert.equal(plan.updates[0].new_due_date, '2027-01-10');
  assert.equal(plan.updates[74].new_due_date, '2033-03-10');
  assert.ok(plan.updates.every((u) => u.amount === 1000), 'valores preservados');
  assert.equal(plan.totals.saleValue, 77500);
  assert.equal(plan.totals.entryAmount, 2500);
  assert.equal(plan.totals.entryPaid, true);
  assert.equal(plan.totals.balanceDue, 75000);
  assert.ok(!plan.updates.some((u) => u.id === 'entry'), 'entrada nunca entra nas atualizações');
  pass('referência Remir-like: 75 × R$ 1.000, 10/01/2027 → 10/03/2033, entrada paga preservada');
}

// 2) Entrada pendente também é preservada sem alteração
{
  const input = remirLike();
  input.receipts[0] = { ...input.receipts[0], status: 'pendente', paid_at: null, paid_amount: 0 };
  const r = assessDueDateAmendmentEligibility(input);
  assert.equal(r.ok, true);
  if (r.ok) assert.equal(r.preserved[0].paid, false);
  pass('entrada pendente preservada');
}

// 3) Sinal separado (SIGNAL n≥1) preservado
{
  const input = remirLike();
  input.receipts.splice(0, 1, {
    id: 'sig-1', installment_number: 1, amount: 1250, due_date: '2026-11-05', status: 'pago', schedule_group: 'SIGNAL',
  }, {
    id: 'sig-2', installment_number: 2, amount: 1250, due_date: '2026-12-05', status: 'pendente', schedule_group: 'SIGNAL',
  });
  const r = assessDueDateAmendmentEligibility(input);
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.equal(r.preserved.length, 2);
    assert.ok(r.preserved.every((p) => p.kind === 'SIGNAL'));
  }
  pass('sinal separado preservado');
}

// 4) Última parcela residual permitida
{
  const input = remirLike();
  const last = input.receipts[input.receipts.length - 1];
  input.receipts[input.receipts.length - 1] = { ...last, amount: 437.5 };
  const r = assessDueDateAmendmentEligibility(input);
  assert.equal(r.ok, true);
  if (r.ok) assert.equal(r.residualLastAmount, 437.5);
  pass('última residual permitida');
}

// 5) Bloqueios com mensagem clara
{
  expectBlock(remirLike({ balloonCount: 2 }), 'balloon');
  expectBlock(remirLike({ sale: { ...remirLike().sale, use_balloon_installments: true } }), 'balloon');
  expectBlock(remirLike({ sale: { ...remirLike().sale, installment_correction_type: 'IPCA' } }), 'indexed');
  expectBlock(remirLike({ sale: { ...remirLike().sale, installment_correction_type: 'IGPM' } }), 'indexed');
  expectBlock(remirLike({ chargeBlockReason: 'Existem cobranças Asaas vinculadas a esta venda.' }), 'charges');
  expectBlock(remirLike({ inFlight: true }), 'in_flight');
  expectBlock(remirLike({ sale: { ...remirLike().sale, status: 'cancelado' } }), 'sale_closed');
  expectBlock(remirLike({ sale: { ...remirLike().sale, status: 'distratado' } }), 'sale_closed');
  expectBlock(remirLike({ contract: null }), 'contract_missing');
  expectBlock(remirLike({ contract: { id: 'c', number: 'n', signed: false, current: true, cancelled: false } }), 'contract_not_signed');
  expectBlock(remirLike({ contract: { id: 'c', number: 'n', signed: true, current: false, cancelled: false } }), 'contract_changed');
  expectBlock(remirLike({ contract: { id: 'c', number: 'n', signed: true, current: true, cancelled: true } }), 'contract_changed');
  expectBlock(remirLike({ signers: [] }), 'signers_incomplete');
  expectBlock(remirLike({ signers: [{ role: 'BUYER', name: 'X', document: '123' }] }), 'signers_incomplete');
  pass('bloqueios: balão, índice, cobranças, aditivo em tramitação, venda encerrada, contrato, signatários');
}

// 6) Parcela do lote paga ou parcialmente paga bloqueia
{
  const paid = remirLike();
  paid.receipts[1] = { ...paid.receipts[1], status: 'pago' };
  expectBlock(paid, 'paid_installments');
  const partial = remirLike();
  partial.receipts[5] = { ...partial.receipts[5], paid_amount: 100 };
  expectBlock(partial, 'paid_installments');
  const partialStatus = remirLike();
  partialStatus.receipts[5] = { ...partialStatus.receipts[5], status: 'parcial' };
  expectBlock(partialStatus, 'paid_installments');
  assert.equal(receiptHasPayment({ id: 'x', paid_at: '2026-01-01' }), true);
  pass('parcela do lote paga/parcial bloqueia');
}

// 7) Cronograma irregular bloqueia (dia diferente, intervalo pulado)
{
  const day = remirLike();
  day.receipts[10] = { ...day.receipts[10], due_date: '2027-10-15' };
  expectBlock(day, 'irregular_schedule');
  const gap = remirLike({ receipts: lotRows(3, '2027-01-10').map((r, i) => (i === 2 ? { ...r, due_date: '2027-04-10' } : r)) });
  expectBlock(gap, 'irregular_schedule');
  pass('cronograma irregular bloqueia');
}

// 8) Valores não fixos bloqueiam (no meio do cronograma)
{
  const input = remirLike();
  input.receipts[20] = { ...input.receipts[20], amount: 999 };
  expectBlock(input, 'irregular_amounts');
  pass('valores não fixos bloqueiam');
}

// 9) Casos inconclusivos
{
  const seq = remirLike();
  seq.receipts.splice(10, 1);
  expectBlock(seq, 'inconclusive');
  const noDate = remirLike();
  noDate.receipts[3] = { ...noDate.receipts[3], due_date: null };
  expectBlock(noDate, 'inconclusive');
  const badAmount = remirLike();
  badAmount.receipts[3] = { ...badAmount.receipts[3], amount: 'abc' };
  expectBlock(badAmount, 'inconclusive');
  expectBlock(remirLike({ companyId: OTHER_COMPANY }), 'inconclusive');
  expectBlock(remirLike({ receipts: [remirLike().receipts[0]] }), 'no_installments');
  pass('inconclusivos: sequência, data, valor, empresa diferente; sem parcelas');
}

// 10) Parcelas canceladas ignoradas
{
  const input = remirLike();
  input.receipts.push({ id: 'old', installment_number: 99, amount: 5, due_date: '2020-01-01', status: 'cancelado', schedule_group: 'LOT' });
  assert.equal(assessDueDateAmendmentEligibility(input).ok, true);
  pass('parcelas canceladas ignoradas');
}

// 11) Nova data: inválida, igual, passado, longe demais, fim de mês
{
  const base = { oldFirstDueDate: '2026-12-10', today: '2026-12-21' };
  assert.equal(validateNewFirstDueDate({ ...base, newFirstDueDate: '2027-02-30' })?.code, 'invalid_date');
  assert.equal(validateNewFirstDueDate({ ...base, newFirstDueDate: '2026-12-10' })?.code, 'same_date');
  assert.equal(validateNewFirstDueDate({ ...base, newFirstDueDate: '2026-12-20' })?.code, 'past_date');
  assert.equal(validateNewFirstDueDate({ ...base, newFirstDueDate: '2029-01-10' })?.code, 'too_far');
  assert.equal(validateNewFirstDueDate({ ...base, newFirstDueDate: '2027-01-10' }), null);

  const r = assessDueDateAmendmentEligibility(remirLike({ receipts: lotRows(3, '2027-01-10') }));
  if (!r.ok) throw new Error('esperado elegível');
  const plan = buildDueDateAmendmentPlan({
    eligibility: r, sale: remirLike().sale, companyId: COMPANY,
    contract: { id: 'c', number: 'n' }, newFirstDueDate: '2027-01-31', signers: remirLike().signers,
  });
  assert.deepEqual(plan.updates.map((u) => u.new_due_date), ['2027-01-31', '2027-02-28', '2027-03-31']);
  pass('validação da nova data e fim de mês');
}

// 12) Justificativa obrigatória
{
  assert.equal(validateAmendmentReason('curta')?.code, 'reason_required');
  assert.equal(validateAmendmentReason('x'.repeat(2001))?.code, 'reason_required');
  assert.equal(validateAmendmentReason('Pedido do comprador por mudança de data de salário.'), null);
  pass('justificativa obrigatória (10–2000)');
}

// 13) Documento: identidade, referência, cronogramas, ratificação, escape
{
  const r = assessDueDateAmendmentEligibility(remirLike());
  if (!r.ok) throw new Error('esperado elegível');
  const plan = buildDueDateAmendmentPlan({
    eligibility: r, sale: remirLike().sale, companyId: COMPANY,
    contract: { id: 'contract-1', number: '000000160/2026' }, newFirstDueDate: '2027-01-10', signers: remirLike().signers,
  });
  const html = buildDueDateAmendmentHtml({
    documentNumber: 'AV-000000001/2026',
    issuedAt: '2026-12-21',
    contractNumber: '000000160/2026',
    contractSignedAt: '2026-11-20T12:00:00Z',
    company: {
      name: 'Empresa Sintética', razaoSocial: 'Empresa Sintética Ltda', cnpj: '12345678000195',
      address: 'Rua A, 1', city: 'Cidade', state: 'GO', email: 'a@b.c', phone: '62999999999', logoDataUrl: null,
    },
    projectName: 'Chácaras Dois Irmãos',
    quadra: '02',
    lote: '09',
    parties: [
      { role: 'BUYER', roleLabel: 'Comprador', name: 'Comprador Sintético', document: '12345678909' },
      { role: 'VENDOR', roleLabel: 'Vendedor', name: 'Vendedor Sintético', document: '98765432100' },
    ],
    reason: 'Pedido do comprador <script>alert(1)</script>',
    plan,
  });
  for (const needle of [
    'Termo Aditivo de Alteração de Vencimentos',
    'AV-000000001/2026',
    '000000160/2026',
    'Chácaras Dois Irmãos',
    'Empresa Sintética Ltda',
    'Comprador Sintético',
    'Vendedor Sintético',
    '10/12/2026',
    '10/01/2027',
    '10/03/2033',
    'inalterad',
  ]) {
    assert.ok(html.includes(needle), `documento contém ${needle}`);
  }
  assert.ok(!html.includes('<script>alert(1)</script>'), 'justificativa escapada');
  assert.ok(html.includes('&lt;script&gt;'), 'justificativa escapada (entidades)');
  assert.equal(hashTerminationDocumentHtml(html), hashTerminationDocumentHtml(html), 'hash determinístico');
  pass('documento: identidade, contrato, lote, cronogramas, ratificação, escape');
}

// 14) Discriminadores: aditivo nunca representa o contrato de venda
{
  const rows = [
    { id: 'a', signed_document_type: 'ADITIVO_VENCIMENTOS' },
    { id: 't', signed_document_type: 'TERMO' },
    { id: 'c', signed_document_type: 'CONTRATO_VENDA' },
  ];
  assert.equal(isDueDateAmendmentSaleSignature(rows[0]), true);
  assert.equal(isTerminationSaleSignature(rows[0]), false);
  assert.equal(isAncillarySaleSignature(rows[0]), true);
  assert.deepEqual(excludeTerminationSignatures(rows).map((r) => r.id), ['c']);
  assert.equal(pickLatestNonTerminationSignature(rows)?.id, 'c');
  assert.equal(
    canceledOriginalContractBlocksSignature({ signedDocumentType: 'ADITIVO_VENCIMENTOS', contractStatus: 'cancelado' }),
    true,
    'contrato original cancelado bloqueia o aditivo',
  );
  pass('discriminadores: aditivo excluído do processo do contrato');
}

// 15) Estados
{
  for (const s of ['DRAFT', 'GENERATED', 'AWAITING_SIGNATURE', 'SIGNED_PENDING_APPLY', 'APPLY_BLOCKED']) {
    assert.equal(isDueDateAmendmentInFlight(s as never), true, s);
  }
  for (const s of ['APPLIED', 'CANCELLED', 'EXPIRED']) {
    assert.equal(isDueDateAmendmentInFlight(s as never), false, s);
  }
  assert.equal(isDueDateAmendmentCancellable('SIGNED_PENDING_APPLY' as never), false, 'assinado não cancela');
  assert.equal(isDueDateAmendmentCancellable('APPLY_BLOCKED' as never), false, 'assinado não cancela');
  assert.equal(isDueDateAmendmentCancellable('APPLIED' as never), false);
  assert.equal(isDueDateAmendmentCancellable('AWAITING_SIGNATURE' as never), true);
  pass('estados: em tramitação e cancelamento seguro');
}

// 16) Feature flag desligada por padrão
{
  assert.equal(isDueDateAmendmentFeatureEnabled({}), false);
  assert.equal(isDueDateAmendmentFeatureEnabled({ SALE_DUE_DATE_AMENDMENT_ENABLED: 'false' }), false);
  assert.equal(isDueDateAmendmentFeatureEnabled({ SALE_DUE_DATE_AMENDMENT_ENABLED: 'true' }), true);
  pass('feature flag desligada por padrão');
}

// 17) Edição publicada: balão e cronograma irregular bloqueiam o deslocamento do lote
{
  const regular = lotRows(4, '2027-01-10').map((r) => ({ ...r, schedule_group: null }));
  assert.equal(lotScheduleShiftBlockReason({ receipts: regular, separate: false, useBalloonInstallments: false, balloonCount: 0 }), null);
  assert.equal(
    lotScheduleShiftBlockReason({ receipts: regular, separate: false, useBalloonInstallments: false, balloonCount: 1 }),
    DUE_DATE_EDIT_BALLOON_BLOCKED_MESSAGE,
  );
  const irregular = regular.map((r, i) => (i === 2 ? { ...r, due_date: '2027-03-15' } : r));
  assert.equal(
    lotScheduleShiftBlockReason({ receipts: irregular, separate: false, useBalloonInstallments: false, balloonCount: 0 }),
    DUE_DATE_EDIT_IRREGULAR_BLOCKED_MESSAGE,
  );
  const withSignal = [
    { id: 's', installment_number: 1, amount: 100, due_date: '2026-11-03', status: 'pago', schedule_group: 'SIGNAL' },
    ...lotRows(4, '2027-01-10'),
  ];
  assert.equal(lotScheduleShiftBlockReason({ receipts: withSignal, separate: true, useBalloonInstallments: false, balloonCount: 0 }), null);
  pass('edição publicada: balão/irregular bloqueados, regular segue');
}

// 18) Estático: migration, emissão, rotas, travas
{
  const sql = read('supabase/migrations/20261221120000_sale_due_date_amendments.sql');
  assert.ok(/RAISE EXCEPTION[^;]*exclu/i.test(sql) || /TG_OP = 'DELETE'/.test(sql), 'DELETE bloqueado no aditivo');
  assert.ok(sql.includes("GRANT EXECUTE ON FUNCTION public.apply_sale_due_date_amendment"), 'apply só service_role');
  assert.ok(!/GRANT[^;]*TO anon/i.test(sql), 'nada concedido a anon');
  const authGrants = sql.match(/GRANT[^;]*TO authenticated/gi) || [];
  assert.deepEqual(authGrants, ['GRANT SELECT ON TABLE public.sale_due_date_amendments TO authenticated'], 'authenticated só lê');
  assert.ok(/ENABLE ROW LEVEL SECURITY/i.test(sql) && sql.includes('current_tenant_id()'), 'RLS por empresa');
  assert.ok(sql.includes('acquire_sale_bank_finance_lock'), 'usa o mesmo lock da emissão');
  const guardList = sql.slice(sql.indexOf('FOREACH v_table IN ARRAY ARRAY['), sql.indexOf('] LOOP'));
  for (const t of ['bank_charges', 'company_asaas_charges', 'c6_bolepix_official']) {
    assert.ok(!guardList.includes(`'${t}'`), `persistência pós-emissão (${t}) fora do gatilho`);
  }
  for (const t of ['sale_charge_emission_reservations', 'c6_bolepix_reservations', 'company_asaas_charge_attempts']) {
    assert.ok(guardList.includes(`'${t}'`), `reserva pré-emissão (${t}) protegida`);
  }
  assert.ok(!/UPDATE public\.contracts/i.test(sql), 'migration não altera contratos');
  const guardFn = sql.slice(
    sql.indexOf('FUNCTION public.guard_charge_emission_during_due_date_amendment()'),
    sql.indexOf('REVOKE ALL ON FUNCTION public.guard_charge_emission_during_due_date_amendment()'),
  );
  assert.ok(
    guardFn.indexOf('acquire_sale_bank_finance_lock(v_sale)') > 0
      && guardFn.indexOf('acquire_sale_bank_finance_lock(v_sale)') < guardFn.indexOf('sale_due_date_amendment_block_reason(v_sale)'),
    'gatilho de emissão trava a venda antes de ler o aditivo (C6 reserva sem lock prévio)',
  );

  const reservation = read('lib/saleChargeEmissionReservation.ts');
  assert.ok(reservation.includes('dueDateAmendmentChargeBlockReason'), 'pré-checagem Asaas/Inter');
  assert.ok(reservation.includes('DUE_DATE_AMENDMENT_PENDING'), 'erro do gatilho mapeado');
  const c6 = read('lib/banking/c6/c6InstallmentCharge.ts');
  assert.ok(c6.indexOf('dueDateAmendmentChargeBlockReason') < c6.indexOf("rpc('reserve_c6_bolepix'"), 'pré-checagem C6 antes da reserva');

  const service = read('lib/saleContractSignatureService.ts');
  const mirror = service.slice(service.indexOf('mirrorSignatureToContract'));
  assert.ok(mirror.includes('isDueDateAmendmentSaleSignature'), 'aditivo não espelha no contrato');

  const route = read('app/api/sales/[saleId]/due-date-amendment/route.ts');
  assert.ok(route.includes('{ write: true }'), 'POST exige administrador');
  assert.ok(route.includes('isDueDateAmendmentFeatureEnabled'), 'criação respeita a flag');
  const auth = read('lib/saleDueDateAmendment/apiAuth.ts');
  assert.ok(auth.includes('assertSaleDocumentSaleAccess'), 'isolamento por empresa');
  assert.ok(auth.includes('isPartnerPanelAdmin'), 'escrita só administrador');
  const gate = read('lib/saleDueDateAmendment/signatureGate.ts');
  assert.ok(gate.includes("this.name = DUE_DATE_AMENDMENT_SIGN_BLOCKED_ERROR"), 'recusa do aditivo com classe própria');
  assert.ok(gate.includes("DUE_DATE_AMENDMENT_SIGN_BLOCKED_ERROR = 'DueDateAmendmentSignatureBlockedError'"));
  const vendorAuth = read('lib/saleContractVendorSignAuth.ts');
  assert.ok(
    vendorAuth.includes("err.name === 'DueDateAmendmentSignatureBlockedError'") &&
      vendorAuth.includes("amendmentBlocked ? 'precondition' : 'persistence_failed'"),
    'recusa do aditivo vira precondition (400); demais falhas seguem persistence_failed',
  );
  pass('estático: migration, gatilho pré-emissão, pré-checagens, espelho, rotas');
}

// 19) Arquivos protegidos do Mundo Novo intocados pelo aditivo
{
  for (const rel of ['lib/saleDueDateAmendment/service.ts', 'lib/saleDueDateAmendment/plan.ts', 'lib/saleDueDateAmendment/template.ts']) {
    const src = read(rel);
    assert.ok(!src.includes('resolveMundoNovoPromitenteVendors'), `${rel} não usa resolução Mundo Novo`);
    assert.ok(!src.includes('seller_parties_json'), `${rel} não toca seller_parties_json`);
  }
  pass('Mundo Novo: módulo do aditivo não usa a resolução protegida');
}

console.log('\nOK — aditivo de vencimentos: todos os testes passaram.');
