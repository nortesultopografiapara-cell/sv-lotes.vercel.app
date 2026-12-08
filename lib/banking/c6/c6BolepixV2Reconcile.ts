/**
 * Consulta oficial v2. CREATED e WAITING_CONFIRMATION não confirmam pagamento.
 * A gravação financeira só ocorre quando settlementGranted=true e há payments[].
 */

import { decideC6BolepixV2Settlement, type C6BolepixV2Payment } from '@/lib/banking/c6/c6BolepixV2Status';

export type C6BolepixReconciliation = {
  writesFinance: boolean;
  settleCash: boolean;
  status: string;
  paymentType: 'BANK_SLIP' | 'PIX' | null;
  message: string;
  externalPaymentId: string | null;
  paymentAmount: string | null;
  paymentDate: string | null;
};

export function readC6BolepixV2Payments(body: unknown): Array<C6BolepixV2Payment & { externalPaymentId: string | null }> {
  const row = body && typeof body === 'object' ? (body as Record<string, unknown>) : null;
  const list = Array.isArray(row?.payments) ? row.payments : [];
  return list.flatMap((item) => {
    if (!item || typeof item !== 'object') return [];
    const payment = item as Record<string, unknown>;
    const paymentType = String(payment.payment_type || '');
    if (paymentType !== 'BANK_SLIP' && paymentType !== 'PIX') return [];
    return [{
      amount: String(payment.amount || ''),
      paymentType,
      paymentDate: String(payment.payment_date || ''),
      externalPaymentId: payment.external_payment_id ? String(payment.external_payment_id) : null,
    }];
  });
}

export function reconcileC6BolepixV2Query(input: {
  status?: string | null;
  billingType?: string | null;
  payments?: Array<C6BolepixV2Payment & { externalPaymentId?: string | null }> | null;
  expectedCompanyId?: string | null;
  expectedIntegrationId?: string | null;
  expectedReceiptId?: string | null;
  companyId?: string | null;
  integrationId?: string | null;
  receiptId?: string | null;
  settledPaymentIds?: string[] | null;
  /** true só com settlement_enabled da própria empresa e caminho de baixa ativo. */
  settlementGranted?: boolean;
}): C6BolepixReconciliation {
  const expectedCompany = String(input.expectedCompanyId || '');
  const expectedIntegration = String(input.expectedIntegrationId || '');
  const expectedReceipt = String(input.expectedReceiptId || '');
  const emptyPayment = {
    externalPaymentId: null as string | null,
    paymentAmount: null as string | null,
    paymentDate: null as string | null,
  };
  if (
    (expectedCompany && input.companyId !== expectedCompany) ||
    (expectedIntegration && input.integrationId !== expectedIntegration) ||
    (expectedReceipt && input.receiptId !== expectedReceipt)
  ) {
    return {
      writesFinance: false,
      settleCash: false,
      status: String(input.status || 'UNKNOWN').toUpperCase(),
      paymentType: null,
      message: 'A consulta não pertence a esta empresa, integração ou parcela.',
      ...emptyPayment,
    };
  }
  const decision = decideC6BolepixV2Settlement(input);
  const matched = (input.payments || []).find(
    (item) => item.paymentType === 'BANK_SLIP' || item.paymentType === 'PIX',
  );
  const paymentId = String(matched?.externalPaymentId || '');
  const paymentMeta = {
    externalPaymentId: paymentId || null,
    paymentAmount: matched?.amount ? String(matched.amount) : null,
    paymentDate: matched?.paymentDate ? String(matched.paymentDate).slice(0, 10) : null,
  };
  if (decision.settleCash && paymentId && (input.settledPaymentIds || []).includes(paymentId)) {
    return {
      writesFinance: false,
      settleCash: false,
      status: decision.status,
      paymentType: decision.paymentType,
      message: 'Este pagamento já foi conciliado.',
      ...paymentMeta,
    };
  }
  const canWrite = decision.settleCash && input.settlementGranted === true && Boolean(paymentId);
  return {
    writesFinance: canWrite,
    settleCash: decision.settleCash,
    status: decision.status,
    paymentType: decision.paymentType,
    message: canWrite
      ? decision.message
      : decision.settleCash && input.settlementGranted !== true
        ? 'Pagamento confirmado no C6. A baixa automática desta empresa ainda não está liberada.'
        : decision.message,
    ...paymentMeta,
  };
}

/**
 * OpenAPI 1.2.0 não descreve payload próprio de webhook Bolepix.
 * O receptor BANK_SLIP (V1 notifications) + confirmação V2 (GET/list) é o caminho oficial.
 * Esta função permanece informativa: a baixa real ocorre em processC6WebhookNotification.
 */
export function reconcileC6BolepixV2Webhook(): C6BolepixReconciliation {
  return {
    writesFinance: false,
    settleCash: false,
    status: 'UNKNOWN',
    paymentType: null,
    message:
      'Notificação BANK_SLIP não liquida sozinha. Confirme via consulta Bolepix V2 + payments[] (listagem) no receptor.',
    externalPaymentId: null,
    paymentAmount: null,
    paymentDate: null,
  };
}
