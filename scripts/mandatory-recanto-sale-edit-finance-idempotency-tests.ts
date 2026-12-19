/**
 * Edição financeira do sinal separado e contrato do Recanto.
 * Dados sintéticos. Não lê Production e não grava recebível real.
 * npx tsx scripts/mandatory-recanto-sale-edit-finance-idempotency-tests.ts
 */
import fs from 'node:fs';
import path from 'node:path';
import { splitCents, addMonthsKeepingEndOfMonth } from '../lib/recantoBrokerageInstallments';
import {
  ambiguousInstallmentScheduleMessage,
  planExplicitSeparateSignalEdit,
  type FinanceReceiptPayload,
} from '../lib/saleEditFinanceRecalc';
import {
  applySaleEditFinanceOperations,
  LEGACY_SHARED_NUMBER_MESSAGE,
  RECEIPT_ALREADY_EXISTS_MESSAGE,
  RECEIPT_BOTH_MESSAGE,
  RECEIPT_FOREIGN_MESSAGE,
  RECEIPT_GROUP_SWAP_MESSAGE,
  RECEIPT_MISSING_MESSAGE,
  RECEIPT_NO_SETTLEMENT_MESSAGE,
  RECEIPT_PROTECTED_DELETE_MESSAGE,
  RECEIPT_PROTECTED_UPDATE_MESSAGE,
  RECEIPT_UNIDENTIFIED_GROUP_MESSAGE,
  type FinanceApplyReceipt,
} from '../lib/saleEditFinanceApply';
import {
  buildRecantoLotParcelamentoClauseText,
  describeConfirmedInstallmentAmounts,
  resolveRecantoLotInstallmentPlan,
} from '../lib/recantoFixedInstallmentPlan';
import {
  buildRecantoSignalClauseText,
  resolveRecantoSignalPlan,
} from '../lib/recantoSignalRemaining';
import {
  buildLegacyRegularizedSignalContractSchedule,
  buildSeparateSignalContractSchedule,
} from '../lib/recantoSeparateSignalContract';
import { generateRecantoPrimaveraContract } from '../lib/recantoPrimaveraContractTemplate';

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}

const root = path.resolve(__dirname, '..');
const lotPrice = 73113.99;
const signalContract = 3500;
const paidAtAct = 1500;
const signalBalance = 2000;
const balanceCents = splitCents(200000, 3);
assert(balanceCents.join(',') === '66667,66667,66666', 'saldo de 2.000 em 666,67 / 666,67 / 666,66');

const byCount = resolveRecantoLotInstallmentPlan({
  lotValue: lotPrice,
  regularCount: 122,
  mode: 'BY_COUNT',
});
const fixed = resolveRecantoLotInstallmentPlan({
  lotValue: lotPrice,
  regularCount: 122,
  mode: 'FIXED_AMOUNT',
  regularAmount: 597,
  generateResidual: true,
});
assert(byCount.ok && byCount.regularAmount === 599.3, 'média BY_COUNT de 73.113,99 em 122 parcelas');
assert(byCount.baseAmounts[121] === 598.69, 'última parcela BY_COUNT absorve os centavos');
assert(fixed.ok && fixed.regularAmount === 597 && fixed.residualAmount === 279.99, '122 x 597,00 e ajuste de 279,99');
assert(
  Math.round(fixed.baseAmounts.reduce((sum, value) => sum + Math.round(value * 100), 0)) === 7311399,
  'modo fixo fecha o preço do lote',
);
const byCountText = buildRecantoLotParcelamentoClauseText(byCount);
const fixedText = buildRecantoLotParcelamentoClauseText(fixed);
assert(byCountText.includes('599,30') && byCountText.includes('598,69'), 'edição e contrato descrevem o ajuste de centavos');
assert(fixedText.includes('597,00') && fixedText.includes('279,99'), 'edição e contrato descrevem a parcela de ajuste');
assert(
  describeConfirmedInstallmentAmounts(fixed.baseAmounts) === fixedText.replace(/\.$/, ''),
  'o texto do contrato usa os mesmos valores confirmados da edição',
);

