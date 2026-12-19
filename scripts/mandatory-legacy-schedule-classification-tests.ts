/**
 * Classificação geral de parcelas antigas, sem venda ou empresa específica.
 * Executar: npx tsx scripts/mandatory-legacy-schedule-classification-tests.ts
 */
import fs from 'fs';
import path from 'path';
import {
  classifyLegacySchedule,
  LEGACY_CLASSIFICATION_AMBIGUOUS_MESSAGE,
  LEGACY_CLASSIFICATION_GAP_MESSAGE,
  LEGACY_CLASSIFICATION_INCOMPLETE_MESSAGE,
  LEGACY_CLASSIFICATION_LOW_MESSAGE,
  LEGACY_CLASSIFICATION_MANY_LOW_MESSAGE,
  LEGACY_CLASSIFICATION_SAVED_MESSAGE,
  LEGACY_CLASSIFICATION_SIGNAL_REPEATED_MESSAGE,
  legacyClassificationPreviewMessage,
  type LegacyScheduleReceipt,
} from '../lib/finance/legacyScheduleClassification';

let failed = 0;
function assert(condition: unknown, message: string) {
  if (!condition) {
    failed += 1;
    console.error(`FAIL: ${message}`);
  }
}

function row(
  id: string,
  installmentNumber: number,
  amountCents: number,
  scheduleGroup: string | null = null,
  status = 'pendente',
): LegacyScheduleReceipt {
  return { id, installmentNumber, amountCents, scheduleGroup, status };
}

const base = {
  totalCents: 30000,
  downPaymentCents: 5000,
  signalPaidAtSaleCents: 5000,
  signalContractCents: 5000,
};

const integral = classifyLegacySchedule({
  ...base,
  receipts: [
    row('entrada', 0, 5000, null, 'pago'),
    row('l1', 1, 10000),
    row('l2', 2, 10000),
    row('l3', 3, 10000),
  ],
});
assert(integral.status === 'ready', 'sinal integral antigo é identificável');
if (integral.status === 'ready') {
  assert(integral.assignments.find((item) => item.id === 'entrada')?.group === 'SIGNAL', 'entrada continua sinal');
  assert(integral.assignments.filter((item) => item.group === 'LOT').length === 3, 'três parcelas do lote');
  assert(new Set(integral.assignments.map((item) => item.id)).size === 4, 'cada parcela entra uma vez');
}

const threeSignal = classifyLegacySchedule({
  ...base,
  receipts: [
    row('s1', 1, 1667, 'SIGNAL'),
    row('s2', 2, 1667, 'SIGNAL'),
    row('s3', 3, 1666, 'SIGNAL'),
    row('l1', 1, 10000, 'LOT'),
    row('l2', 2, 10000, 'LOT'),
    row('l3', 3, 10000, 'LOT'),
  ],
});
assert(threeSignal.status === 'none', 'sinal parcelado já identificado não é reclassificado');

const sameNumber = classifyLegacySchedule({
  totalCents: 30000,
  downPaymentCents: 10000,
  signalPaidAtSaleCents: 10000,
  signalContractCents: 10000,
  receipts: [
    row('sinal', 1, 10000),
    row('lote', 1, 5000),
    row('lote2', 2, 25000),
  ],
});
assert(sameNumber.status === 'ready', 'número coincidente é separado quando o valor do sinal é único');
if (sameNumber.status === 'ready') {
  assert(sameNumber.assignments.find((item) => item.id === 'sinal')?.group === 'SIGNAL', 'valor do sinal fica no sinal');
  assert(sameNumber.assignments.find((item) => item.id === 'lote')?.group === 'LOT', 'parcela de mesmo número fica no lote');
}

const ungrouped = classifyLegacySchedule({
  totalCents: 30000,
  downPaymentCents: 0,
  signalPaidAtSaleCents: null,
  signalContractCents: null,
  receipts: [row('a', 1, 10000), row('b', 2, 10000), row('c', 3, 10000)],
});
assert(ungrouped.status === 'ready', 'cronograma antigo sem grupo fecha com o valor do lote');

