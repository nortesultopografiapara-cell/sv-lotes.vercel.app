/**
 * Testes unitários / estáticos — edição elegível somente de vencimentos (B1/B2).
 * Não acessa Production/Develop. Não usa credenciais.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  assessDueDateContractProtection,
  assessDueDateEditEligibility,
  classifyDueDateOnlyEdit,
  DUE_DATE_EDIT_PARTIALLY_SIGNED_MESSAGE,
  DUE_DATE_EDIT_SIGNATURE_IN_PROGRESS_MESSAGE,
  DUE_DATE_EDIT_CHARGES_BLOCKED_MESSAGE,
  DUE_DATE_EDIT_CROSS_SCHEDULE_CONFIRM_MESSAGE,
  DUE_DATE_EDIT_INCONCLUSIVE_BLOCKED_MESSAGE,
  DUE_DATE_EDIT_NOT_DUE_ONLY_MESSAGE,
  DUE_DATE_EDIT_PAID_BLOCKED_MESSAGE,
  DUE_DATE_EDIT_SIGNED_BLOCKED_MESSAGE,
  DUE_DATE_EDIT_SUCCESS_REGENERATE_PROMPT,
  countBlockingPaidReceipts,
  isCancelledBankChargeStatus,
  isFullyPaidFinanceReceipt,
  isOpenBankChargeStatus,
  planDueDateOnlyUpdates,
  resolvePreservedPaidInitialSignal,
  applyEligibleDueDateEdit,
} from '../lib/saleDueDateEdit';
import { RECANTO_SEPARATE_SIGNAL_PERSIST_WARNING } from '../lib/recantoSeparateSignalForm';
import { addMonthsKeepingEndOfMonth } from '../lib/recantoBrokerageInstallments';
import { contractReplacementBlocked } from '../lib/contractVersionSwap';
import { DUE_DATE_EDIT_USE_API_MESSAGE } from '../lib/saleEdit';

function pass(name: string) {
  console.log(`PASS ${name}`);
}

const root = process.cwd();

// 1) Convencional — só first_installment_due_date
{
  const sale = {
    payment_type: 'Parcelado',
    installments_count: 12,
    total_value: 100000,
    down_payment: 10000,
    down_payment_due_date: '2026-01-31',
    first_installment_due_date: '2026-02-28',
    discount: 0,
  };
  const form = {
    ...sale,
    final_value: 100000,
    first_installment_due_date: '2026-03-31',
  };
  const c = classifyDueDateOnlyEdit({ saleBefore: sale, form });
  assert.equal(c.isDueDateOnly, true);
  assert.equal(c.lotDueChanged, true);
  pass('1 convencional due-only lot');
}

// 2) SEPARATE — só sinal
{
  const sale = {
    signal_schedule_mode: 'SEPARATE',
    payment_type: 'Parcelado',
    installments_count: 10,
    total_value: 73571.49,
    down_payment: 3500,
    signal_contract_value: 3500,
    signal_paid_at_sale: 800,
    signal_installment_count: 3,
    signal_first_due_date: '2026-01-31',
    down_payment_due_date: '2026-01-31',
    first_installment_due_date: '2026-04-30',
    discount: 0,
  };
  const form = {
    ...sale,
    final_value: 73571.49,
    signal_first_due_date: '2026-02-28',
    down_payment_due_date: '2026-02-28',
  };
  const c = classifyDueDateOnlyEdit({ saleBefore: sale, form });
  assert.equal(c.isDueDateOnly, true);
  assert.equal(c.signalDueChanged, true);
  assert.equal(c.lotDueChanged, false);
  pass('2 SEPARATE signal-only');
}

// 3) SEPARATE — só lote
{
  const sale = {
    signal_schedule_mode: 'SEPARATE',
    payment_type: 'Parcelado',
    installments_count: 10,
    total_value: 73571.49,
    down_payment: 3500,
    signal_contract_value: 3500,
    signal_first_due_date: '2026-01-15',
    down_payment_due_date: '2026-01-15',
    first_installment_due_date: '2026-03-31',
    discount: 0,
  };
  const form = {
    ...sale,
    final_value: 73571.49,
    first_installment_due_date: '2026-05-31',
  };
  const c = classifyDueDateOnlyEdit({ saleBefore: sale, form });
  assert.equal(c.isDueDateOnly, true);
  assert.equal(c.lotDueChanged, true);
  assert.equal(c.signalDueChanged, false);
  pass('3 SEPARATE lot-only');
}

// 4) Cross-schedule exige confirm
{
  const sale = {
    signal_schedule_mode: 'SEPARATE',
    payment_type: 'Parcelado',
    installments_count: 10,
    total_value: 73571.49,
    down_payment: 3500,
    signal_contract_value: 3500,
    signal_first_due_date: '2026-01-31',
    down_payment_due_date: '2026-01-31',
    first_installment_due_date: '2026-03-31',
    discount: 0,
  };
  const form = {
    ...sale,
    final_value: 73571.49,
    signal_first_due_date: '2026-02-28',
    down_payment_due_date: '2026-02-28',
    first_installment_due_date: '2026-04-30',
  };
  const c = classifyDueDateOnlyEdit({ saleBefore: sale, form });
  assert.equal(c.bothSchedulesChanged, true);
  const blocked = assessDueDateEditEligibility({
    classification: c,
    confirmCrossSchedule: false,
    openCharges: 0,
    paidReceipts: 0,
    signedContract: false,
  });
  assert.equal(blocked.code, 'cross_confirm');
  pass('4 cross-schedule confirm');
}

// 5) Valor alterado → não due-only
{
  const sale = {
    payment_type: 'Parcelado',
    installments_count: 12,
    total_value: 100000,
    down_payment: 10000,
    first_installment_due_date: '2026-02-28',
  };
  const form = {
    ...sale,
    final_value: 99000,
    first_installment_due_date: '2026-03-31',
  };
  const c = classifyDueDateOnlyEdit({ saleBefore: sale, form });
  assert.equal(c.isDueDateOnly, false);
  assert.equal(c.reason, 'non_due_fields_changed');
  pass('5 money change not due-only');
}

// 6–10) Gates
{
  const baseClass = {
    isDueDateOnly: true,
    signalDueChanged: false,
    lotDueChanged: true,
    entryDueChanged: false,
    bothSchedulesChanged: false,
  };
  assert.equal(
    assessDueDateEditEligibility({
      classification: baseClass,
      openCharges: 1,
      paidReceipts: 0,
      signedContract: false,
    }).code,
    'charges',
  );
  assert.match(DUE_DATE_EDIT_CHARGES_BLOCKED_MESSAGE, /cobranças bancárias/i);
  assert.equal(
    assessDueDateEditEligibility({
      classification: baseClass,
      openCharges: 0,
      paidReceipts: 1,
      signedContract: false,
    }).code,
    'paid',
  );
  assert.match(DUE_DATE_EDIT_PAID_BLOCKED_MESSAGE, /pagamentos/i);
  assert.equal(
    assessDueDateEditEligibility({
      classification: baseClass,
      openCharges: 0,
      paidReceipts: 0,
      signedContract: true,
    }).code,
    'signed',
  );
  assert.match(DUE_DATE_EDIT_SIGNED_BLOCKED_MESSAGE, /assinado/i);
  assert.equal(
    assessDueDateEditEligibility({
      classification: baseClass,
      openCharges: 0,
      paidReceipts: 0,
      signedContract: false,
      inconclusive: true,
    }).code,
    'inconclusive',
  );
  assert.equal(
    assessDueDateEditEligibility({
      classification: { ...baseClass, isDueDateOnly: false },
      openCharges: 0,
      paidReceipts: 0,
      signedContract: false,
    }).code,
    'not_due_only',
  );
  assert.match(DUE_DATE_EDIT_NOT_DUE_ONLY_MESSAGE, /apenas alteração de vencimentos/i);
  pass('6-10 gates charges/paid/signed/inconclusive/not-due-only');
}

// 11) Status cobrança
{
  assert.equal(isOpenBankChargeStatus('PENDING'), true);
  assert.equal(isOpenBankChargeStatus(''), true);
  assert.equal(isCancelledBankChargeStatus('CANCELLED'), true);
  assert.equal(isOpenBankChargeStatus('CANCELLED'), false);
  pass('11 charge status helpers');
}

// 12) Plano SEPARATE preserva UUIDs / valores / independência
{
  const plan = planDueDateOnlyUpdates({
    receipts: [
      {
        id: 'sig-1',
        schedule_group: 'SIGNAL',
        installment_number: 1,
        amount: 900,
        due_date: '2026-01-31',
        status: 'pendente',
      },
      {
        id: 'sig-2',
        schedule_group: 'SIGNAL',
        installment_number: 2,
        amount: 900,
        due_date: '2026-02-28',
        status: 'pendente',
      },
      {
        id: 'lot-1',
        schedule_group: 'LOT',
        installment_number: 1,
        amount: 5000,
        due_date: '2026-04-30',
        status: 'pendente',
      },
      {
        id: 'lot-residual',
        schedule_group: 'LOT',
        installment_number: 120,
        amount: 123.45,
        due_date: '2027-02-28',
        status: 'pendente',
      },
    ],
    classification: {
      isDueDateOnly: true,
      signalDueChanged: true,
      lotDueChanged: false,
      entryDueChanged: true,
      bothSchedulesChanged: false,
    },
    signalFirstDueDate: '2026-02-28',
    entryDueDate: '2026-02-28',
    separate: true,
  });
  assert.equal(plan.blocked, null);
  assert.equal(plan.salePatch.signal_first_due_date, '2026-02-28');
  assert.deepEqual(
    plan.updates.map((row) => row.id).sort(),
    ['sig-1', 'sig-2'],
  );
  assert.equal(plan.updates.find((row) => row.id === 'sig-2')?.due_date, addMonthsKeepingEndOfMonth('2026-02-28', 1));
  assert.ok(!plan.updates.some((row) => row.id.startsWith('lot')));
  pass('12 plan SIGNAL independent + signal_first_due_date');
}

// 13) Assinado sem boleto
{
  assert.equal(
    contractReplacementBlocked({ status: 'assinado', signature_status: null, pdf_signed_url: null }),
    true,
  );
  const el = assessDueDateEditEligibility({
    classification: {
      isDueDateOnly: true,
      signalDueChanged: false,
      lotDueChanged: true,
      entryDueChanged: false,
      bothSchedulesChanged: false,
    },
    openCharges: 0,
    paidReceipts: 0,
    signedContract: true,
  });
  assert.equal(el.code, 'signed');
  pass('13 signed without boleto blocked');
}

// 14) Boleto emitido sem pagamento
{
  const el = assessDueDateEditEligibility({
    classification: {
      isDueDateOnly: true,
      signalDueChanged: false,
      lotDueChanged: true,
      entryDueChanged: false,
      bothSchedulesChanged: false,
    },
    openCharges: 2,
    cancelledCharges: 0,
    paidReceipts: 0,
    signedContract: false,
  });
  assert.equal(el.code, 'charges');
  pass('14 emitted boleto without payment blocked');
}

// 15) Cobrança órfã / cancelada
{
  assert.equal(isOpenBankChargeStatus('REGISTERED'), true);
  assert.equal(isCancelledBankChargeStatus('CANCELADO'), true);
  const ok = assessDueDateEditEligibility({
    classification: {
      isDueDateOnly: true,
      signalDueChanged: false,
      lotDueChanged: true,
      entryDueChanged: false,
      bothSchedulesChanged: false,
    },
    openCharges: 0,
    cancelledCharges: 3,
    paidReceipts: 0,
    signedContract: false,
  });
  assert.equal(ok.eligible, true);
  pass('15 cancelled charges allow; orphan open blocks via openCharges');
}

// 16) Pagamento parcial
{
  const el = assessDueDateEditEligibility({
    classification: {
      isDueDateOnly: true,
      signalDueChanged: false,
      lotDueChanged: true,
      entryDueChanged: false,
      bothSchedulesChanged: false,
    },
    openCharges: 0,
    paidReceipts: 1,
    signedContract: false,
  });
  assert.equal(el.code, 'paid');
  pass('16 partial payment blocked');
}

// 17) B1 — API + RPC dedicada; browser bloqueado
{
  const api = fs.readFileSync(
    path.join(root, 'app/api/sales/[saleId]/due-date-edit/route.ts'),
    'utf8',
  );
  assert.match(api, /applySaleDueDateEdit/);
  assert.match(api, /getRequestAuthUser/);
  const service = fs.readFileSync(path.join(root, 'lib/saleDueDateEditService.ts'), 'utf8');
  assert.match(service, /apply_sale_due_date_edit/);
  assert.match(service, /MIGRATION_REQUIRED/);
  assert.ok(!/rpc\(\s*['"]apply_sale_edit_finance['"]/.test(service));
  assert.ok(!/\.from\(\s*['"]finance_receipts['"]\s*\)\s*\.update/.test(service));
  const saleEdit = fs.readFileSync(path.join(root, 'lib/saleEdit.ts'), 'utf8');
  assert.match(saleEdit, /DUE_DATE_EDIT_USE_API_MESSAGE/);
  assert.match(saleEdit, /Venda não pertence à empresa da sessão/);
  assert.throws(
    () =>
      applyEligibleDueDateEdit({} as never, {
        saleId: 'x',
        companyId: 'y',
        saleBefore: {},
        form: {},
      }),
    /due-date-edit/,
  );
  assert.match(DUE_DATE_EDIT_USE_API_MESSAGE, /due-date-edit/);
  pass('17 B1 API-only path; browser apply rejected');
}

// 18) B2 — migration inclui signal_first_due_date + só due_date
{
  const sql = fs.readFileSync(
    path.join(root, 'supabase/migrations/20261208120000_apply_sale_due_date_edit.sql'),
    'utf8',
  );
  assert.match(sql, /signal_first_due_date/);
  assert.match(sql, /first_installment_due_date/);
  assert.match(sql, /down_payment_due_date/);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.apply_sale_due_date_edit/);
  assert.match(sql, /TO service_role/);
  assert.match(sql, /REVOKE ALL ON FUNCTION public\.apply_sale_due_date_edit/);
  assert.match(sql, /authenticated/);
  assert.match(sql, /SET due_date =/);
  assert.ok(!/DELETE FROM public\.finance_receipts/i.test(sql));
  assert.ok(!/INSERT INTO public\.finance_receipts/i.test(sql));
  assert.match(sql, /acquire_sale_bank_finance_lock/);
  pass('18 B2 migration atomic dates + service_role only');
}

// 19) GISMap usa endpoint; regen independente
{
  const gis = fs.readFileSync(path.join(root, 'components/map/GISMap.tsx'), 'utf8');
  assert.match(gis, /\/api\/sales\/\$\{encodeURIComponent\(ctx\.saleId\)\}\/due-date-edit/);
  assert.match(gis, /DUE_DATE_EDIT_SUCCESS_REGENERATE_PROMPT/);
  assert.match(gis, /_dueDateOnlyEdit/);
  assert.match(
    gis,
    /Vencimentos atualizados\. Você pode regenerar o contrato depois/,
  );
  assert.match(DUE_DATE_EDIT_SUCCESS_REGENERATE_PROMPT, /regenerar o contrato/i);
  assert.match(DUE_DATE_EDIT_CROSS_SCHEDULE_CONFIRM_MESSAGE, /sinal e do lote/i);
  pass('19 GISMap API + regenerate retry without finance');
}

// 20) Cadastral preservado
{
  assert.ok(fs.existsSync(path.join(root, 'lib/saleCadastralEdit.ts')));
  assert.ok(
    fs.existsSync(path.join(root, 'app/api/sales/[saleId]/cadastral-edit/route.ts')),
  );
  const gis = fs.readFileSync(path.join(root, 'components/map/GISMap.tsx'), 'utf8');
  assert.match(gis, /classifySaleCadastralEdit/);
  assert.match(gis, /cadastral-edit/);
  pass('20 cadastral hotfix preserved');
}

// 21) Idempotência plano
{
  const plan = planDueDateOnlyUpdates({
    receipts: [
      {
        id: 'lot-1',
        schedule_group: 'LOT',
        installment_number: 1,
        amount: 100,
        due_date: '2026-02-28',
        status: 'pendente',
      },
    ],
    classification: {
      isDueDateOnly: true,
      signalDueChanged: false,
      lotDueChanged: true,
      entryDueChanged: false,
      bothSchedulesChanged: false,
    },
    lotFirstDueDate: '2026-02-28',
    separate: false,
  });
  assert.equal(plan.updates.length, 0);
  pass('21 repeat same due → no receipt churn');
}

// 22) Concorrência documentada (RPC + recheck service)
{
  const service = fs.readFileSync(path.join(root, 'lib/saleDueDateEditService.ts'), 'utf8');
  assert.match(service, /Rechecagem imediata/);
  assert.match(service, /probeDueDateEditBankAndFinanceState/);
  const sql = fs.readFileSync(
    path.join(root, 'supabase/migrations/20261208120000_apply_sale_due_date_edit.sql'),
    'utf8',
  );
  assert.match(sql, /sale-bank-and-finance:/);
  assert.match(sql, /FOR UPDATE/);
  pass('22 concurrency re-check + shared lock SQL');
}

// 23) apply_sale_edit_finance ainda existe para fluxos legítimos (não revogada no SQL novo)
{
  const sql = fs.readFileSync(
    path.join(root, 'supabase/migrations/20261208120000_apply_sale_due_date_edit.sql'),
    'utf8',
  );
  assert.match(sql, /Não revoga apply_sale_edit_finance/);
  const saleEdit = fs.readFileSync(path.join(root, 'lib/saleEdit.ts'), 'utf8');
  assert.match(saleEdit, /apply_sale_edit_finance/);
  pass('23 legacy finance RPC privileges preserved');
}

// 24) SIGNAL #0 pago preservado — planos futuros atualizam; LOT intacto
{
  const sale = {
    signal_schedule_mode: 'SEPARATE',
    signal_paid_at_sale: 1500,
    signal_first_due_date: '2026-12-10',
    first_installment_due_date: '2027-03-25',
  };
  const receipts = [
    {
      id: 'sig-0',
      schedule_group: 'SIGNAL',
      installment_number: 0,
      amount: 1500,
      paid_amount: 1500,
      status: 'pago',
      paid_at: '2026-12-05',
      due_date: '2026-12-05',
    },
    {
      id: 'sig-1',
      schedule_group: 'SIGNAL',
      installment_number: 1,
      amount: 666.67,
      status: 'pendente',
      due_date: '2026-12-10',
    },
    {
      id: 'sig-2',
      schedule_group: 'SIGNAL',
      installment_number: 2,
      amount: 666.67,
      status: 'pendente',
      due_date: '2027-01-10',
    },
    {
      id: 'sig-3',
      schedule_group: 'SIGNAL',
      installment_number: 3,
      amount: 666.66,
      status: 'pendente',
      due_date: '2027-02-10',
    },
    {
      id: 'lot-1',
      schedule_group: 'LOT',
      installment_number: 1,
      amount: 500,
      status: 'pendente',
      due_date: '2027-03-25',
    },
  ];
  const preserved = resolvePreservedPaidInitialSignal({ receipts, sale });
  assert.equal(preserved.status, 'preserved');
  assert.deepEqual(preserved.preservedIds, ['sig-0']);
  assert.equal(countBlockingPaidReceipts(receipts, preserved.preservedIds), 0);
  assert.equal(isFullyPaidFinanceReceipt(receipts[0]!), true);

  const classification = classifyDueDateOnlyEdit({
    saleBefore: sale,
    form: { ...sale, signal_first_due_date: '2026-12-18' },
  });
  assert.equal(classification.isDueDateOnly, true);
  assert.equal(classification.signalDueChanged, true);
  assert.equal(classification.lotDueChanged, false);

  const plan = planDueDateOnlyUpdates({
    receipts,
    classification,
    signalFirstDueDate: '2026-12-18',
    separate: true,
    sale,
  });
  assert.equal(plan.blocked, null);
  assert.deepEqual(plan.preservedPaidInitialIds, ['sig-0']);
  assert.ok(!plan.updates.some((row) => row.id === 'sig-0'));
  assert.deepEqual(
    plan.updates.map((row) => row.id).sort(),
    ['sig-1', 'sig-2', 'sig-3'],
  );
  assert.equal(plan.updates.find((r) => r.id === 'sig-1')?.due_date, '2026-12-18');
  assert.equal(
    plan.updates.find((r) => r.id === 'sig-2')?.due_date,
    addMonthsKeepingEndOfMonth('2026-12-18', 1),
  );
  assert.equal(
    plan.updates.find((r) => r.id === 'sig-3')?.due_date,
    addMonthsKeepingEndOfMonth('2026-12-18', 2),
  );
  assert.ok(!plan.updates.some((row) => row.id === 'lot-1'));
  assert.equal(plan.salePatch.signal_first_due_date, '2026-12-18');
  assert.equal(plan.salePatch.down_payment_due_date, undefined);
  pass('24 preserve paid SIGNAL#0 + cascade future SIGNAL only');
}

// 25) Parcial na selecionada / futuro pago / ambíguo → bloqueio
{
  const sale = {
    signal_schedule_mode: 'SEPARATE',
    signal_paid_at_sale: 1500,
    signal_first_due_date: '2026-12-10',
  };
  const base = [
    {
      id: 'sig-0',
      schedule_group: 'SIGNAL',
      installment_number: 0,
      amount: 1500,
      paid_amount: 1500,
      status: 'pago',
      paid_at: '2026-12-05',
      due_date: '2026-12-05',
    },
    {
      id: 'sig-1',
      schedule_group: 'SIGNAL',
      installment_number: 1,
      amount: 666.67,
      status: 'pendente',
      due_date: '2026-12-10',
    },
  ];
  const partial = planDueDateOnlyUpdates({
    receipts: [
      ...base,
      {
        id: 'sig-2',
        schedule_group: 'SIGNAL',
        installment_number: 2,
        amount: 666.67,
        paid_amount: 100,
        status: 'pendente',
        due_date: '2027-01-10',
      },
    ],
    classification: {
      isDueDateOnly: true,
      signalDueChanged: true,
      lotDueChanged: false,
      entryDueChanged: false,
      bothSchedulesChanged: false,
    },
    signalFirstDueDate: '2026-12-18',
    separate: true,
    sale,
  });
  assert.equal(partial.blocked, DUE_DATE_EDIT_PAID_BLOCKED_MESSAGE);

  const futurePaid = planDueDateOnlyUpdates({
    receipts: [
      ...base,
      {
        id: 'sig-2',
        schedule_group: 'SIGNAL',
        installment_number: 2,
        amount: 666.67,
        paid_amount: 666.67,
        status: 'pago',
        paid_at: '2026-12-01',
        due_date: '2027-01-10',
      },
    ],
    classification: {
      isDueDateOnly: true,
      signalDueChanged: true,
      lotDueChanged: false,
      entryDueChanged: false,
      bothSchedulesChanged: false,
    },
    signalFirstDueDate: '2026-12-18',
    separate: true,
    sale,
  });
  assert.equal(futurePaid.blocked, DUE_DATE_EDIT_PAID_BLOCKED_MESSAGE);

  const ambiguous = resolvePreservedPaidInitialSignal({
    receipts: [
      base[0]!,
      {
        id: 'sig-0b',
        schedule_group: 'SIGNAL',
        installment_number: 0,
        amount: 1500,
        paid_amount: 1500,
        status: 'pago',
        paid_at: '2026-12-05',
        due_date: '2026-12-05',
      },
    ],
    sale,
  });
  assert.equal(ambiguous.status, 'inconclusive');
  pass('25 partial/future-paid/ambiguous still blocked');
}

// 26) Migration incremental + texto legado neutro
{
  const mig = fs.readFileSync(
    path.join(
      root,
      'supabase/migrations/20261208140000_due_date_edit_preserve_paid_initial_signal.sql',
    ),
    'utf8',
  );
  assert.match(mig, /preservedPaidInitialId|v_preserved_id/);
  assert.match(mig, /signal_paid_at_sale/);
  assert.match(mig, /SIGNAL/);
  assert.match(mig, /inconclusive/);
  assert.ok(!/DELETE FROM public\.finance_receipts/i.test(mig));
  assert.match(RECANTO_SEPARATE_SIGNAL_PERSIST_WARNING, /cronograma apresentado/i);
  assert.ok(!/Supabase Develop/i.test(RECANTO_SEPARATE_SIGNAL_PERSIST_WARNING));
  assert.match(DUE_DATE_EDIT_INCONCLUSIVE_BLOCKED_MESSAGE, /inconclusiva/i);
  const service = fs.readFileSync(path.join(root, 'lib/saleDueDateEditService.ts'), 'utf8');
  assert.match(service, /preservedPaidInitialIds/);
  assert.match(service, /sale: saleBefore/);
  pass('26 migration + legacy warning + service wiring');
}

// 27) Regra ampliada de proteção contratual (mesma da regeneração)
{
  const empty = { processStatuses: [] as string[], signedParties: 0, inContractRevision: false };
  const current = { id: 'k2', status: 'ativo', signature_status: null, is_current: true };
  const old = { id: 'k1', status: 'superseded', signature_status: 'PENDING', is_current: false };
  const run = (rows: Array<Record<string, unknown>>, sig: Record<string, typeof empty>) =>
    assessDueDateContractProtection(rows, new Map(Object.entries(sig)));

  assert.deepEqual(run([current], { k2: empty }), { signedContract: false, signaturePending: null });
  assert.deepEqual(
    run([current], { k2: { ...empty, processStatuses: ['SIGNED'] } }),
    { signedContract: true, signaturePending: null },
    'processo SIGNED com espelho PENDING é assinado (vai para a alteração formal)',
  );
  assert.deepEqual(
    run([current], { k2: { ...empty, processStatuses: ['CLIENT_SIGNED'], signedParties: 1 } }),
    { signedContract: false, signaturePending: 'partially_signed' },
  );
  assert.deepEqual(
    run([current], { k2: { ...empty, processStatuses: ['VIEWED'] } }),
    { signedContract: false, signaturePending: 'signature_in_progress' },
  );
  assert.deepEqual(
    run([old, current], { k1: { ...empty, processStatuses: ['CLIENT_SIGNED'], signedParties: 2 }, k2: empty }),
    { signedContract: false, signaturePending: null },
    'assinatura parcial em versão substituída não trava a versão vigente',
  );
  assert.deepEqual(
    run([{ ...old, signature_status: 'SIGNED' }, current], { k1: empty, k2: empty }),
    { signedContract: true, signaturePending: null },
    'versão assinada da venda continua levando à alteração formal',
  );

  const classification = classifyDueDateOnlyEdit({
    saleBefore: { first_installment_due_date: '2027-01-10' },
    form: { first_installment_due_date: '2027-02-10' },
  });
  const base = { classification, openCharges: 0, paidReceipts: 0, signedContract: false };
  const partial = assessDueDateEditEligibility({ ...base, signaturePending: 'partially_signed' });
  assert.equal(partial.eligible, false);
  assert.equal(partial.code, 'signature_pending');
  assert.equal(partial.blockedReason, DUE_DATE_EDIT_PARTIALLY_SIGNED_MESSAGE);
  const progress = assessDueDateEditEligibility({ ...base, signaturePending: 'signature_in_progress' });
  assert.equal(progress.blockedReason, DUE_DATE_EDIT_SIGNATURE_IN_PROGRESS_MESSAGE);
  const signedWins = assessDueDateEditEligibility({ ...base, signedContract: true, signaturePending: 'partially_signed' });
  assert.equal(signedWins.code, 'signed', 'contrato assinado continua oferecendo a alteração formal');

  const service = fs.readFileSync(path.join(root, 'lib/saleDueDateEditService.ts'), 'utf8');
  assert.equal((service.match(/signaturePending: probe2?\.signaturePending/g) || []).length, 2, 'as duas checagens usam a regra');
  pass('27 regra ampliada: parcial/andamento bloqueiam, assinado leva à alteração formal');
}

console.log('\nAll mandatory sale due-date edit unit tests passed.');