const tenant = {
  name: 'Vendedora Ficticia',
  fantasy_name: 'Chacreamento Ficticio',
  cnpj: '00000000000191',
  city: 'Parauapebas',
  state: 'PA',
  contract_model: 'RECANTO_PRIMAVERA',
};
const customer = {
  name: 'Compradora Ficticia',
  document: '12345678901',
  profession: 'Comerciante',
  civil_state: 'Solteira',
  address: 'Rua de Teste',
  city: 'Parauapebas',
  state: 'PA',
};
const project = { name: 'Chacreamento Ficticio', city: 'Parauapebas', uf: 'PA' };
const block = { quadra: '01', lot: '29', area: 250, frente: 10, fundo: 10 };

function text(value: string): string {
  return value.replace(/\u00a0/g, ' ');
}

function contractHtml(sale: Record<string, unknown>, receipts: Array<Record<string, unknown>> = []): string {
  return text(generateRecantoPrimaveraContract({
    tenant,
    customer,
    project,
    block,
    sale,
    financeReceipts: receipts,
    contractDate: '2026-12-17',
  }));
}

const paidSignalSale = {
  payment_type: 'Parcelado',
  installments_count: 122,
  total_value: lotPrice,
  signal_contract_value: signalContract,
  signal_paid_at_sale: signalContract,
  installment_definition_mode: 'BY_COUNT',
  created_at: '2026-12-01',
};
const paidHtml = contractHtml(paidSignalSale);
assert(paidHtml.includes('pago integralmente'), 'sinal pago integralmente permanece na cláusula');
assert(!paidHtml.includes('1 a 0') && !paidHtml.includes('parcelado em 0'), 'sinal integral não gera intervalo vazio');

const separateReceipts = [
  { id: 'act', installment_number: 0, amount: 1500, due_date: '2026-10-10', status: 'pendente', schedule_group: null as string | null },
  { id: 'lot-1', installment_number: 1, amount: 597, due_date: '2027-01-10', status: 'pendente', schedule_group: 'LOT' },
  { id: 'signal-1', installment_number: 1, amount: 666.67, due_date: '2026-11-10', status: 'pendente', schedule_group: 'SIGNAL' },
];
const separatePlan = planExplicitSeparateSignalEdit({
  receipts: separateReceipts,
  protectedIds: new Set(),
  lotPayloads: [{
    installment_number: 1,
    amount: 597,
    due_date: '2027-01-10',
    status: 'pendente',
  }],
  paidAtAct,
  actDueDate: '2026-10-10',
  balance: balanceCents.map((cents, index) => ({
    amount: cents / 100,
    dueDate: addMonthsKeepingEndOfMonth('2026-11-10', index),
  })),
});
assert(separatePlan.blocked === null, 'sinal e lote com o mesmo número continuam editáveis');
assert(separatePlan.inserts.every((row) => row.schedule_group === 'SIGNAL' || row.schedule_group === 'LOT'), 'inclusão nova informa o grupo');
assert(!separatePlan.deleteIds.includes('signal-1') && !separatePlan.deleteIds.includes('lot-1'), 'o mesmo número não apaga o outro grupo');
const lotBesideSignal = planExplicitSeparateSignalEdit({
  receipts: [
    { id: 'signal-1', installment_number: 1, amount: 666.67, due_date: '2026-11-10', status: 'pendente', schedule_group: 'SIGNAL' },
  ],
  protectedIds: new Set(),
  lotPayloads: [{ installment_number: 1, amount: 597, due_date: '2027-01-10', status: 'pendente' }],
  paidAtAct: 0,
  actDueDate: '',
  balance: [{ amount: 666.67, dueDate: '2026-11-10' }],
});
assert(lotBesideSignal.blocked === null, 'parcela de lote pode nascer com o número de uma parcela de sinal');
assert(
  lotBesideSignal.inserts.some((row) => row.schedule_group === 'LOT' && Number(row.installment_number) === 1),
  'a inclusão do lote informa o grupo LOT',
);
assert(!lotBesideSignal.deleteIds.includes('signal-1'), 'criar o lote não apaga o sinal de mesmo número');
assert(!separatePlan.updates.some((row) => row.id === 'signal-1' && row.schedule_group === 'LOT'), 'a parcela 1 do sinal não vira parcela do lote');
assert(!separatePlan.updates.some((row) => row.id === 'lot-1' && Number(row.amount) === 666.67), 'a parcela 1 do lote não recebe o valor do sinal');
assert(
  separatePlan.inserts.filter((row) => row.schedule_group === 'SIGNAL').map((row) => Number(row.amount)).join(',')
    === '666.67,666.66',
  'o plano completa as parcelas do saldo sem duplicar a primeira',
);