const gap = classifyLegacySchedule({
  ...base,
  receipts: [row('b', 2, 10000), row('c', 3, 10000)],
});
assert(gap.status === 'blocked' && gap.message === LEGACY_CLASSIFICATION_GAP_MESSAGE, 'número ausente bloqueia sem completar a parcela');

const paid = classifyLegacySchedule({
  ...base,
  receipts: [
    row('entrada', 0, 5000, null, 'pago'),
    row('l1', 1, 10000, null, 'pago'),
    row('l2', 2, 10000, null, 'pendente'),
    row('l3', 3, 10000, null, 'pendente'),
  ],
});
assert(paid.status === 'ready', 'pagamento manual permanece na mesma parcela');
if (paid.status === 'ready') {
  assert(paid.assignments.every((item) => item.group === 'SIGNAL' || item.group === 'LOT'), 'a identificação só escolhe sinal ou lote');
}

const reversed = classifyLegacySchedule({
  ...base,
  receipts: [
    row('entrada', 0, 5000, null, 'pendente'),
    row('l1', 1, 10000, null, 'pendente'),
    row('l2', 2, 10000),
    row('l3', 3, 10000),
  ],
});
assert(reversed.status === 'ready', 'parcela estornada e ainda existente permanece no cronograma');
if (reversed.status === 'ready') {
  assert(reversed.assignments.some((item) => item.id === 'l1' && item.group === 'LOT'), 'o estorno não exclui a parcela');
}

const ambiguous = classifyLegacySchedule({
  totalCents: 30000,
  downPaymentCents: 10000,
  signalPaidAtSaleCents: 10000,
  signalContractCents: 10000,
  receipts: [
    row('a', 1, 4000),
    row('b', 1, 6000),
    row('c', 2, 20000),
  ],
});
assert(
  ambiguous.status === 'blocked' && ambiguous.message === LEGACY_CLASSIFICATION_AMBIGUOUS_MESSAGE,
  'número repetido sem o valor do sinal permanece bloqueado',
);

const repeatedSignal = classifyLegacySchedule({
  totalCents: 30000,
  downPaymentCents: 10000,
  signalPaidAtSaleCents: 10000,
  signalContractCents: 10000,
  receipts: [row('a', 1, 10000), row('b', 2, 10000), row('c', 3, 5000)],
});
assert(
  repeatedSignal.status === 'blocked' && repeatedSignal.message === LEGACY_CLASSIFICATION_SIGNAL_REPEATED_MESSAGE,
  'valor do sinal repetido em várias parcelas bloqueia',
);

const residual = classifyLegacySchedule({
  totalCents: 30000,
  downPaymentCents: 0,
  signalPaidAtSaleCents: null,
  signalContractCents: null,
  receipts: [
    row('l1', 1, 14900, 'LOT'),
    row('l2', 2, 14900, 'LOT'),
    row('ajuste', 3, 200),
  ],
});
assert(residual.status === 'ready', 'parcela final de ajuste completa o lote');
if (residual.status === 'ready') {
  assert(residual.assignments.length === 1 && residual.assignments[0]?.group === 'LOT', 'só a parcela sem grupo é identificada');
}

const byCount = classifyLegacySchedule({
  totalCents: 12000,
  downPaymentCents: 0,
  signalPaidAtSaleCents: null,
  signalContractCents: null,
  receipts: [row('a', 1, 4000), row('b', 2, 4000), row('c', 3, 4000)],
});
assert(byCount.status === 'ready', 'modalidade por quantidade fecha pela soma');

const fixed = classifyLegacySchedule({
  totalCents: 10000,
  downPaymentCents: 0,
  signalPaidAtSaleCents: null,
  signalContractCents: null,
  receipts: [row('a', 1, 3334), row('b', 2, 3333), row('c', 3, 3333)],
});
assert(fixed.status === 'ready', 'modalidade de valor fixo aceita o ajuste da última parcela');

const classic = classifyLegacySchedule({
  totalCents: 30000,
  downPaymentCents: 5000,
  signalPaidAtSaleCents: null,
  signalContractCents: null,
  receipts: [row('entrada', -1, 5000, null, 'pago'), row('a', 1, 12500), row('b', 2, 12500)],
});
assert(classic.status === 'ready', 'sinal que abate o lote fica fora da soma das mensais');
if (classic.status === 'ready') {
  assert(classic.assignments.find((item) => item.id === 'entrada')?.group === 'SIGNAL', 'reserva antiga vira sinal');
}

