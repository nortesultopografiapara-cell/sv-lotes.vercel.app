import { addMonthsKeepingEndOfMonth } from '@/lib/recantoBrokerageInstallments';
import { describeConfirmedInstallmentAmounts } from '@/lib/recantoFixedInstallmentPlan';

/**
 * Cláusula do contrato Recanto quando o sinal tem cronograma próprio.
 * A modalidade é sales.signal_schedule_mode = SEPARATE.
 * signal_remaining_payment_mode permanece nulo nessa modalidade.
 * Datas e valores saem dos recebíveis do cronograma. Nenhuma data é calculada aqui.
 */

export type SeparateSignalContractReceipt = {
  due_date?: string | null;
  installment_number?: number | string | null;
  amount?: number | null;
  status?: string | null;
  schedule_group?: string | null;
  scheduleGroup?: string | null;
  signal_addon_amount?: number | null;
};

export type SeparateSignalContractLine = {
  scheduleGroup: 'SIGNAL' | 'LOT';
  installmentNumber: number | null;
  amountCents: number;
  amountReais: number;
  dueDate: string | null;
  status: string | null;
  signalAddonCents: number;
};

export type SeparateSignalScheduleBand = {
  scheduleGroup: 'SIGNAL' | 'LOT';
  kind: 'initial' | 'range';
  fromNumber: number | null;
  toNumber: number | null;
  count: number;
  amountCents: number;
  firstDue: string | null;
  lastDue: string | null;
  monthly: boolean;
  status: string | null;
  signalAddonCents: number;
};

export type SeparateSignalContractSchedule = {
  signalTotalCents: number;
  paidAtActCents: number;
  balanceCents: number;
  signalInstallmentCount: number;
  signalInstallmentCents: number[];
  signalDueDates: string[];
  lotTotalCents: number;
  lotInstallmentCents: number[];
  lotDueDates: string[];
  financialTotalCents: number;
  signalLines: SeparateSignalContractLine[];
  lotLines: SeparateSignalContractLine[];
  clauseText: string;
  scheduleHtml: string;
};

function money(cents: number): string {
  return new Intl.NumberFormat('pt-BR', {
    style: 'currency',
    currency: 'BRL',
  }).format(cents / 100);
}

function toCents(amount: unknown): number {
  const value = Number(amount);
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 100);
}

function saleCents(sale: Record<string, unknown>, key: string): number | null {
  const raw = sale[key];
  if (raw == null || String(raw).trim() === '') return null;
  const value = Number(raw);
  if (!Number.isFinite(value)) return null;
  return Math.round(value * 100);
}

export function isSeparateSignalScheduleMode(sale: Record<string, unknown>): boolean {
  return String(sale.signal_schedule_mode ?? '').trim().toUpperCase() === 'SEPARATE';
}

function scheduleGroup(row: SeparateSignalContractReceipt): 'SIGNAL' | 'LOT' | null {
  const raw = String(row.schedule_group ?? row.scheduleGroup ?? '').trim().toUpperCase();
  if (raw === 'SIGNAL' || raw === 'LOT') return raw;
  return null;
}

function dueDate(row: SeparateSignalContractReceipt): string | null {
  const raw = String(row.due_date ?? '').trim();
  if (!/^\d{4}-\d{2}-\d{2}/.test(raw)) return null;
  return raw.slice(0, 10);
}

function installmentNumber(row: SeparateSignalContractReceipt): number | null {
  if (row.installment_number == null || String(row.installment_number).trim() === '') {
    return null;
  }
  const value = Number(row.installment_number);
  if (!Number.isInteger(value) || value < 0) return null;
  return value;
}

function formatDue(iso: string | null): string {
  if (!iso) return 'vencimento ausente no cronograma';
  const [year, month, day] = iso.split('-');
  return `${day}/${month}/${year}`;
}

function toLine(
  row: SeparateSignalContractReceipt,
  group: 'SIGNAL' | 'LOT',
): SeparateSignalContractLine {
  const amountCents = toCents(row.amount);
  const status = String(row.status ?? '').trim().toLowerCase();
  return {
    scheduleGroup: group,
    installmentNumber: installmentNumber(row),
    amountCents,
    amountReais: amountCents / 100,
    dueDate: dueDate(row),
    status: status || null,
    signalAddonCents: toCents(row.signal_addon_amount),
  };
}