const embeddedPlan = resolveRecantoSignalPlan({
  contractValue: signalContract,
  paidAtSale: paidAtAct,
  paymentMode: 'FIRST_INSTALLMENTS',
  remainingInstallments: 3,
  totalInstallments: 122,
});
const embeddedClause = buildRecantoSignalClauseText(embeddedPlan, 122);
assert(embeddedClause.includes('parcelado em 3 parcelas'), 'sinal incorporado informa as três parcelas');
assert(!embeddedClause.includes('parcelado em 0'), 'sinal incorporado não usa quantidade zero');
const embeddedHtml = contractHtml({
  payment_type: 'Parcelado',
  installments_count: 122,
  total_value: lotPrice,
  signal_contract_value: signalContract,
  signal_paid_at_sale: paidAtAct,
  signal_remaining_payment_mode: 'FIRST_INSTALLMENTS',
  signal_remaining_installments: 3,
  installment_definition_mode: 'BY_COUNT',
  created_at: '2026-12-01',
});
assert(embeddedHtml.includes('1 a 3'), 'quadro incorporado usa o intervalo confirmado');
assert(!embeddedHtml.includes('1 a 0'), 'quadro incorporado não imprime 1 a 0');

const colliding = ambiguousInstallmentScheduleMessage([
  { id: 'a', installment_number: 1, schedule_group: null },
  { id: 'b', installment_number: 1, schedule_group: 'LOT' },
]);
assert(colliding != null, 'número repetido sem grupo não escolhe um recebível');
assert(ambiguousInstallmentScheduleMessage(separateReceipts) === null, 'SIGNAL e LOT explícitos não são ambíguos');

const legacyOverlap = planExplicitSeparateSignalEdit({
  receipts: [
    { id: 'act', installment_number: 0, amount: paidAtAct, due_date: '2026-10-10', status: 'pago', paid_at: '2026-10-10', schedule_group: null },
    { id: 'lot-1', installment_number: 1, amount: 597, due_date: '2027-01-10', status: 'pendente', schedule_group: null },
    { id: 'lot-2', installment_number: 2, amount: 597, due_date: '2027-02-10', status: 'pendente', schedule_group: null },
  ],
  protectedIds: new Set(),
  lotPayloads: [
    { installment_number: 1, amount: 599.3, due_date: '2027-01-10', status: 'pendente' },
  ],
  paidAtAct,
  actDueDate: '2026-10-10',
  balance: [{ amount: 666.67, dueDate: '2026-11-10' }, { amount: 666.67, dueDate: '2026-12-10' }, { amount: 666.66, dueDate: '2027-01-10' }],
});
assert(legacyOverlap.blocked === LEGACY_SHARED_NUMBER_MESSAGE, 'parcela antiga sem grupo não é confundida com o sinal');
assert(legacyOverlap.updates.length === 0 && legacyOverlap.deleteIds.length === 0 && legacyOverlap.inserts.length === 0, 'o bloqueio do legado não grava, exclui nem inclui');

