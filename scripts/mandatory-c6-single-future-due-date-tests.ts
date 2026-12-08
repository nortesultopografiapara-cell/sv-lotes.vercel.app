/**
 * Vencimento de pagamento único futuro deve respeitar first_installment_due_date.
 * npx tsx scripts/mandatory-c6-single-future-due-date-tests.ts
 */

import type { LotFormConfirmPayload } from '../components/map/CustomerLotFormModal';
import {
  buildSaleEditFinancePayloads,
  resolveSinglePaymentDueDate,
} from '../lib/saleEditFinanceRecalc';
import fs from 'node:fs';
import path from 'node:path';

function assert(cond: boolean, msg: string) {
  if (!cond) throw new Error(msg);
}

const lot = { id: 'lot-91', project_id: 'proj-1' };

function form(overrides: Partial<LotFormConfirmPayload> = {}): LotFormConfirmPayload {
  return {
    name: 'SEVERINO',
    cpf_cnpj: '00000000000',
    payment_type: 'Pagamento único futuro',
    discount_value: '0',
    down_payment: '0',
    down_payment_due_date: '',
    installments_count: '1',
    first_installment_due_date: '2026-12-15',
    broker_id: '',
    notes: '',
    reservation_signal_paid: 0,
    lot_value: 5,
    final_value: 5,
    installment_value: 5,
    ...overrides,
  } as LotFormConfirmPayload;
}

assert(
  resolveSinglePaymentDueDate({
    isSingleFuture: true,
    firstInstallmentDueDate: '2026-12-15',
    downPaymentDueDate: '',
    todayIso: '2026-12-08',
  }) === '2026-12-15',
  'único futuro usa first_installment_due_date',
);

assert(
  resolveSinglePaymentDueDate({
    isSingleFuture: true,
    firstInstallmentDueDate: '',
    downPaymentDueDate: '2026-12-20',
    todayIso: '2026-12-08',
  }) === '2026-12-20',
  'único futuro cai em down_payment_due_date se first vazio',
);

assert(
  resolveSinglePaymentDueDate({
    isSingleFuture: true,
    firstInstallmentDueDate: '',
    downPaymentDueDate: '',
    todayIso: '2026-12-08',
  }) === '2026-12-08',
  'único futuro só usa hoje sem data informada',
);

assert(
  resolveSinglePaymentDueDate({
    isSingleFuture: false,
    firstInstallmentDueDate: '2026-12-15',
    downPaymentDueDate: '2026-12-10',
    todayIso: '2026-12-08',
  }) === '2026-12-10',
  'à vista prioriza down_payment_due_date',
);

const leap = buildSaleEditFinancePayloads(
  'tenant-1',
  'sale-1',
  'cust-1',
  null,
  lot,
  form({ first_installment_due_date: '2028-02-29' }),
);
assert(leap[0].due_date === '2028-02-29', 'respeita 29/02 em ano bissexto');

const day31 = buildSaleEditFinancePayloads(
  'tenant-1',
  'sale-1',
  'cust-1',
  null,
  lot,
  form({ first_installment_due_date: '2026-01-31' }),
);
assert(day31[0].due_date === '2026-01-31', 'respeita dia 31');

const day30 = buildSaleEditFinancePayloads(
  'tenant-1',
  'sale-1',
  'cust-1',
  null,
  lot,
  form({ first_installment_due_date: '2026-04-30' }),
);
assert(day30[0].due_date === '2026-04-30', 'respeita dia 30');

const febNonLeap = buildSaleEditFinancePayloads(
  'tenant-1',
  'sale-1',
  'cust-1',
  null,
  lot,
  form({ first_installment_due_date: '2027-02-28' }),
);
assert(febNonLeap[0].due_date === '2027-02-28', 'respeita 28/02');

const immediate = buildSaleEditFinancePayloads(
  'tenant-1',
  'sale-1',
  'cust-1',
  null,
  lot,
  form({
    payment_type: 'À vista',
    first_installment_due_date: '',
    down_payment_due_date: '2026-12-08',
  }),
  { cashInstallmentPaid: false },
);
assert(immediate[0].due_date === '2026-12-08', 'à vista usa down_payment_due_date');
assert(immediate[0].status === 'pendente', 'à vista sem pagamento explícito permanece pendente');

const homologCase = buildSaleEditFinancePayloads(
  'tenant-1',
  'sale-1',
  'cust-1',
  null,
  lot,
  form({
    payment_type: 'Pagamento único futuro',
    first_installment_due_date: '2026-12-15',
    down_payment_due_date: '',
  }),
);
assert(
  homologCase[0].due_date === '2026-12-15',
  'caso 018: first_installment_due_date 15/12 não pode virar hoje',
);

const gis = fs.readFileSync(
  path.join(process.cwd(), 'lib/gisSaleCreateService.ts'),
  'utf8',
);
assert(
  gis.includes('first_installment_due_date:') && gis.includes('down_payment_due_date:'),
  'venda GIS persiste datas de vencimento na sale',
);

console.log('C6_SINGLE_FUTURE_DUE_DATE_OK');