function isNextMonth(previous: string | null, next: string | null): boolean {
  if (!previous || !next) return false;
  try {
    return addMonthsKeepingEndOfMonth(previous, 1) === next;
  } catch {
    return false;
  }
}

function canExtendBand(
  current: SeparateSignalContractLine[],
  next: SeparateSignalContractLine,
): boolean {
  const previous = current[current.length - 1];
  if (!previous || previous.installmentNumber === 0 || next.installmentNumber === 0) return false;
  if (previous.amountCents !== next.amountCents) return false;
  if (previous.signalAddonCents !== next.signalAddonCents) return false;
  if ((previous.status || '') !== (next.status || '')) return false;
  if (previous.installmentNumber == null || next.installmentNumber == null) return false;
  if (next.installmentNumber !== previous.installmentNumber + 1) return false;
  return isNextMonth(previous.dueDate, next.dueDate);
}

/** Agrupa parcelas consecutivas de mesmo valor, status e vencimento mensal. */
export function groupSeparateSignalScheduleLines(
  lines: SeparateSignalContractLine[],
): SeparateSignalScheduleBand[] {
  const groups: SeparateSignalContractLine[][] = [];
  for (const line of lines) {
    const current = groups[groups.length - 1];
    if (line.installmentNumber === 0 || !current || !canExtendBand(current, line)) {
      groups.push([line]);
      continue;
    }
    current.push(line);
  }
  return groups.map((group) => {
    const first = group[0];
    const last = group[group.length - 1];
    return {
      scheduleGroup: first.scheduleGroup,
      kind: first.installmentNumber === 0 ? 'initial' : 'range',
      fromNumber: first.installmentNumber,
      toNumber: last.installmentNumber,
      count: group.length,
      amountCents: first.amountCents,
      firstDue: first.dueDate,
      lastDue: last.dueDate,
      monthly: group.length > 1,
      status: first.status,
      signalAddonCents: first.signalAddonCents,
    };
  });
}