const removal = planExplicitSeparateSignalEdit({
  receipts: [
    { id: 'act', installment_number: 0, amount: paidAtAct, due_date: '2026-10-10', status: 'pago', paid_at: '2026-10-10', schedule_group: 'SIGNAL' },
    { id: 'lot-1', installment_number: 1, amount: 597, due_date: '2027-01-10', status: 'pendente', schedule_group: 'LOT' },
    { id: 'lot-2', installment_number: 2, amount: 597, due_date: '2027-02-10', status: 'pendente', schedule_group: 'LOT' },
    { id: 'residual', installment_number: 3, amount: 279.99, due_date: '2027-03-10', status: 'pendente', schedule_group: 'LOT' },
  ],
  protectedIds: new Set(),
  lotPayloads: [
    { installment_number: 1, amount: 599.3, due_date: '2027-01-10', status: 'pendente' },
    { installment_number: 2, amount: 598.69, due_date: '2027-02-10', status: 'pendente' },
  ],
  paidAtAct,
  actDueDate: '2026-10-10',
  balance: [{ amount: 666.67, dueDate: '2026-11-10' }, { amount: 666.67, dueDate: '2026-12-10' }, { amount: 666.66, dueDate: '2027-01-10' }],
});
assert(removal.blocked === null, 'troca de modalidade monta um plano único');
assert(removal.deleteIds.includes('residual'), 'a parcela de ajuste sai quando o modo confirmado não a tem');
assert(!removal.updates.some((row) => row.id === 'residual'), 'parcela removida não entra também na atualização');
assert(new Set([...removal.deleteIds, ...removal.updates.map((row) => row.id)]).size === removal.deleteIds.length + removal.updates.length, 'nenhum id aparece nas duas listas');

const identifiedResidual = planExplicitSeparateSignalEdit({
  receipts: [
    { id: 'signal-0', installment_number: 0, amount: 1500, due_date: '2026-09-19', status: 'pendente', schedule_group: 'SIGNAL' },
    { id: 'lot-1', installment_number: 1, amount: 597, due_date: '2027-01-10', status: 'pendente', schedule_group: 'LOT' },
    { id: 'legacy-residual', installment_number: 123, amount: 279.99, due_date: '2037-03-10', status: 'pendente', schedule_group: null },
  ],
  protectedIds: new Set(),
  lotPayloads: [
    { installment_number: 1, amount: 599.3, due_date: '2027-01-10', status: 'pendente' },
  ],
  paidAtAct: 1500,
  actDueDate: '2026-09-19',
  balance: [],
});
assert(identifiedResidual.blocked === RECEIPT_UNIDENTIFIED_GROUP_MESSAGE, 'lote identificado não apaga recebível sem grupo');
assert(identifiedResidual.deleteIds.length === 0 && identifiedResidual.updates.length === 0 && identifiedResidual.inserts.length === 0, 'o bloqueio não monta exclusão, atualização ou inclusão');
const preservedLegacy = applySaleEditFinanceOperations({
  saleId: 'sale-a',
  receipts: asReceipts([
    { id: 'signal-0', installment_number: 0, amount: 1500, due_date: '2026-09-19', status: 'pendente', schedule_group: 'SIGNAL' },
    { id: 'lot-1', installment_number: 1, amount: 597, due_date: '2027-01-10', status: 'pendente', schedule_group: 'LOT' },
    { id: 'legacy-residual', installment_number: 123, amount: 279.99, due_date: '2037-03-10', status: 'pendente', schedule_group: null },
  ], 'sale-a'),
  updates: [{ id: 'lot-1', amount: 599.3 }],
  deleteIds: ['legacy-residual'],
  inserts: [],
});
assert(!preservedLegacy.ok && preservedLegacy.message === RECEIPT_UNIDENTIFIED_GROUP_MESSAGE, 'a gravação recusa excluir o recebível sem grupo');

function asReceipts(rows: Array<Record<string, unknown>>, saleId: string): FinanceApplyReceipt[] {
  return rows.map((row) => ({
    id: String(row.id),
    saleId,
    installmentNumber: Number(row.installment_number),
    scheduleGroup: row.schedule_group == null ? null : String(row.schedule_group),
    amount: Number(row.amount),
    dueDate: String(row.due_date),
    status: String(row.status || 'pendente'),
    paidAt: row.paid_at == null ? null : String(row.paid_at),
    charged: Boolean(row.charged),
  }));
}

