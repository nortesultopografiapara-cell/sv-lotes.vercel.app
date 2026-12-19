/**
 * Identificação de parcelas antigas sem grupo.
 * Só classifica quando o valor e a numeração fecham de um único jeito.
 * Não altera valor, vencimento, pagamento, boleto nem contrato.
 */

export const LEGACY_CLASSIFICATION_INCOMPLETE_MESSAGE =
  'As parcelas antigas não fecham com o valor do lote. Nada foi alterado. Confira se alguma parcela foi excluída ou se o valor da venda está diferente do cronograma.';
export const LEGACY_CLASSIFICATION_GAP_MESSAGE =
  'Falta um número no cronograma antigo. Nada foi alterado. A identificação automática não completa parcela ausente.';
export const LEGACY_CLASSIFICATION_AMBIGUOUS_MESSAGE =
  'Há parcelas antigas com o mesmo número e não dá para distinguir o sinal do lote. Nada foi alterado.';
export const LEGACY_CLASSIFICATION_SIGNAL_REPEATED_MESSAGE =
  'O valor do sinal aparece em mais de uma parcela antiga. Nada foi alterado.';
export const LEGACY_CLASSIFICATION_LOW_MESSAGE =
  'A parcela anterior às mensais não corresponde ao valor do sinal informado na venda. Nada foi alterado.';
export const LEGACY_CLASSIFICATION_MANY_LOW_MESSAGE =
  'Há mais de uma parcela antiga anterior às parcelas mensais. Nada foi alterado.';
export const LEGACY_CLASSIFICATION_SIGNAL_SLOT_MESSAGE =
  'Já existe uma parcela de sinal nessa posição. Nada foi alterado.';
export const LEGACY_CLASSIFICATION_MISMATCH_MESSAGE =
  'A identificação enviada não confere com as parcelas desta venda. Nada foi alterado.';
export const LEGACY_CLASSIFICATION_SAVED_MESSAGE =
  'Parcelas antigas identificadas. Valores, vencimentos, pagamentos e boletos permanecem. O contrato não foi regenerado. Salve novamente para corrigir o sinal ou o parcelamento.';

export type LegacyAssignment = {
  id: string;
  group: 'SIGNAL' | 'LOT';
};

export type LegacyScheduleReceipt = {
  id: string;
  installmentNumber: number;
  amountCents: number;
  scheduleGroup: string | null;
  status?: string | null;
};

export type LegacyScheduleInput = {
  totalCents: number;
  downPaymentCents: number;
  signalPaidAtSaleCents: number | null;
  signalContractCents: number | null;
  receipts: LegacyScheduleReceipt[];
};

export type LegacyClassification =
  | { status: 'none' }
  | { status: 'ready'; assignments: LegacyAssignment[] }
  | { status: 'blocked'; message: string };

const CANCELLED = new Set(['cancelado', 'canceled', 'cancelled', 'cancelada']);

export class LegacySchedulePreviewError extends Error {
  readonly assignments: LegacyAssignment[];

  constructor(message: string, assignments: LegacyAssignment[]) {
    super(message);
    this.name = 'LegacySchedulePreviewError';
    this.assignments = assignments;
  }
}

function groupOf(value: string | null | undefined): 'SIGNAL' | 'LOT' | null {
  const group = String(value || '').trim().toUpperCase();
  return group === 'SIGNAL' || group === 'LOT' ? group : null;
}

function signalRefs(input: LegacyScheduleInput): number[] {
  return [...new Set(
    [input.signalPaidAtSaleCents, input.signalContractCents, input.downPaymentCents]
      .filter((value): value is number => value != null && value > 0),
  )];
}

function lotTargets(input: LegacyScheduleInput): number[] {
  const targets: number[] = [];
  if (input.totalCents > 0) targets.push(input.totalCents);
  const balance = input.totalCents - input.downPaymentCents;
  if (input.downPaymentCents > 0 && balance > 0 && balance !== input.totalCents) {
    targets.push(balance);
  }
  return targets;
}

function uniqueTarget(input: LegacyScheduleInput, sum: number): boolean {
  return lotTargets(input).filter((target) => target === sum).length === 1;
}

function contiguousFromOne(numbers: number[]): boolean {
  if (numbers.length === 0) return false;
  const unique = new Set(numbers);
  if (unique.size !== numbers.length) return false;
  const min = Math.min(...numbers);
  const max = Math.max(...numbers);
  return min === 1 && max - min + 1 === unique.size;
}

function noInternalGap(numbers: number[]): boolean {
  if (numbers.length === 0) return false;
  const unique = new Set(numbers);
  if (unique.size !== numbers.length) return false;
  const min = Math.min(...numbers);
  const max = Math.max(...numbers);
  return min >= 1 && max - min + 1 === unique.size;
}

function sumCents(rows: Array<{ amountCents: number }>): number {
  return rows.reduce((total, row) => total + row.amountCents, 0);
}