const otherCompany = classifyLegacySchedule({
  totalCents: 99999,
  downPaymentCents: 5000,
  signalPaidAtSaleCents: 5000,
  signalContractCents: 5000,
  receipts: [
    row('entrada', 0, 5000),
    row('l1', 1, 10000),
    row('l2', 2, 10000),
    row('l3', 3, 10000),
  ],
});
assert(otherCompany.status === 'blocked', 'o valor de outra empresa não classifica este cronograma');

const low = classifyLegacySchedule({
  ...base,
  receipts: [row('entrada', 0, 1000), row('a', 1, 10000), row('b', 2, 10000), row('c', 3, 10000)],
});
assert(low.status === 'blocked' && low.message === LEGACY_CLASSIFICATION_LOW_MESSAGE, 'entrada diferente do sinal bloqueia');

const manyLow = classifyLegacySchedule({
  ...base,
  receipts: [row('a', 0, 2500), row('b', -1, 2500), row('c', 1, 30000)],
});
assert(manyLow.status === 'blocked' && manyLow.message === LEGACY_CLASSIFICATION_MANY_LOW_MESSAGE, 'duas entradas antigas bloqueiam');

const signedUntouched = classifyLegacySchedule({
  ...base,
  receipts: [row('a', 1, 30000, 'LOT', 'pago')],
});
assert(signedUntouched.status === 'none', 'cronograma já identificado de contrato assinado não é refeito');

if (integral.status === 'ready') {
  const preview = legacyClassificationPreviewMessage(integral);
  assert(preview.includes('sem mudar valores'), 'a prévia explica que os valores permanecem');
  assert(preview.includes('Nenhuma parcela será excluída'), 'a prévia informa que nada será excluído');
  assert(!preview.includes('schedule_group') && !preview.includes('receipt'), 'a prévia não usa termo técnico');
  const applied = integral.assignments.reduce<LegacyScheduleReceipt[]>((rows, assignment) => {
    const current = rows.find((item) => item.id === assignment.id);
    if (current) current.scheduleGroup = assignment.group;
    return rows;
  }, [
    row('entrada', 0, 5000, null, 'pago'),
    row('l1', 1, 10000),
    row('l2', 2, 10000),
    row('l3', 3, 10000),
  ]);
  const again = classifyLegacySchedule({ ...base, receipts: applied });
  assert(again.status === 'none', 'salvar de novo não reclassifica');
}

const migration = fs.readFileSync(
  path.join(process.cwd(), 'supabase/migrations/20261217180000_apply_sale_edit_finance_distinct_group_numbers.sql'),
  'utf8',
);
for (const message of [
  LEGACY_CLASSIFICATION_INCOMPLETE_MESSAGE,
  LEGACY_CLASSIFICATION_GAP_MESSAGE,
  LEGACY_CLASSIFICATION_AMBIGUOUS_MESSAGE,
  LEGACY_CLASSIFICATION_SIGNAL_REPEATED_MESSAGE,
  LEGACY_CLASSIFICATION_LOW_MESSAGE,
  LEGACY_CLASSIFICATION_MANY_LOW_MESSAGE,
  LEGACY_CLASSIFICATION_SAVED_MESSAGE,
]) {
  assert(migration.includes(message), `função publicada em Develop precisa da orientação: ${message.slice(0, 24)}`);
}
assert(migration.includes('legacy_schedule_classification'), 'a função do banco prova a mesma identificação');
assert(migration.includes('Identificação das parcelas antigas'), 'a auditoria registra que só a identificação foi gravada');
assert(!LEGACY_CLASSIFICATION_SAVED_MESSAGE.includes('schedule_group'), 'a mensagem salva não usa termo técnico');

if (failed > 0) {
  console.error(`LEGACY_SCHEDULE_CLASSIFICATION_FAIL ${failed}`);
  process.exit(1);
}
console.log('LEGACY_SCHEDULE_CLASSIFICATION_OK');