const saleA = 'sale-a';
const saleB = 'sale-b';
const otherCompany: FinanceApplyReceipt = {
  id: 'other-company',
  saleId: saleB,
  installmentNumber: 1,
  scheduleGroup: 'LOT',
  amount: 100,
  dueDate: '2027-01-10',
  status: 'pendente',
};
const initial = [
  ...asReceipts([
    { id: 'act', installment_number: 0, amount: paidAtAct, due_date: '2026-10-10', status: 'pago', paid_at: '2026-10-10', schedule_group: 'SIGNAL' },
    { id: 'lot-1', installment_number: 1, amount: 597, due_date: '2027-01-10', status: 'pendente', schedule_group: 'LOT' },
    { id: 'lot-2', installment_number: 2, amount: 597, due_date: '2027-02-10', status: 'pendente', schedule_group: 'LOT' },
    { id: 'residual', installment_number: 3, amount: 279.99, due_date: '2027-03-10', status: 'pendente', schedule_group: 'LOT' },
  ], saleA),
  otherCompany,
];
const firstApply = applySaleEditFinanceOperations({
  saleId: saleA,
  receipts: initial,
  updates: removal.updates,
  deleteIds: removal.deleteIds,
  inserts: removal.inserts as FinanceApplyPayloadInserts,
});
assert(firstApply.ok && firstApply.replayed === false, 'primeira gravação aplica o plano');
if (!firstApply.ok) throw new Error(firstApply.message);
assert(firstApply.receipts.some((row) => row.id === 'other-company' && row.amount === 100), 'recebível de outra venda permanece');
assert(!firstApply.receipts.some((row) => row.id === 'residual'), 'ajuste removido uma vez');
const signalRows = firstApply.receipts.filter((row) => row.saleId === saleA && row.scheduleGroup === 'SIGNAL' && row.installmentNumber > 0);
assert(signalRows.map((row) => row.amount).join(',') === '666.67,666.67,666.66', 'três parcelas do saldo gravadas uma vez');
const secondApply = applySaleEditFinanceOperations({
  saleId: saleA,
  receipts: firstApply.receipts,
  updates: removal.updates,
  deleteIds: removal.deleteIds,
  inserts: removal.inserts as FinanceApplyPayloadInserts,
});
assert(secondApply.ok && secondApply.replayed === true, 'segunda gravação do mesmo plano não refaz a exclusão');
if (!secondApply.ok) throw new Error(secondApply.message);
assert(secondApply.receipts.length === firstApply.receipts.length, 'reexecução não duplica recebíveis');
assert(secondApply.receipts.some((row) => row.id === 'other-company'), 'reexecução não alcança outra empresa');

const stale = applySaleEditFinanceOperations({
  saleId: saleA,
  receipts: firstApply.receipts,
  updates: [{ id: 'residual', amount: 1, schedule_group: 'LOT' }],
  deleteIds: [],
  inserts: [],
});
assert(!stale.ok && stale.message === RECEIPT_MISSING_MESSAGE, 'id já removido não é ignorado');
const foreign = applySaleEditFinanceOperations({
  saleId: saleA,
  receipts: firstApply.receipts,
  updates: [],
  deleteIds: ['other-company'],
  inserts: [],
});
assert(!foreign.ok && foreign.message === RECEIPT_FOREIGN_MESSAGE, 'id de outra venda continua rejeitado');
const both = applySaleEditFinanceOperations({
  saleId: saleA,
  receipts: firstApply.receipts,
  updates: [{ id: 'lot-1', amount: 10 }],
  deleteIds: ['lot-1'],
  inserts: [],
});
assert(!both.ok && both.message === RECEIPT_BOTH_MESSAGE, 'o mesmo id não é atualizado e removido');