export function legacyClassificationPreviewMessage(
  classification: { assignments: LegacyAssignment[] },
): string {
  const signals = classification.assignments.filter((row) => row.group === 'SIGNAL').length;
  const lots = classification.assignments.filter((row) => row.group === 'LOT').length;
  const signalLine = signals === 1
    ? '1 parcela de sinal será identificada.'
    : `${signals} parcelas de sinal serão identificadas.`;
  const lotLine = lots === 1
    ? '1 parcela do lote será identificada.'
    : `${lots} parcelas do lote serão identificadas.`;
  return [
    'As parcelas antigas desta venda podem ser identificadas sem mudar valores.',
    signals > 0 ? signalLine : 'Nenhuma parcela de sinal nova.',
    lotLine,
    'Nenhuma parcela será excluída.',
    'Valores, vencimentos, pagamentos, estornos e boletos permanecem.',
    'O contrato não será regenerado nesta etapa.',
    'Confirme para somente identificar as parcelas. Depois salve de novo se quiser corrigir o sinal ou o parcelamento.',
  ].join('\n');
}

export function classifyLegacySchedule(input: LegacyScheduleInput): LegacyClassification {
  const active = input.receipts.filter((row) => !CANCELLED.has(String(row.status || '').trim().toLowerCase()));
  const ungrouped = active.filter((row) => groupOf(row.scheduleGroup) == null);
  if (ungrouped.length === 0) return { status: 'none' };
  if (ungrouped.some((row) => !Number.isInteger(row.installmentNumber) || row.installmentNumber < -1)) {
    return { status: 'blocked', message: LEGACY_CLASSIFICATION_INCOMPLETE_MESSAGE };
  }

  const lots = active.filter((row) => groupOf(row.scheduleGroup) === 'LOT');
  const signals = active.filter((row) => groupOf(row.scheduleGroup) === 'SIGNAL');
  const low = ungrouped.filter((row) => row.installmentNumber <= 0);
  const body = ungrouped.filter((row) => row.installmentNumber >= 1);
  const refs = signalRefs(input);

  if (low.length > 1) {
    return { status: 'blocked', message: LEGACY_CLASSIFICATION_MANY_LOW_MESSAGE };
  }
  if (low.length === 1 && signals.some((row) => row.installmentNumber === low[0]!.installmentNumber)) {
    return { status: 'blocked', message: LEGACY_CLASSIFICATION_SIGNAL_SLOT_MESSAGE };
  }
  if (low.length === 1 && !refs.includes(low[0]!.amountCents)) {
    return { status: 'blocked', message: LEGACY_CLASSIFICATION_LOW_MESSAGE };
  }

  const lowAssignment: LegacyAssignment[] = low.length === 1
    ? [{ id: low[0]!.id, group: 'SIGNAL' }]
    : [];

  const patternOne = (): LegacyAssignment[] | null => {
    if (body.some((row, index) => body.findIndex((other) => other.installmentNumber === row.installmentNumber) !== index)) {
      return null;
    }
    if (body.some((row) => lots.some((lot) => lot.installmentNumber === row.installmentNumber))) return null;
    const combined = [...body, ...lots];
    if (combined.length === 0) return null;
    if (!contiguousFromOne(combined.map((row) => row.installmentNumber))) return null;
    if (!uniqueTarget(input, sumCents(combined))) return null;
    return [
      ...lowAssignment,
      ...body.map((row) => ({ id: row.id, group: 'LOT' as const })),
    ];
  };

  const ready = patternOne();
  if (ready) return { status: 'ready', assignments: ready };

  const matches = body.filter((row) => refs.includes(row.amountCents));
  const patternTwo = (): LegacyAssignment[] | null => {
    if (matches.length !== 1) return null;
    const match = matches[0]!;
    if (signals.some((row) => row.installmentNumber === match.installmentNumber)) return null;
    const remaining = body.filter((row) => row.id !== match.id);
    if (remaining.some((row) => lots.some((lot) => lot.installmentNumber === row.installmentNumber))) return null;
    const remainingNumbers = remaining.concat(lots).map((row) => row.installmentNumber);
    if (new Set(remainingNumbers).size !== remainingNumbers.length) return null;
    const extractedAlreadyPresent = remainingNumbers.includes(match.installmentNumber);
    const covered = extractedAlreadyPresent
      ? remainingNumbers
      : remainingNumbers.concat(match.installmentNumber);
    if (!noInternalGap(remainingNumbers)) return null;
    if (!contiguousFromOne(covered)) return null;
    if (!uniqueTarget(input, sumCents(remaining.concat(lots)))) return null;
    return [
      ...lowAssignment,
      { id: match.id, group: 'SIGNAL' },
      ...remaining.map((row) => ({ id: row.id, group: 'LOT' as const })),
    ];
  };

  const extracted = patternTwo();
  if (extracted) return { status: 'ready', assignments: extracted };

  const duplicate = body.some((row, index) =>
    body.findIndex((other) => other.installmentNumber === row.installmentNumber) !== index);
  if (duplicate) return { status: 'blocked', message: LEGACY_CLASSIFICATION_AMBIGUOUS_MESSAGE };
  if (matches.length > 1) return { status: 'blocked', message: LEGACY_CLASSIFICATION_SIGNAL_REPEATED_MESSAGE };
  const numbers = body.concat(lots).map((row) => row.installmentNumber);
  if (numbers.length > 0 && !contiguousFromOne(numbers)) {
    return { status: 'blocked', message: LEGACY_CLASSIFICATION_GAP_MESSAGE };
  }
  return { status: 'blocked', message: LEGACY_CLASSIFICATION_INCOMPLETE_MESSAGE };
}