function bySchedule(a: SeparateSignalContractLine, b: SeparateSignalContractLine): number {
  const left = a.installmentNumber ?? Number.MAX_SAFE_INTEGER;
  const right = b.installmentNumber ?? Number.MAX_SAFE_INTEGER;
  if (left !== right) return left - right;
  return String(a.dueDate ?? '').localeCompare(String(b.dueDate ?? ''));
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function bandLabel(band: SeparateSignalScheduleBand): string {
  if (band.kind === 'initial') return 'Pagamento inicial';
  if (band.count > 1 && band.fromNumber != null && band.toNumber != null) {
    return `Parcelas ${band.fromNumber} a ${band.toNumber}`;
  }
  return band.fromNumber == null ? 'Parcela' : `Parcela ${band.fromNumber}`;
}

function bandValue(band: SeparateSignalScheduleBand): string {
  const base = band.count > 1 ? `${money(band.amountCents)} cada` : money(band.amountCents);
  if (band.signalAddonCents > 0) {
    return `${base}, com complemento de ${money(band.signalAddonCents)}`;
  }
  return base;
}

function bandPeriod(band: SeparateSignalScheduleBand): string {
  if (band.kind === 'initial') {
    const pending = band.status === 'pendente' || band.status === 'pending';
    return pending
      ? `vencimento em ${formatDue(band.firstDue)}`
      : `pago em ${formatDue(band.firstDue)}`;
  }
  if (band.count > 1) {
    return `mensais, de ${formatDue(band.firstDue)} a ${formatDue(band.lastDue)}`;
  }
  return formatDue(band.firstDue);
}

function bandRowHtml(band: SeparateSignalScheduleBand): string {
  return `<tr data-schedule-band="${band.scheduleGroup}" data-kind="${band.kind}" data-from="${
    band.fromNumber ?? ''
  }" data-to="${band.toNumber ?? ''}" data-count="${band.count}" data-amount-cents="${band.amountCents}">
    <td style="border: 1px solid #111; padding: 6px;${band.kind === 'initial' ? ' font-weight: 700;' : ''}">${escapeHtml(bandLabel(band))}</td>
    <td style="border: 1px solid #111; padding: 6px; text-align: right;">${bandValue(band)}</td>
    <td style="border: 1px solid #111; padding: 6px;">${escapeHtml(bandPeriod(band))}</td>
  </tr>`;
}

function totalRowHtml(label: string, cents: number): string {
  return `<tr>
    <td style="border: 1px solid #111; padding: 6px;"><strong>${escapeHtml(label)}</strong></td>
    <td style="border: 1px solid #111; padding: 6px; text-align: right;"><strong>${money(cents)}</strong></td>
    <td style="border: 1px solid #111; padding: 6px;"></td>
  </tr>`;
}

function tableHtml(title: string, rows: string): string {
  return `<p style="margin: 10px 0 6px 0;"><strong>${title}</strong></p>
    <table style="width: 100%; border-collapse: collapse; font-size: 10.5pt;">
      <thead>
        <tr>
          <th style="border: 1px solid #111; padding: 6px; text-align: left;">Discriminação</th>
          <th style="border: 1px solid #111; padding: 6px;">Valor individual</th>
          <th style="border: 1px solid #111; padding: 6px;">Periodicidade e vencimentos</th>
        </tr>
      </thead>
      <tbody>${rows}</tbody>
    </table>`;
}

function buildClauseText(input: {
  signalTotalCents: number;
  paidAtActCents: number;
  balanceCents: number;
  future: SeparateSignalContractLine[];
}): string {
  const equal =
    input.future.length > 0 &&
    input.future.every((line) => line.amountCents === input.future[0].amountCents);
  const count = input.future.length;
  const countText = `${count} ${count === 1 ? 'parcela' : 'parcelas'}`;

  if (input.balanceCents <= 0) {
    return `O COMPRADOR pagará, a título de SINAL, o valor de ${money(input.signalTotalCents)}. Esse SINAL foi pago integralmente no ato. Não há saldo nem parcelas pendentes de SINAL. O SINAL é independente das parcelas do lote e não reduz o preço do lote.`;
  }

  const paidText =
    input.paidAtActCents > 0
      ? `Desse SINAL, ${money(input.paidAtActCents)} foi pago inicialmente.`
      : 'Nenhum valor deste SINAL foi pago inicialmente.';

  if (count <= 0) {
    return `O COMPRADOR pagará, a título de SINAL, o valor de ${money(input.signalTotalCents)}. ${paidText} O saldo restante do SINAL é de ${money(input.balanceCents)}. A quantidade de parcelas desse saldo não está confirmada nos recebíveis. O SINAL é independente das parcelas do lote e não reduz o preço do lote.`;
  }

  const amountText = equal
    ? ` de ${money(input.future[0].amountCents)}`
    : count <= 12
      ? ` (${input.future.map((line) => money(line.amountCents)).join(', ')})`
      : '';

  return `O COMPRADOR pagará, a título de SINAL, o valor de ${money(input.signalTotalCents)}. ${paidText} O saldo restante do SINAL é de ${money(input.balanceCents)}, em ${countText}${amountText}. Os vencimentos de cada parcela do SINAL são os do cronograma da venda. O SINAL é independente das parcelas do lote e não reduz o preço do lote.`;
}

function scheduleModeSource(
  sale: Record<string, unknown>,
  contractSnapshot?: Record<string, unknown> | null,
): Record<string, unknown> {
  if (
    contractSnapshot &&
    Object.prototype.hasOwnProperty.call(contractSnapshot, 'signal_schedule_mode')
  ) {
    return contractSnapshot;
  }
  return sale;
}

export function buildSeparateSignalContractSchedule(input: {
  sale: Record<string, unknown>;
  contractSnapshot?: Record<string, unknown> | null;
  receipts?: ReadonlyArray<SeparateSignalContractReceipt> | null;
}): SeparateSignalContractSchedule | null {
  if (!isSeparateSignalScheduleMode(scheduleModeSource(input.sale, input.contractSnapshot))) {
    return null;
  }

  const rows = Array.isArray(input.receipts) ? input.receipts : [];
  const signalLines = rows
    .filter((row) => scheduleGroup(row) === 'SIGNAL')
    .map((row) => toLine(row, 'SIGNAL'))
    .sort(bySchedule);
  const lotLines = rows
    .filter((row) => scheduleGroup(row) === 'LOT')
    .map((row) => toLine(row, 'LOT'))
    .sort(bySchedule);

  const receiptSignalCents = signalLines.reduce((sum, line) => sum + line.amountCents, 0);
  const saleSignalCents = saleCents(input.sale, 'signal_contract_value');
  const signalTotalCents = signalLines.length > 0 ? receiptSignalCents : saleSignalCents ?? 0;
  const paidFromReceipts = signalLines
    .filter((line) => line.installmentNumber === 0)
    .reduce((sum, line) => sum + line.amountCents, 0);
  const paidAtActCents = signalLines.length > 0
    ? paidFromReceipts
    : saleCents(input.sale, 'signal_paid_at_sale') ?? 0;
  const future = signalLines.filter((line) => line.installmentNumber !== 0);
  const balanceCents = signalLines.length > 0
    ? future.reduce((sum, line) => sum + line.amountCents, 0)
    : Math.max(0, signalTotalCents - paidAtActCents);
  const lotTotalCents = lotLines.reduce((sum, line) => sum + line.amountCents, 0);

  const signalRows = groupSeparateSignalScheduleLines(signalLines)
    .map((band) => bandRowHtml(band))
    .join('');
  const lotRows = groupSeparateSignalScheduleLines(lotLines)
    .map((band) => bandRowHtml(band))
    .join('');

  const lotShape = describeConfirmedInstallmentAmounts(lotLines.map((line) => line.amountReais));
  const lotIntro =
    lotLines.length > 0
      ? `Condições de pagamento do lote, em cronograma separado: ${lotShape}, no total de ${money(lotTotalCents)}. Esse valor é o preço do lote e não sofre redução pelo SINAL.`
      : 'As condições de pagamento do lote permanecem em cronograma separado do SINAL. O preço do lote não é reduzido pelo SINAL.';

  const scheduleHtml = `${
    signalLines.length > 0
      ? tableHtml('Cronograma do SINAL', `${signalRows}${totalRowHtml('Total do SINAL', signalTotalCents)}`)
      : ''
  }
    <p style="margin: 10px 0 6px 0;">${lotIntro}</p>
    ${
      lotLines.length > 0
        ? tableHtml('Cronograma do lote', `${lotRows}${totalRowHtml('Total do lote', lotTotalCents)}`)
        : ''
    }
    <p style="margin: 8px 0 0 0;"><strong>Total financeiro da operação: ${money(signalTotalCents + lotTotalCents)}.</strong> O SINAL não reduz o preço do lote.</p>`;

  return {
    signalTotalCents,
    paidAtActCents,
    balanceCents,
    signalInstallmentCount: future.length,
    signalInstallmentCents: future.map((line) => line.amountCents),
    signalDueDates: future.map((line) => line.dueDate ?? ''),
    lotTotalCents,
    lotInstallmentCents: lotLines.map((line) => line.amountCents),
    lotDueDates: lotLines.map((line) => line.dueDate ?? ''),
    financialTotalCents: signalTotalCents + lotTotalCents,
    signalLines,
    lotLines,
    clauseText: buildClauseText({
      signalTotalCents,
      paidAtActCents,
      balanceCents,
      future,
    }),
    scheduleHtml,
  };
}

function isCancelledReceipt(row: SeparateSignalContractReceipt): boolean {
  const status = String(row.status ?? '').trim().toLowerCase();
  return status === 'cancelado' || status === 'cancelled' || status === 'canceled';
}

function activeReceipts(
  receipts: ReadonlyArray<SeparateSignalContractReceipt> | null | undefined,
): SeparateSignalContractReceipt[] {
  return (Array.isArray(receipts) ? receipts : []).filter((row) => !isCancelledReceipt(row));
}

function ordinalParcel(index: number): string {
  const names = ['primeira', 'segunda', 'terceira', 'quarta', 'quinta', 'sexta', 'sétima', 'oitava', 'nona', 'décima'];
  return names[index] ?? `parcela ${index + 1}`;
}

function legacySignalClause(input: {
  signalTotalCents: number;
  paidAtActCents: number;
  balanceCents: number;
  future: SeparateSignalContractLine[];
  receivedSettled: boolean;
}): string {
  const parts = input.future.map((line, index) =>
    `a ${ordinalParcel(index)} de ${money(line.amountCents)} com vencimento em ${formatDue(line.dueDate)}`,
  );
  const receivedText = input.receivedSettled
    ? `${money(input.paidAtActCents)} foi recebido no ato`
    : `${money(input.paidAtActCents)} foi informado no ato e permanece em aberto até a baixa autorizada`;
  return `O COMPRADOR pagará, a título de SINAL, o valor de ${money(input.signalTotalCents)}. Desse SINAL, ${receivedText}. O saldo de ${money(input.balanceCents)} será pago em ${input.future.length} parcelas: ${parts.join('; ')}. O SINAL é independente das parcelas do lote e não reduz o preço do lote.`;
}

function explicitCents(sale: Record<string, unknown>, key: string): number | null {
  if (!Object.prototype.hasOwnProperty.call(sale, key)) return null;
  return saleCents(sale, key);
}

function explicitInteger(sale: Record<string, unknown>, key: string): number | null {
  if (!Object.prototype.hasOwnProperty.call(sale, key)) return null;
  const raw = sale[key];
  if (raw == null || String(raw).trim() === '') return null;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) return null;
  return value;
}