const paidDelete = applySaleEditFinanceOperations({
  saleId: saleA,
  receipts: firstApply.receipts,
  deleteIds: ['act'],
  updates: [],
  inserts: [],
});
assert(!paidDelete.ok && paidDelete.message === RECEIPT_PROTECTED_DELETE_MESSAGE, 'parcela paga não é removida');
const charged = applySaleEditFinanceOperations({
  saleId: saleA,
  receipts: firstApply.receipts.map((row) => row.id === 'lot-1' ? { ...row, charged: true } : row),
  updates: [{ id: 'lot-1', amount: 10 }],
  deleteIds: [],
  inserts: [],
});
assert(!charged.ok && charged.message === RECEIPT_PROTECTED_UPDATE_MESSAGE, 'parcela com cobrança não muda de valor');
const settlement = applySaleEditFinanceOperations({
  saleId: saleA,
  receipts: firstApply.receipts,
  updates: [{ id: 'lot-2', status: 'pago', paid_at: '2026-12-17' }],
  deleteIds: [],
  inserts: [],
});
assert(!settlement.ok && settlement.message === RECEIPT_NO_SETTLEMENT_MESSAGE, 'a edição não quita parcela');
const swap = applySaleEditFinanceOperations({
  saleId: saleA,
  receipts: firstApply.receipts,
  updates: [{ id: signalRows[0]?.id || '', schedule_group: 'LOT' }],
  deleteIds: [],
  inserts: [],
});
assert(!swap.ok && swap.message === RECEIPT_GROUP_SWAP_MESSAGE, 'sinal não vira lote pelo mesmo número');
const duplicate = applySaleEditFinanceOperations({
  saleId: saleA,
  receipts: firstApply.receipts,
  updates: [],
  deleteIds: [],
  inserts: [{ schedule_group: 'SIGNAL', installment_number: 1, amount: 666.67, due_date: '2026-11-10', status: 'pendente' }],
});
assert(!duplicate.ok && duplicate.message === RECEIPT_ALREADY_EXISTS_MESSAGE, 'parcela já gravada não é incluída de novo');
const ambiguousInsert = applySaleEditFinanceOperations({
  saleId: saleA,
  receipts: firstApply.receipts,
  updates: [],
  deleteIds: [],
  inserts: [{ schedule_group: null, installment_number: 1, amount: 10, due_date: '2027-01-10', status: 'pendente' }],
});
assert(!ambiguousInsert.ok && ambiguousInsert.message === LEGACY_SHARED_NUMBER_MESSAGE, 'inclusão sem grupo não usa só o número');

const regeneratedReceipts = [
  { schedule_group: 'SIGNAL', installment_number: 0, amount: paidAtAct, due_date: '2026-10-10', status: 'pago', signal_addon_amount: 0 },
  ...balanceCents.map((cents, index) => ({
    schedule_group: 'SIGNAL',
    installment_number: index + 1,
    amount: cents / 100,
    due_date: addMonthsKeepingEndOfMonth('2026-11-10', index),
    status: 'pendente',
    signal_addon_amount: 0,
  })),
  ...fixed.baseAmounts.map((amount, index) => ({
    schedule_group: 'LOT',
    installment_number: index + 1,
    amount,
    due_date: addMonthsKeepingEndOfMonth('2027-01-10', index),
    status: 'pendente',
    signal_addon_amount: 0,
  })),
];
const beforeRegen = JSON.stringify(regeneratedReceipts);
const confirmedSale = {
  payment_type: 'Parcelado',
  installments_count: 122,
  total_value: lotPrice,
  agreed_price: lotPrice,
  signal_contract_value: signalContract,
  down_payment: signalContract,
  signal_paid_at_sale: paidAtAct,
  signal_remaining_value: signalBalance,
  signal_remaining_installments: 0,
  signal_remaining_payment_mode: null,
  installment_definition_mode: 'FIXED_AMOUNT',
  regular_installment_amount: 597,
  has_residual_installment: true,
  residual_installment_amount: 279.99,
  created_at: '2026-12-01',
};
const legacyView = buildLegacyRegularizedSignalContractSchedule({
  sale: confirmedSale,
  receipts: regeneratedReceipts,
});
assert(legacyView != null, 'cronograma confirmado nos recebíveis substitui a contagem zerada');
assert(legacyView?.signalInstallmentCents.join(',') === '66667,66667,66666', 'contrato lista as três parcelas do saldo');
assert(legacyView?.lotInstallmentCents[0] === 59700 && legacyView.lotInstallmentCents.at(-1) === 27999, 'contrato usa 597,00 e o ajuste de 279,99');
const regeneratedHtml = contractHtml(confirmedSale, regeneratedReceipts);
assert(JSON.stringify(regeneratedReceipts) === beforeRegen, 'gerar o contrato não altera os recebíveis');
assert(regeneratedHtml.includes('666,67') && regeneratedHtml.includes('666,66'), 'documento mostra os valores do saldo');
assert(regeneratedHtml.includes('597,00') && regeneratedHtml.includes('279,99'), 'documento mostra a modalidade gravada');
assert(!regeneratedHtml.includes('1 a 0') && !regeneratedHtml.includes('parcelado em 0'), 'documento regenerado não imprime intervalo vazio');
assert(!regeneratedHtml.includes('599,30'), 'documento não troca o valor fixo gravado pela média');

