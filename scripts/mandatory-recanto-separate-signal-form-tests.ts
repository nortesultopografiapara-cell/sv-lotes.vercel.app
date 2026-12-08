/**
 * Prévia do sinal separado no formulário. Sem banco, sem boleto e sem venda.
 * npx tsx scripts/mandatory-recanto-separate-signal-form-tests.ts
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  applySignalAddonToInstallmentAmounts,
  resolveRecantoSignalPlan,
} from '../lib/recantoSignalRemaining';
import {
  buildRecantoSeparateSignalPreview,
  canOfferRecantoSeparateSignal,
  describeCentsInstallments,
  readPersistedSeparateSignalForm,
  separateLotDueConflictMessage,
  separateLotStartIsCalculated,
  RECANTO_SEPARATE_SIGNAL_ENABLED,
  RECANTO_SEPARATE_SIGNAL_PREPARATION_MESSAGE,
  validateRecantoSaleSignalOnSubmit,
  type RecantoSeparateSignalFormInput,
} from '../lib/recantoSeparateSignalForm';
import type { RecantoLotStartMode } from '../lib/recantoBrokerageInstallments';
import { planRecantoSeparateSignalPersistence } from '../lib/recantoSeparateSignalPersistence';
import { buildSeparateSignalContractSchedule } from '../lib/recantoSeparateSignalContract';

function assert(condition: unknown, message: string) {
  if (!condition) throw new Error(message);
}

function example(
  overrides: Partial<RecantoSeparateSignalFormInput> = {},
): RecantoSeparateSignalFormInput {
  return {
    contractModel: 'RECANTO_PRIMAVERA',
    enabled: true,
    selected: true,
    installmentSale: true,
    lotPrice: 70933.85,
    signalContract: 3500,
    paidAtAct: 1000,
    signalInstallmentCount: 5,
    actDate: '2026-01-10',
    signalFirstDueDate: '2026-02-10',
    lotInstallmentCount: 10,
    lotStartMode: 'AFTER_BROKERAGE',
    lotSpecificStartDate: '2026-08-15',
    holdLotChargesUntilSignalSettled: false,
    ...overrides,
  };
}

function preview(overrides: Partial<RecantoSeparateSignalFormInput> = {}) {
  return buildRecantoSeparateSignalPreview(example(overrides));
}

function main() {
  assert(RECANTO_SEPARATE_SIGNAL_ENABLED === false, '1. flag desligada');
  const off = preview({ enabled: false, selected: true });
  assert(off.offered === false && off.active === false, '1. Recanto desligado não oferece');
  assert(off.confirmBlocked === false && off.schedule === null, '1. Recanto desligado confirma o fluxo antigo');
  assert(
    canOfferRecantoSeparateSignal({ contractModel: 'RECANTO_PRIMAVERA' }) === false,
    '1. omissão do interruptor permanece desligada',
  );

  const on = preview();
  assert(on.offered && on.active && on.schedule, '2. Recanto habilitado calcula a prévia');
  assert(on.error === null, '2. exemplo comercial sem erro');

  for (const model of ['PADRAO', 'MUNDO_NOVO', 'MENESES', 'ARAGUAIA', 'SV_LOTES_2']) {
    const other = preview({ contractModel: model, enabled: true, selected: true });
    assert(other.offered === false && other.confirmBlocked === false, `3. ${model} sem a opção`);
  }

  const paid = preview({ paidAtAct: 3500, signalInstallmentCount: 9 });
  assert(paid.schedule?.paidAtActCents === 350_000, '4. sinal integral no ato');
  assert(paid.schedule?.brokerageBalanceCents === 0, '4. sem saldo');
  assert(
    paid.schedule?.brokerageLines.every((line) => line.kind === 'INITIAL_PAYMENT'),
    '4. sem parcelas futuras',
  );
  assert(paid.schedule?.lotPriceCents === 7_093_385, '4. lote preservado');

  const partial = on.schedule!;
  assert(partial.brokerageBalanceCents === 250_000, '5. restante 2500');
  assert(partial.paidAtActCents === 100_000, '5. pago no ato 1000');
  const pending = partial.brokerageLines.filter((line) => line.kind === 'INSTALLMENT');
  assert(pending.length === 5 && pending.every((line) => line.amountCents === 50_000), '5. cinco de 500');
  assert(
    describeCentsInstallments(pending.map((line) => line.amountCents)).startsWith('5 ×'),
    '5. frase do parcelamento',
  );

  const noneAtAct = preview({ paidAtAct: 0, signalInstallmentCount: 5, actDate: '' });
  const open = noneAtAct.schedule?.brokerageLines ?? [];
  assert(open.length === 5 && open.every((line) => line.amountCents === 70_000), '6. sinal sem pagamento no ato');
  assert(open[0]?.dueDate === '2026-02-10', '6. primeiro vencimento');

  const cents = preview({
    signalContract: 10,
    paidAtAct: 0,
    signalInstallmentCount: 3,
    actDate: '',
  });
  const split = (cents.schedule?.brokerageLines ?? []).map((line) => line.amountCents);
  assert(split.join(',') === '333,333,334', '7. ajuste de centavos na última');
  assert(describeCentsInstallments(split).includes('última'), '7. frase do ajuste');

  const four = preview({ signalInstallmentCount: 4 });
  const fourAmounts = (four.schedule?.brokerageLines ?? [])
    .filter((line) => line.kind === 'INSTALLMENT')
    .map((line) => line.amountCents);
  assert(fourAmounts.length === 4 && fourAmounts.join(',') !== '50000,50000,50000,50000,50000', '8. quantidade altera as parcelas');
  assert(fourAmounts.reduce((sum, amount) => sum + amount, 0) === 250_000, '8. saldo preservado');

  const later = preview({ signalFirstDueDate: '2026-03-31', lotStartMode: 'SIMULTANEOUS' });
  const laterPending = (later.schedule?.brokerageLines ?? []).filter((line) => line.kind === 'INSTALLMENT');
  assert(laterPending[0]?.dueDate === '2026-03-31', '9. vencimento alterado');
  assert(laterPending[1]?.dueDate === '2026-04-30', '9. fim de mês');
  assert(later.schedule?.lotFirstDueDate === '2026-03-31', '9. lote simultâneo');
  const specific = preview({ lotStartMode: 'SPECIFIC_DATE' satisfies RecantoLotStartMode });
  assert(specific.schedule?.lotFirstDueDate === '2026-08-15', '9. data específica');
  assert(on.schedule?.lotFirstDueDate === '2026-07-10', '9. lote após o sinal');

  assert(partial.financialTotalCents === 7_443_385, '10. total 74433,85');
  assert(partial.financialTotalCents === partial.lotPriceCents + partial.brokerageTotalCents, '10. lote mais sinal');
  assert(
    partial.lotLines.reduce((sum, line) => sum + line.amountCents, 0) === partial.lotPriceCents,
    '10. parcelas do lote somam o preço do lote',
  );
  assert(partial.lotPriceCents === 7_093_385, '10. preço do lote não reduz');
  const held = preview({ holdLotChargesUntilSignalSettled: true });
  assert(held.schedule?.holdLotChargesUntilBrokerageSettled === true, '10. retenção só marcada');
  assert(held.schedule?.lotLines.length === partial.lotLines.length, '10. retenção não remove o lote');

  const idle = preview({ selected: false });
  assert(idle.active === false && idle.confirmBlocked === false && idle.schedule === null, '11. desmarcado não troca o fluxo');
  const cash = preview({ installmentSale: false });
  assert(cash.confirmBlocked === false, '11. venda à vista não bloqueia');
  const legacy = resolveRecantoSignalPlan({
    contractValue: 3500,
    paidAtSale: 1000,
    paymentMode: 'FIRST_INSTALLMENTS',
    remainingInstallments: 5,
    totalInstallments: 10,
  });
  const legacyLines = applySignalAddonToInstallmentAmounts([7093.38, 7093.39], legacy);
  assert((legacyLines[0]?.signalAddonAmount ?? 0) > 0, '11. sinal embutido antigo continua somando na parcela');

  assert(on.confirmBlocked === true, '12. modalidade nova não confirma');
  const authorized = preview({ writeEnabled: true });
  assert(authorized.confirmBlocked === false, '12. servidor pode liberar a confirmação');
  assert(on.confirmBlockMessage === RECANTO_SEPARATE_SIGNAL_PREPARATION_MESSAGE, '12. mensagem de preparação');
  const invalid = preview({ signalFirstDueDate: '' });
  assert(invalid.confirmBlocked && invalid.schedule === null, '12. prévia inválida também não confirma');
  assert(!String(invalid.error).toLowerCase().includes('corretagem'), '12. erro na tela diz sinal');
  assert(String(invalid.confirmBlockMessage).includes('preparação'), '12. preparação permanece na mensagem');

  const modal = readFileSync(
    resolve('components/map/CustomerLotFormModal.tsx'),
    'utf8',
  );
  const confirmStart = modal.indexOf('await onConfirm({');
  const confirmEnd = modal.indexOf('setSubmitting(false);', confirmStart);
  const payload = modal.slice(confirmStart, confirmEnd);
  assert(confirmStart > 0 && payload.includes('...formData'), '12. payload antigo preservado');
  assert(payload.includes('separateSignalWriteEnabled && separateSignalPreview.active'), '12. payload novo só com liberação');
  assert(modal.includes('separateSignalWriteEnabled = false'), '12. cliente não liga a gravação');
  assert(modal.includes('if (separateSignalPreview.confirmBlocked)'), '12. submit interrompido');
  assert(modal.includes('Parcelar sinal separadamente das parcelas do lote'), '2. rótulo da opção');
  assert(modal.includes('preview.confirmBlocked'), '12. aviso distingue simulação e gravação');
  assert(modal.includes('RECANTO_SEPARATE_SIGNAL_PERSIST_WARNING'), '12. confirmação avisa persistência dos vencimentos');
  assert(modal.includes('RECANTO_SEPARATE_SIGNAL_SIMULATION_LABEL'), '12. simulação continua quando a gravação está bloqueada');
  const embeddedAlert = validateRecantoSaleSignalOnSubmit({
    separateActive: false,
    separateInstallmentCount: 5,
    contractValue: 3500,
    paidAtSale: 1000,
    embeddedPaymentMode: 'FIRST_INSTALLMENTS',
    embeddedRemainingInstallments: null,
    totalInstallments: 120,
  });
  assert(
    embeddedAlert.valid === false
      && embeddedAlert.message === 'Informe a quantidade de parcelas para cobrar o restante do sinal.',
    '13. modalidade antiga continua exigindo a quantidade embutida',
  );
  const separateSubmit = validateRecantoSaleSignalOnSubmit({
    separateActive: true,
    separateInstallmentCount: 5,
    contractValue: 3500,
    paidAtSale: 1000,
    embeddedPaymentMode: 'FIRST_INSTALLMENTS',
    embeddedRemainingInstallments: null,
    totalInstallments: 120,
  });
  assert(separateSubmit.valid === true, '13. cinco parcelas do sinal separado passam na confirmação');
  const homolog = preview({
    writeEnabled: true,
    lotPrice: 70753.29,
    signalContract: 3500,
    paidAtAct: 1000,
    signalInstallmentCount: 5,
    actDate: '2026-11-06',
    signalFirstDueDate: '2026-12-06',
    lotInstallmentCount: 120,
    lotStartMode: 'AFTER_BROKERAGE',
  });
  const homologSignal = (homolog.schedule?.brokerageLines ?? []).filter((line) => line.kind === 'INSTALLMENT');
  assert(homologSignal.length === 5 && homologSignal.every((line) => line.amountCents === 50_000), '13. saldo em cinco de 500');
  assert(homolog.schedule?.lotLines.length === 120, '13. lote em 120 parcelas');
  assert(homolog.schedule?.lotPriceCents === 7_075_329, '13. preço do lote preservado');
  assert(
    modal.includes('validateRecantoSaleSignalOnSubmit')
      && modal.includes('separateInstallmentCount: Number(separateSignalInstallmentCount)'),
    '13. confirmação usa a quantidade do sinal separado',
  );

  const ana = readPersistedSeparateSignalForm({
    sale: {
      signal_schedule_mode: 'SEPARATE',
      signal_installment_count: 4,
      signal_first_due_date: '2026-11-20',
      lot_schedule_start_mode: 'AFTER_SIGNAL',
      lot_schedule_first_due_date: '2027-03-20',
      hold_lot_charges_until_signal_settled: null,
    },
  });
  assert(ana?.signal_installment_count === '4', 'edição recupera as 4 parcelas do sinal');
  assert(ana?.signal_first_due_date === '2026-11-20', 'edição recupera o primeiro vencimento');
  assert(ana?.lot_schedule_start_mode === 'AFTER_BROKERAGE', 'edição traduz o início do lote');
  assert(ana?.hold_lot_charges_until_signal_settled === false, 'retenção nula não é marcada');
  assert(ana?.lot_schedule_first_due_date === '2027-03-20', 'edição recupera o início do lote');
  const anaPreview = preview({
    lotPrice: 70340.32,
    signalContract: 3500,
    paidAtAct: 1500,
    signalInstallmentCount: 4,
    actDate: '2026-11-10',
    signalFirstDueDate: '2026-11-20',
    lotInstallmentCount: 120,
    lotStartMode: 'AFTER_BROKERAGE',
  });
  const anaSignal = (anaPreview.schedule?.brokerageLines ?? []).filter((line) => line.kind === 'INSTALLMENT');
  assert(anaSignal.length === 4 && anaSignal.every((line) => line.amountCents === 50_000), 'saldo de 2.000 em quatro de 500');
  assert(anaPreview.schedule?.lotLines.length === 120, 'lote permanece em 120 parcelas');

  const fromReceipts = readPersistedSeparateSignalForm({
    sale: { signal_schedule_mode: 'SEPARATE' },
    receipts: [
      { schedule_group: 'SIGNAL', installment_number: 1, amount: 500, due_date: '2026-11-20', status: 'pendente' },
      { schedule_group: 'SIGNAL', installment_number: 2, amount: 500, due_date: '2026-12-20', status: 'pendente' },
      { schedule_group: 'LOT', installment_number: 1, amount: 586.17, due_date: '2027-03-20', status: 'pendente' },
    ],
  });
  assert(fromReceipts?.signal_installment_count === '2', 'parcelas iguais do sinal completam a quantidade');
  assert(fromReceipts?.signal_first_due_date === '2026-11-20', 'vencimento vem do recebível');
  assert(fromReceipts?.lot_schedule_start_mode === '', 'início do lote não é inventado');

  const inconsistent = readPersistedSeparateSignalForm({
    sale: { signal_schedule_mode: 'SEPARATE', hold_lot_charges_until_signal_settled: true },
    receipts: [
      { schedule_group: 'SIGNAL', installment_number: 1, amount: 500, due_date: '2026-11-20', status: 'pendente' },
      { schedule_group: 'SIGNAL', installment_number: 2, amount: 400, due_date: '2026-12-20', status: 'pendente' },
    ],
  });
  assert(inconsistent?.signal_installment_count === '', 'valores divergentes não viram uma parcela única');
  assert(inconsistent?.hold_lot_charges_until_signal_settled === true, 'retenção gravada continua marcada');
  assert(readPersistedSeparateSignalForm({ sale: { signal_schedule_mode: null } }) === null, 'LEGACY não vira SEPARATE');
  const missingStart = preview({ lotStartMode: '' });
  assert(missingStart.schedule === null && Boolean(missingStart.error), 'sem início do lote não há cronograma inventado');

  const editLoader = readFileSync(resolve(process.cwd(), 'lib/saleEdit.ts'), 'utf8');
  const editUpdateAt = editLoader.indexOf('export async function updateSaleFromEdit');
  assert(
    editLoader.slice(0, editUpdateAt).includes('readPersistedSeparateSignalForm('),
    'a edição consulta o sinal separado gravado',
  );
  assert(
    !editLoader.slice(editUpdateAt).includes('readPersistedSeparateSignalForm('),
    'abrir a edição não grava o cronograma',
  );

  assert(modal.includes('enabled: isEditMode || separateSignalEnabled'), 'a edição oferece o parcelamento e a venda nova segue o interruptor');
  assert(!modal.includes('RECANTO_SEPARATE_SIGNAL_ENABLED = true'), '1. modal não liga a flag');

  const ivanilde = preview({
    writeEnabled: true,
    lotPrice: 33960,
    signalContract: 1750,
    paidAtAct: 800,
    signalInstallmentCount: 1,
    actDate: '2026-10-31',
    signalFirstDueDate: '2026-11-30',
    lotInstallmentCount: 120,
    lotStartMode: 'AFTER_BROKERAGE',
    lotSpecificStartDate: '2026-12-15',
  });
  const ivanildeSchedule = ivanilde.schedule;
  const ivanildeSignal = (ivanildeSchedule?.brokerageLines ?? []).filter((line) => line.kind === 'INSTALLMENT');
  assert(ivanildeSignal.length === 1 && ivanildeSignal[0]?.amountCents === 95_000, 'caso simulado: saldo de 950');
  assert(ivanildeSignal[0]?.dueDate === '2026-11-30', 'caso simulado: parcela do sinal em 30/11/2026');
  assert(
    ivanildeSchedule?.brokerageLines.find((line) => line.kind === 'INITIAL_PAYMENT')?.dueDate === '2026-10-31',
    'caso simulado: pagamento no ato em 31/10/2026',
  );
  assert(ivanildeSchedule?.lotFirstDueDate === '2026-12-30', 'caso simulado: lote calculado em 30/12/2026');
  assert(ivanildeSchedule?.lotLines.length === 120, 'caso simulado: 120 parcelas do lote');
  assert(ivanildeSchedule?.lotLines.every((line) => line.amountCents === 28_300) === true, 'caso simulado: parcelas de 283');
  assert(ivanildeSchedule?.lotLines[119]?.dueDate === '2036-11-30', 'caso simulado: última parcela em 30/11/2036');
  assert(ivanildeSchedule?.financialTotalCents === 3_571_000, 'caso simulado: total 35710');
  const ivanildeConflict = separateLotDueConflictMessage({
    lotStartMode: 'AFTER_BROKERAGE',
    typedLotDueDate: '2026-12-15',
    calculatedLotDueDate: ivanildeSchedule?.lotFirstDueDate,
  });
  assert(Boolean(ivanildeConflict?.includes('15/12/2026') && ivanildeConflict.includes('30/12/2026')), 'caso simulado: divergência explicada');
  assert(ivanilde.confirmBlocked === false, 'caso simulado: a prévia continua calculada');
  assert(
    separateLotDueConflictMessage({
      lotStartMode: 'AFTER_BROKERAGE',
      typedLotDueDate: '',
      calculatedLotDueDate: '2026-12-30',
    }) === null,
    'sem data digitada não há divergência',
  );
  assert(
    separateLotDueConflictMessage({
      lotStartMode: 'AFTER_BROKERAGE',
      typedLotDueDate: '2026-12-30',
      calculatedLotDueDate: '2026-12-30',
    }) === null,
    'data igual ao cálculo não bloqueia',
  );

  const several = preview({
    signalInstallmentCount: 3,
    signalFirstDueDate: '2026-11-30',
    actDate: '2026-10-31',
    lotStartMode: 'AFTER_BROKERAGE',
    lotSpecificStartDate: '',
  });
  const severalSignal = (several.schedule?.brokerageLines ?? []).filter((line) => line.kind === 'INSTALLMENT');
  assert(severalSignal.map((line) => line.dueDate).join(',') === '2026-11-30,2026-12-30,2027-01-30', 'várias parcelas do sinal');
  assert(several.schedule?.lotFirstDueDate === '2027-02-28', 'lote após a última parcela do sinal');

  const simultaneous = preview({
    lotPrice: 33960,
    signalContract: 1750,
    paidAtAct: 800,
    signalInstallmentCount: 1,
    actDate: '2026-10-31',
    signalFirstDueDate: '2026-11-30',
    lotInstallmentCount: 120,
    lotStartMode: 'SIMULTANEOUS',
    lotSpecificStartDate: '2026-12-15',
  });
  assert(simultaneous.schedule?.lotFirstDueDate === '2026-11-30', 'simultâneo usa o primeiro vencimento do sinal');
  assert(
    Boolean(separateLotDueConflictMessage({
      lotStartMode: 'SIMULTANEOUS',
      typedLotDueDate: '2026-12-15',
      calculatedLotDueDate: simultaneous.schedule?.lotFirstDueDate,
    })?.includes('30/11/2026')),
    'simultâneo também aponta a data divergente',
  );

  const chosenStart = preview({
    writeEnabled: true,
    lotPrice: 33960,
    signalContract: 1750,
    paidAtAct: 800,
    signalInstallmentCount: 1,
    actDate: '2026-10-31',
    signalFirstDueDate: '2026-11-30',
    lotInstallmentCount: 120,
    lotStartMode: 'SPECIFIC_DATE',
    lotSpecificStartDate: '2026-12-15',
  });
  assert(chosenStart.schedule?.lotFirstDueDate === '2026-12-15', 'data específica usa a data escolhida');
  assert(chosenStart.schedule?.lotLines[119]?.dueDate === '2036-11-15', 'data específica percorre as 120 parcelas');
  assert(!separateLotStartIsCalculated('SPECIFIC_DATE'), 'data específica permanece editável');
  assert(
    separateLotDueConflictMessage({
      lotStartMode: 'SPECIFIC_DATE',
      typedLotDueDate: '2026-12-15',
      calculatedLotDueDate: '2026-12-30',
    }) === null,
    'data específica não é tratada como divergência do cálculo',
  );

  const monthEnd = preview({
    signalInstallmentCount: 1,
    signalFirstDueDate: '2026-01-31',
    actDate: '2026-01-15',
    lotStartMode: 'AFTER_BROKERAGE',
    lotSpecificStartDate: '',
  });
  assert(monthEnd.schedule?.lotFirstDueDate === '2026-02-28', 'fim de mês recua fevereiro');
  const yearTurn = preview({
    signalInstallmentCount: 1,
    signalFirstDueDate: '2026-12-31',
    actDate: '2026-12-10',
    lotStartMode: 'AFTER_BROKERAGE',
    lotSpecificStartDate: '',
  });
  assert(yearTurn.schedule?.lotFirstDueDate === '2027-01-31', 'virada de ano preserva o dia');

  const persistedPlan = planRecantoSeparateSignalPersistence({
    featureEnabled: true,
    contractModel: 'RECANTO_PRIMAVERA',
    saleId: 'pending-sale',
    tenantId: 'company',
    companyId: 'company',
    customerId: 'customer',
    lotPrice: 33960,
    signalContract: 1750,
    paidAtAct: 800,
    signalInstallmentCount: 1,
    actDate: '2026-10-31',
    signalFirstDueDate: '2026-11-30',
    lotInstallmentCount: 120,
    lotStartMode: 'AFTER_BROKERAGE',
    lotSpecificStartDate: '2026-12-15',
    holdLotChargesUntilSignalSettled: false,
  });
  assert(
    persistedPlan.receipts.filter((row) => row.scheduleGroup === 'LOT').map((row) => row.dueDate).join(',')
      === ivanildeSchedule?.lotLines.map((line) => line.dueDate).join(','),
    'recebíveis do lote repetem a simulação',
  );
  assert(
    persistedPlan.receipts.filter((row) => row.scheduleGroup === 'SIGNAL').map((row) => row.dueDate).join(',')
      === ivanildeSchedule?.brokerageLines.map((line) => line.dueDate).join(','),
    'recebíveis do sinal repetem a simulação',
  );
  const contract = buildSeparateSignalContractSchedule({
    sale: { signal_schedule_mode: 'SEPARATE', signal_contract_value: 1750, signal_paid_at_sale: 800 },
    receipts: persistedPlan.receipts.map((row) => ({
      schedule_group: row.scheduleGroup,
      installment_number: row.installmentNumber,
      amount: row.amountCents / 100,
      due_date: row.dueDate,
      status: row.status,
    })),
  });
  assert(contract?.lotDueDates[0] === '2026-12-30', 'contrato usa o início do recebível');
  assert(contract?.lotDueDates[119] === '2036-11-30', 'contrato usa o último recebível');
  assert(contract?.signalDueDates[0] === '2026-11-30', 'contrato usa o vencimento do sinal');

  const reopened = readPersistedSeparateSignalForm({
    sale: {
      signal_schedule_mode: 'SEPARATE',
      signal_installment_count: 1,
      signal_first_due_date: '2026-11-30',
      lot_schedule_start_mode: 'AFTER_SIGNAL',
      lot_schedule_first_due_date: '2026-12-30',
      hold_lot_charges_until_signal_settled: false,
    },
  });
  assert(reopened?.lot_schedule_start_mode === 'AFTER_BROKERAGE', 'reabertura mantém o modo calculado');
  assert(reopened?.lot_schedule_first_due_date === '2026-12-30', 'reabertura mantém o início gravado');
  assert(
    separateLotDueConflictMessage({
      lotStartMode: reopened?.lot_schedule_start_mode || '',
      typedLotDueDate: reopened?.lot_schedule_first_due_date,
      calculatedLotDueDate: '2026-12-30',
    }) === null,
    'reabertura sem data diferente não altera a configuração',
  );
  assert(separateLotDueConflictMessage({ lotStartMode: '', typedLotDueDate: '2026-12-15', calculatedLotDueDate: '2026-12-30' }) === null, 'LEGACY não entra na regra do sinal separado');

  const confirmAt = modal.indexOf('await onConfirm({');
  assert(!modal.includes('if (separateLotConflict)'), 'a data antiga não bloqueia o modo calculado');
  assert(modal.includes('lotFirstDueToSave'), 'o início calculado é a data gravada');
  assert(modal.indexOf('lotFirstDueToSave') < confirmAt, 'a data calculada entra antes da gravação');
  assert(modal.includes('Início calculado das parcelas do lote'), 'início calculado deixa de parecer editável');
  assert(modal.includes('Em data específica'), 'a data digitada continua disponível na opção explícita');
  assert(modal.includes('Vencimento 1ª Parcela *'), 'LEGACY conserva o vencimento da primeira parcela');
  assert(!editLoader.slice(editUpdateAt).includes('separateLotDueConflictMessage('), 'visualizar a simulação não grava');

  console.log('mandatory-recanto-separate-signal-form: ok');
}

main();