/**
 * Cronograma de sinal antigo regularizado.
 * Não altera a venda nem os recebíveis. Retorna nulo quando o modo já é SEPARATE
 * ou quando os recebíveis não fecham com os valores gravados na venda.
 */
export function buildLegacyRegularizedSignalContractSchedule(input: {
  sale: Record<string, unknown>;
  contractSnapshot?: Record<string, unknown> | null;
  receipts?: ReadonlyArray<SeparateSignalContractReceipt> | null;
}): SeparateSignalContractSchedule | null {
  const modeSource = scheduleModeSource(input.sale, input.contractSnapshot);
  if (isSeparateSignalScheduleMode(modeSource) || isSeparateSignalScheduleMode(input.sale)) {
    return null;
  }

  const rows = activeReceipts(input.receipts);
  const signalLines = rows
    .filter((row) => scheduleGroup(row) === 'SIGNAL')
    .map((row) => toLine(row, 'SIGNAL'))
    .sort(bySchedule);
  if (signalLines.length === 0) return null;
  if (signalLines.some((line) => line.installmentNumber == null || line.signalAddonCents > 0)) return null;

  const numbers = signalLines.map((line) => line.installmentNumber);
  if (new Set(numbers).size !== numbers.length) return null;
  const initial = signalLines.filter((line) => line.installmentNumber === 0);
  const future = signalLines
    .filter((line) => (line.installmentNumber ?? -1) > 0)
    .sort(bySchedule);
  if (initial.length !== 1 || future.length === 0) return null;
  if (future.some((line, index) => line.installmentNumber !== index + 1 || !line.dueDate)) return null;

  const signalTotalCents = signalLines.reduce((sum, line) => sum + line.amountCents, 0);
  const paidAtActCents = initial[0].amountCents;
  const balanceCents = future.reduce((sum, line) => sum + line.amountCents, 0);
  if (paidAtActCents + balanceCents !== signalTotalCents || balanceCents <= 0) return null;

  const contracted = explicitCents(input.sale, 'signal_contract_value')
    ?? explicitCents(input.sale, 'down_payment');
  const paidField = explicitCents(input.sale, 'signal_paid_at_sale');
  const remainingField = explicitCents(input.sale, 'signal_remaining_value');
  const remainingCount = explicitInteger(input.sale, 'signal_remaining_installments');
  if (contracted != null && contracted !== signalTotalCents) return null;
  if (paidField != null && paidField !== paidAtActCents) return null;
  if (remainingField != null && remainingField !== balanceCents) return null;
  if (remainingCount != null && remainingCount > 0 && remainingCount !== future.length) return null;

  const lotLines = rows
    .filter((row) => {
      const group = scheduleGroup(row);
      const number = installmentNumber(row);
      return number != null && number >= 1 && (group === 'LOT' || group == null);
    })
    .map((row) => toLine(row, 'LOT'))
    .sort(bySchedule);
  if (lotLines.length === 0) return null;
  if (lotLines.some((line) => line.installmentNumber == null || !line.dueDate || line.signalAddonCents > 0)) {
    return null;
  }
  const lotNumbers = lotLines.map((line) => line.installmentNumber);
  if (new Set(lotNumbers).size !== lotNumbers.length) return null;
  const lotTotalCents = lotLines.reduce((sum, line) => sum + line.amountCents, 0);
  const saleLot = explicitCents(input.sale, 'total_value')
    ?? explicitCents(input.sale, 'agreed_price');
  const saleCount = explicitInteger(input.sale, 'installments_count');
  if (saleLot != null && saleLot !== lotTotalCents) return null;
  if (saleCount != null && saleCount !== lotLines.length) {
    const last = lotLines[lotLines.length - 1];
    const residualCents = explicitCents(input.sale, 'residual_installment_amount');
    const residualFlag =
      input.sale.has_residual_installment === true
      || (residualCents != null && residualCents > 0);
    const countFits = saleCount === lotLines.length - 1;
    const amountFits = residualCents == null || residualCents === last?.amountCents;
    if (!(residualFlag && countFits && amountFits && (last?.amountCents ?? 0) > 0)) return null;
  }

  const receivedSettled = ['pago', 'paid', 'paga'].includes(String(initial[0].status || ''));
  const initialLabel = receivedSettled ? 'Recebido no ato' : 'Informado no ato (em aberto)';
  const signalRows = [
    `<tr data-schedule-band="SIGNAL" data-kind="initial" data-from="0" data-to="0" data-count="1" data-amount-cents="${paidAtActCents}">
      <td style="border: 1px solid #111; padding: 6px; font-weight: 700;">${initialLabel}</td>
      <td style="border: 1px solid #111; padding: 6px; text-align: right;">${money(paidAtActCents)}</td>
      <td style="border: 1px solid #111; padding: 6px;">no ato da celebração</td>
    </tr>`,
    ...future.map((line) => `<tr data-schedule-band="SIGNAL" data-kind="range" data-from="${line.installmentNumber}" data-to="${line.installmentNumber}" data-count="1" data-amount-cents="${line.amountCents}">
      <td style="border: 1px solid #111; padding: 6px;">${line.installmentNumber == null ? 'Parcela' : `Parcela ${line.installmentNumber}`}</td>
      <td style="border: 1px solid #111; padding: 6px; text-align: right;">${money(line.amountCents)}</td>
      <td style="border: 1px solid #111; padding: 6px;">${escapeHtml(formatDue(line.dueDate))}</td>
    </tr>`),
  ].join('');
  const lotRows = groupSeparateSignalScheduleLines(lotLines).map((band) => bandRowHtml(band)).join('');
  const lotShape = describeConfirmedInstallmentAmounts(lotLines.map((line) => line.amountReais));
  const lotIntro = `Condições de pagamento do lote, em cronograma separado: ${lotShape}, no total de ${money(lotTotalCents)}, com início em ${formatDue(lotLines[0].dueDate)}. Esse valor é o preço do lote e não sofre redução pelo SINAL.`;
  const scheduleHtml = `${tableHtml('Cronograma do SINAL', `${signalRows}${totalRowHtml('Total do SINAL', signalTotalCents)}`)}
    <p style="margin: 10px 0 6px 0;">${lotIntro}</p>
    ${tableHtml('Cronograma do lote', `${lotRows}${totalRowHtml('Total do lote', lotTotalCents)}`)}
    <p style="margin: 8px 0 0 0;"><strong>Total financeiro da operação: ${money(signalTotalCents + lotTotalCents)}.</strong> O SINAL não reduz o preço do lote.</p>`;

  return {
    signalTotalCents,
    paidAtActCents,
    balanceCents,
    signalInstallmentCount: future.length,
    signalInstallmentCents: future.map((line) => line.amountCents),
    signalDueDates: future.map((line) => line.dueDate ?? ''),
    lotTotalCents,
    lotInstallmentCents: lotLines.map((line) => line.amountCents),
    lotDueDates: lotLines.map((line) => line.dueDate ?? ''),
    financialTotalCents: signalTotalCents + lotTotalCents,
    signalLines,
    lotLines,
    clauseText: legacySignalClause({
      signalTotalCents,
      paidAtActCents,
      balanceCents,
      future,
      receivedSettled,
    }),
    scheduleHtml,
  };
}