const separateView = buildSeparateSignalContractSchedule({
  sale: { ...confirmedSale, signal_schedule_mode: 'SEPARATE' },
  receipts: regeneratedReceipts,
});
assert(separateView?.signalInstallmentCount === 3, 'cronograma SEPARATE também mostra as três parcelas');
assert(!String(separateView?.clauseText).includes('0 parcelas'), 'cláusula separada não diz zero parcelas');

const staleContract = contractHtml({
  ...confirmedSale,
  signal_remaining_installments: 0,
  finance_receipts: undefined,
}, []);
assert(!staleContract.includes('1 a 0') && !staleContract.includes('parcelado em 0'), 'contrato antigo sem cronograma não inventa 1 a 0');
assert(staleContract.includes('597,00') && staleContract.includes('279,99'), 'sem recebíveis, o contrato usa a modalidade gravada na venda');

const openSignal = resolveRecantoSignalPlan({
  contractValue: signalContract,
  paidAtSale: paidAtAct,
  paymentMode: 'FIRST_INSTALLMENTS',
  remainingInstallments: 0,
  totalInstallments: 122,
});
assert(!buildRecantoSignalClauseText(openSignal, 122).includes('parcelado em 0'), 'cláusula sem quantidade confirmada não diz zero');

const migration = fs.readFileSync(
  path.join(root, 'supabase/migrations/20261217120000_apply_sale_edit_finance_idempotent_schedule_group.sql'),
  'utf8',
);
const groupMigration = fs.readFileSync(
  path.join(root, 'supabase/migrations/20261217180000_apply_sale_edit_finance_distinct_group_numbers.sql'),
  'utf8',
);
for (const message of [
  RECEIPT_FOREIGN_MESSAGE,
  RECEIPT_MISSING_MESSAGE,
  RECEIPT_BOTH_MESSAGE,
  RECEIPT_GROUP_SWAP_MESSAGE,
  RECEIPT_PROTECTED_DELETE_MESSAGE,
  RECEIPT_PROTECTED_UPDATE_MESSAGE,
  RECEIPT_NO_SETTLEMENT_MESSAGE,
  RECEIPT_ALREADY_EXISTS_MESSAGE,
  RECEIPT_UNIDENTIFIED_GROUP_MESSAGE,
]) {
  assert(migration.includes(message), `migration contém: ${message}`);
  assert(groupMigration.includes(message), `migration de grupo contém: ${message}`);
}
assert(groupMigration.includes(LEGACY_SHARED_NUMBER_MESSAGE), 'migration de grupo explica a parcela antiga sem grupo');
assert(!groupMigration.includes('Há parcela de sinal e parcela de lote com o mesmo número. Use o id do recebível ou o grupo.'), 'a inclusão não usa mais a mensagem que confunde sinal e lote');
assert(migration.includes('v_replay'), 'migration reconhece reexecução');
assert(migration.includes('AND sale_id = p_sale_id'), 'exclusão continua restrita à venda');
assert(!migration.includes('DELETE FROM public.finance_receipts WHERE installment_number'), 'exclusão não usa só o número da parcela');

const regeneration = fs.readFileSync(path.join(root, 'lib/contractRegeneration.ts'), 'utf8');
const receiptReads = [...regeneration.matchAll(/from\('finance_receipts'\)([\s\S]{0,220})/g)];
assert(receiptReads.length > 0, 'regeneração lê os recebíveis confirmados');
assert(receiptReads.every((match) => !/\.(update|insert|delete)\(/.test(match[1] || '')), 'regeneração não grava recebíveis');

type FinanceApplyPayloadInserts = FinanceReceiptPayload[];

console.log('RECANTO_SALE_EDIT_FINANCE_IDEMPOTENCY_OK');
