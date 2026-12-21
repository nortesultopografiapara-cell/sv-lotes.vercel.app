/**
 * Decide se a cobrança encontrada no Asaas pela referência externa pode ser vinculada à parcela.
 * Só vincula uma única cobrança ativa com o mesmo valor e vencimento. O resto fica bloqueado.
 */

export type AsaasFoundPayment = {
  id?: string;
  status?: string;
  value?: number;
  dueDate?: string;
  customer?: string;
};

export type AsaasPaymentSelection<P extends AsaasFoundPayment> =
  | { kind: 'none' }
  | { kind: 'match'; payment: P }
  | { kind: 'divergent'; reason: string };

function cents(value: unknown): number {
  return Math.round(Number(value) * 100);
}

export function selectAsaasPaymentForInstallment<P extends AsaasFoundPayment>(
  payments: P[],
  expected: { value: number; dueDate: string },
  isActiveStatus: (status: unknown) => boolean,
): AsaasPaymentSelection<P> {
  const listed = payments.filter((p) => String(p.id || '').trim());
  if (listed.length === 0) return { kind: 'none' };
  const active = listed.filter((p) => isActiveStatus(p.status));
  if (active.length > 1) {
    return {
      kind: 'divergent',
      reason: `${active.length} cobranças ativas com a mesma referência (${active.map((p) => p.id).join(', ')})`,
    };
  }
  if (active.length === 0) {
    return {
      kind: 'divergent',
      reason: `cobrança ${listed[0].id} com a mesma referência em situação ${String(listed[0].status || 'desconhecida')}`,
    };
  }
  const payment = active[0];
  if (cents(payment.value) !== cents(expected.value)) {
    return {
      kind: 'divergent',
      reason: `valor no Asaas ${Number(payment.value).toFixed(2)} difere da parcela ${expected.value.toFixed(2)}`,
    };
  }
  const due = String(payment.dueDate || '').slice(0, 10);
  if (due !== String(expected.dueDate || '').slice(0, 10)) {
    return { kind: 'divergent', reason: `vencimento no Asaas ${due || '—'} difere da parcela ${expected.dueDate}` };
  }
  return { kind: 'match', payment };
}
