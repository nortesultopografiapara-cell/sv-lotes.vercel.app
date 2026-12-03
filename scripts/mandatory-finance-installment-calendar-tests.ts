/**
 * Calendário mensal das parcelas do lote.
 * npx tsx scripts/mandatory-finance-installment-calendar-tests.ts
 *
 * O dia de cada parcela é o menor valor entre o dia contratado e o último
 * dia do mês. O índice parte sempre da data original.
 */

import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { LotFormConfirmPayload } from '../components/map/CustomerLotFormModal';
import { resolveContractPaymentDates } from '../lib/contractPaymentDates';
import {
  addMonthsKeepingEndOfMonth,
  buildRecantoBrokerageSchedule,
} from '../lib/recantoBrokerageInstallments';
import {
  buildSaleEditFinancePayloads,
  planPartialFinanceRecalc,
  type FinanceReceiptRow,
} from '../lib/saleEditFinanceRecalc';

function assert(cond: boolean, msg: string) {
  if (!cond) throw new Error(msg);
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function expectedDue(firstDue: string, index: number): string {
  const [yearText, monthText, dayText] = firstDue.split('-');
  const startYear = Number(yearText);
  const startMonth = Number(monthText);
  const contractedDay = Number(dayText);
  const cursor = startYear * 12 + (startMonth - 1) + index;
  const year = Math.floor(cursor / 12);
  const month = (cursor % 12) + 1;
  const day = Math.min(contractedDay, daysInMonth(year, month));
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function monthIndex(iso: string): number {
  const [year, month] = iso.split('-').map(Number);
  return year * 12 + month;
}

function form(overrides: Partial<LotFormConfirmPayload> = {}): LotFormConfirmPayload {
  return {
    name: 'Cliente',
    cpf_cnpj: '12345678901',
    payment_type: 'Parcelado',
    discount_value: '0',
    down_payment: '0',
    down_payment_due_date: '',
    installments_count: '3',
    first_installment_due_date: '2027-01-30',
    broker_id: '',
    notes: '',
    reservation_signal_paid: 0,
    lot_value: 30000,
    final_value: 30000,
    installment_value: 10000,
    use_balloon_installments: false,
    balloon_config: null,
    ...overrides,
  } as LotFormConfirmPayload;
}

function payloads(data: LotFormConfirmPayload) {
  return buildSaleEditFinancePayloads(
    'tenant-1',
    'sale-1',
    'customer-1',
    null,
    { id: 'lot-1', project_id: 'project-1' },
    data,
  );
}

function monthly(data: LotFormConfirmPayload) {
  return payloads(data)
    .filter((row) => Number(row.installment_number) >= 1)
    .sort((a, b) => Number(a.installment_number) - Number(b.installment_number));
}

function assertSchedule(firstDue: string, count: number) {
  const rows = monthly(
    form({
      first_installment_due_date: firstDue,
      installments_count: String(count),
      final_value: count * 1000,
      lot_value: count * 1000,
      installment_value: 1000,
    }),
  );
  assert(rows.length === count, `${firstDue}: quantidade ${rows.length} diferente de ${count}`);
  const total = rows.reduce((sum, row) => sum + Number(row.amount), 0);
  assert(Math.abs(total - count * 1000) < 0.001, `${firstDue}: soma financeira alterada`);
  rows.forEach((row, index) => {
    const due = String(row.due_date);
    assert(due === expectedDue(firstDue, index), `${firstDue} parcela ${index + 1}: ${due}`);
    if (index > 0) {
      const previous = String(rows[index - 1]?.due_date);
      assert(monthIndex(due) === monthIndex(previous) + 1, `${firstDue}: mês pulado em ${due}`);
    }
  });
  const contractedDay = Number(firstDue.slice(8, 10));
  const march = rows.find((row) => String(row.due_date).slice(5, 7) === '03');
  if (march) {
    const [year] = String(march.due_date).split('-').map(Number);
    const expectedDay = Math.min(contractedDay, daysInMonth(year, 3));
    assert(
      Number(String(march.due_date).slice(8, 10)) === expectedDay,
      `${firstDue}: março não voltou ao dia contratado`,
    );
  }
}

function testMandatoryExamples() {
  const examples: Array<[string, string[]]> = [
    ['2027-01-30', ['2027-01-30', '2027-02-28', '2027-03-30', '2027-04-30', '2027-05-30']],
    ['2027-01-31', ['2027-01-31', '2027-02-28', '2027-03-31']],
    ['2028-01-31', ['2028-01-31', '2028-02-29', '2028-03-31', '2028-04-30', '2028-05-31']],
    ['2027-03-31', ['2027-03-31', '2027-04-30', '2027-05-31']],
  ];
  for (const [firstDue, dates] of examples) {
    const rows = monthly(form({
      first_installment_due_date: firstDue,
      installments_count: String(dates.length),
      final_value: dates.length * 10000,
      lot_value: dates.length * 10000,
      installment_value: 10000,
    }));
    assert(
      rows.map((row) => row.due_date).join(',') === dates.join(','),
      `${firstDue}: ${rows.map((row) => row.due_date).join(',')}`,
    );
  }
  console.log('OK testMandatoryExamples');
}

function testAllContractedDaysAndMonthLengths() {
  for (let day = 1; day <= 31; day += 1) {
    const firstDue = `2027-01-${String(day).padStart(2, '0')}`;
    if (day <= 28) assertSchedule(firstDue, 14);
    else assertSchedule(firstDue, 16);
  }
  assertSchedule('2024-01-31', 14);
  assertSchedule('2023-01-31', 14);
  assertSchedule('2027-01-29', 5);
  assertSchedule('2028-01-29', 5);
  assertSchedule('2027-12-30', 3);
  assert(
    monthly(form({ first_installment_due_date: '2027-12-31', installments_count: '2' }))
      .map((row) => row.due_date)
      .join(',') === '2027-12-31,2028-01-31',
    'virada de ano',
  );
  console.log('OK testAllContractedDaysAndMonthLengths');
}

function testLongContracts() {
  for (const count of [120, 180, 240]) {
    assertSchedule('2027-01-30', count);
    assertSchedule('2027-01-31', count);
  }
  console.log('OK testLongContracts');
}

function testBalloonOverrideKeepsNeighborsOnContractedDay() {
  const rows = monthly(
    form({
      use_balloon_installments: true,
      balloon_config: {
        mode: 'MANUAL',
        manualRows: [
          { installmentNumber: '2', additionalAmount: '1000', dueDate: '2027-02-10' },
        ],
      },
    }),
  );
  assert(rows.map((row) => row.due_date).join(',') === '2027-01-30,2027-02-10,2027-03-30', 'balão deslocou a série');
  const total = rows.reduce((sum, row) => sum + Number(row.amount), 0);
  assert(Math.abs(total - 30000) < 0.001, 'balão alterou o total');
  assert(Number(rows[1]?.amount) > Number(rows[0]?.amount), 'acréscimo do balão ausente');
  console.log('OK testBalloonOverrideKeepsNeighborsOnContractedDay');
}

function testSignalDateStaysSeparateFromLotCalendar() {
  const rows = payloads(
    form({
      down_payment: '5000',
      down_payment_due_date: '2027-01-10',
      final_value: 35000,
      lot_value: 35000,
    }),
  );
  const entry = rows.find((row) => Number(row.installment_number) === 0);
  const lots = rows
    .filter((row) => Number(row.installment_number) >= 1)
    .sort((a, b) => Number(a.installment_number) - Number(b.installment_number));
  assert(entry?.due_date === '2027-01-10', 'vencimento do sinal alterado');
  assert(lots.map((row) => row.due_date).join(',') === '2027-01-30,2027-02-28,2027-03-30', 'lote acompanhou o sinal');
  const total = rows.reduce((sum, row) => sum + Number(row.amount), 0);
  assert(Math.abs(total - 35000) < 0.001, 'sinal alterou a composição');

  const brokerage = buildRecantoBrokerageSchedule({
    lotPriceCents: 30000,
    brokerageTotalCents: 30000,
    paidAtActCents: 0,
    brokerageInstallmentCount: 3,
    brokerageFirstDueDate: '2027-01-30',
    lotInstallmentCount: 3,
    lotStartMode: 'SPECIFIC_DATE',
    lotSpecificStartDate: '2027-01-31',
  });
  assert(
    brokerage.brokerageLines.map((line) => line.dueDate).join(',') === '2027-01-30,2027-02-28,2027-03-30',
    'sinal parcelado do Recanto mudou',
  );
  assert(
    brokerage.lotLines.map((line) => line.dueDate).join(',') === '2027-01-31,2027-02-28,2027-03-31',
    'cronograma de corretagem mudou',
  );
  console.log('OK testSignalDateStaysSeparateFromLotCalendar');
}

function testPaidInstallmentIsPreserved() {
  const generated = monthly(form());
  const paid: FinanceReceiptRow = {
    id: 'paid-1',
    installment_number: 1,
    amount: generated[0]?.amount,
    status: 'pago',
    paid_at: '2027-01-30T15:00:00.000Z',
    due_date: '2027-01-30',
  };
  const pending: FinanceReceiptRow = {
    id: 'pending-2',
    installment_number: 2,
    amount: generated[1]?.amount,
    status: 'pendente',
    due_date: '2027-03-02',
  };
  const plan = planPartialFinanceRecalc([paid, pending], payloads(form()), 30000);
  assert(!plan.toDeleteIds.includes('paid-1'), 'parcela paga entrou na exclusão');
  assert(plan.toDeleteIds.includes('pending-2'), 'parcela pendente deslocada não foi substituída');
  assert(!plan.toInsert.some((row) => Number(row.installment_number) === 1), 'parcela paga seria regravada');
  const replacement = plan.toInsert.find((row) => Number(row.installment_number) === 2);
  assert(replacement?.due_date === '2027-02-28', 'pendência não voltou a fevereiro');
  console.log('OK testPaidInstallmentIsPreserved');
}

function testContractLastDueMatchesSchedule() {
  const predicted = resolveContractPaymentDates(
    { installments_count: 3, first_installment_due_date: '2027-01-31' },
    [],
  );
  assert(predicted.lastInstallmentDueRaw === '2027-03-31', 'previsão do contrato pulou fevereiro');
  assert(predicted.firstInstallmentDueRaw === '2027-01-31', 'primeiro vencimento deslocado');
  const fromReceipts = resolveContractPaymentDates(
    { installments_count: 3, first_installment_due_date: '2027-01-31' },
    [
      { installment_number: 1, due_date: '2027-01-31', status: 'pendente' },
      { installment_number: 2, due_date: '2027-02-28', status: 'pendente' },
      { installment_number: 3, due_date: '2027-03-31', status: 'pago' },
    ],
  );
  assert(fromReceipts.lastInstallmentDueRaw === '2027-03-31', 'contrato ignorou a parcela gravada');
  assert(addMonthsKeepingEndOfMonth('2027-01-30', 1) === '2027-02-28', 'função homologada regrediu');
  console.log('OK testContractLastDueMatchesSchedule');
}

function testTimeZonesDoNotShiftCivilDates() {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const source = `
    import { addMonthsKeepingEndOfMonth } from './lib/recantoBrokerageInstallments.ts';
    const dates = ['2027-01-30', '2027-01-31', '2028-01-31', '2027-03-31'];
    for (const first of dates) {
      for (let index = 0; index < 3; index += 1) {
        const due = addMonthsKeepingEndOfMonth(first, index);
        if (!/^\\d{4}-\\d{2}-\\d{2}$/.test(due)) process.exit(2);
      }
    }
    if (addMonthsKeepingEndOfMonth('2027-01-30', 1) !== '2027-02-28') process.exit(3);
    if (addMonthsKeepingEndOfMonth('2027-01-31', 2) !== '2027-03-31') process.exit(4);
    if (addMonthsKeepingEndOfMonth('2028-01-31', 1) !== '2028-02-29') process.exit(5);
    if (addMonthsKeepingEndOfMonth('2027-03-31', 1) !== '2027-04-30') process.exit(6);
  `;
  for (const timeZone of ['UTC', 'America/Sao_Paulo', 'Pacific/Kiritimati', 'Pacific/Honolulu']) {
    const result = spawnSync(
      process.execPath,
      ['--experimental-strip-types', '--input-type=module', '-e', source],
      {
        cwd: root,
        env: { ...process.env, TZ: timeZone },
        encoding: 'utf8',
      },
    );
    assert(
      result.status === 0,
      `fuso ${timeZone} status ${result.status}: ${result.stderr || result.stdout}`,
    );
  }
  console.log('OK testTimeZonesDoNotShiftCivilDates');
}

testMandatoryExamples();
testAllContractedDaysAndMonthLengths();
testLongContracts();
testBalloonOverrideKeepsNeighborsOnContractedDay();
testSignalDateStaysSeparateFromLotCalendar();
testPaidInstallmentIsPreserved();
testContractLastDueMatchesSchedule();
testTimeZonesDoNotShiftCivilDates();
console.log('ALL_FINANCE_CALENDAR_TESTS_OK');
