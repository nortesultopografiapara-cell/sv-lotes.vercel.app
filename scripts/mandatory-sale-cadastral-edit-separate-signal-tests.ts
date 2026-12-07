/**
 * Hotfix: edição exclusivamente cadastral em vendas com sinal separado.
 * Não grava banco. Não chama APIs bancárias.
 */

import assert from 'node:assert/strict';
import {
  classifySaleCadastralEdit,
  financePreservationEqual,
  shouldPersistSeparateSignalScheduleOnEdit,
  shouldRequestUnsignedContractDocumentUpdate,
  SALE_CADASTRAL_EDIT_CPF_LOCKED_MESSAGE,
  SALE_CADASTRAL_EDIT_FINANCIAL_MESSAGE,
  type FinancePreservationFingerprint,
} from '../lib/saleCadastralEdit';

function baseSale() {
  return {
    payment_type: 'Parcelado',
    installments_count: 120,
    total_value: 100000,
    agreed_price: 100000,
    down_payment: 10000,
    discount: 0,
    first_installment_due_date: '2026-08-10',
    down_payment_due_date: '2026-07-10',
    broker_id: 'broker-1',
    financial_account_id: 'acc-1',
    signal_schedule_mode: 'SEPARATE',
    signal_installment_count: '3',
    signal_first_due_date: '2026-07-10',
    signal_paid_at_sale: 2000,
    has_spouse: false,
    use_balloon_installments: false,
  };
}

function baseCustomer() {
  return {
    name: 'JOAO DA SILVA',
    phone: '94991112233',
    email: 'joao@email.com',
    cpf_cnpj: '12345678909',
    document: '12345678909',
    rg: '123',
    address: 'RUA A',
    neighborhood: 'CENTRO',
    city: 'PARAUAPEBAS',
    state_uf: 'PA',
    zip_code: '68515000',
  };
}

function baseForm(overrides: Record<string, unknown> = {}) {
  return {
    name: 'JOAO DA SILVA',
    phone: '94991112233',
    email: 'joao@email.com',
    cpf_cnpj: '12345678909',
    rg: '123',
    address: 'RUA A',
    neighborhood: 'CENTRO',
    city: 'PARAUAPEBAS',
    state_uf: 'PA',
    zip_code: '68515000',
    payment_type: 'Parcelado',
    installments_count: '120',
    lot_value: 100000,
    final_value: 100000,
    down_payment: '10000',
    signal_contract_value: '10000',
    discount_value: '0',
    first_installment_due_date: '2026-08-10',
    down_payment_due_date: '2026-07-10',
    broker_id: 'broker-1',
    financial_account_id: 'acc-1',
    signal_installment_count: '3',
    signal_first_due_date: '2026-07-10',
    signal_paid_at_sale: '2000',
    has_spouse: false,
    persist_separate_signal_schedule: false,
    ...overrides,
  };
}

function fp(partial: Partial<FinancePreservationFingerprint> = {}): FinancePreservationFingerprint {
  return {
    receiptIds: ['r-signal', 'r-lot-1'],
    amounts: [2000, 800],
    dueDates: ['2026-07-10', '2026-08-10'],
    statuses: ['pago', 'pendente'],
    scheduleGroups: ['SIGNAL', 'LOT'],
    chargeIds: ['c1'],
    cashIds: ['cash1'],
    contractIds: ['ct1'],
    contractStatuses: ['ativo'],
    needsRegenerar: [false],
    ...partial,
  };
}

console.log('== sale cadastral edit separate signal ==');

{
  const phoneOnly = classifySaleCadastralEdit({
    saleBefore: baseSale(),
    customerBefore: baseCustomer(),
    form: baseForm({ phone: '94990001122' }),
  });
  assert.equal(phoneOnly.intent, 'cadastral', 'telefone-only SEPARATE');
}

{
  const addressOnly = classifySaleCadastralEdit({
    saleBefore: baseSale(),
    customerBefore: baseCustomer(),
    form: baseForm({ address: 'RUA B 100' }),
  });
  assert.equal(addressOnly.intent, 'cadastral', 'endereço-only');
}

{
  const emailOnly = classifySaleCadastralEdit({
    saleBefore: baseSale(),
    customerBefore: baseCustomer(),
    form: baseForm({ email: 'novo@email.com' }),
  });
  assert.equal(emailOnly.intent, 'cadastral', 'e-mail-only');
}

{
  const noop = classifySaleCadastralEdit({
    saleBefore: baseSale(),
    customerBefore: baseCustomer(),
    form: baseForm(),
  });
  assert.equal(noop.intent, 'noop', 'salvamento sem alterações');
}

{
  const disguised = classifySaleCadastralEdit({
    saleBefore: baseSale(),
    customerBefore: baseCustomer(),
    form: baseForm({
      phone: '94990001122',
      down_payment: '15000',
      signal_contract_value: '15000',
    }),
  });
  assert.equal(disguised.intent, 'financial', 'financeiro disfarçado de cadastral');
  assert.equal(disguised.reason, SALE_CADASTRAL_EDIT_FINANCIAL_MESSAGE);
}

{
  const persistFlag = classifySaleCadastralEdit({
    saleBefore: baseSale(),
    customerBefore: baseCustomer(),
    form: baseForm({
      phone: '94990001122',
      persist_separate_signal_schedule: true,
    }),
  });
  assert.equal(persistFlag.intent, 'financial', 'flag persist força caminho financeiro');
}

{
  const cpfLocked = classifySaleCadastralEdit({
    saleBefore: baseSale(),
    customerBefore: baseCustomer(),
    form: baseForm({ cpf_cnpj: '39053344705', phone: '94990001122' }),
    paidReceiptCount: 1,
    bankChargeCount: 0,
  });
  assert.equal(cpfLocked.intent, 'cpf_forbidden', 'CPF bloqueado com pagamento');
  assert.equal(cpfLocked.reason, SALE_CADASTRAL_EDIT_CPF_LOCKED_MESSAGE);
}

{
  const cpfWithCharges = classifySaleCadastralEdit({
    saleBefore: baseSale(),
    customerBefore: baseCustomer(),
    form: baseForm({ cpf_cnpj: '39053344705' }),
    paidReceiptCount: 0,
    bankChargeCount: 2,
  });
  assert.equal(cpfWithCharges.intent, 'cpf_forbidden', 'CPF bloqueado com boletos');
}

{
  assert.equal(
    shouldPersistSeparateSignalScheduleOnEdit({
      saleBefore: baseSale(),
      signalInstallmentCount: '3',
      signalFirstDueDate: '2026-07-10',
      signalPaidAtSale: '2000',
    }),
    false,
    'telefone-only não marca persist_separate',
  );
  assert.equal(
    shouldPersistSeparateSignalScheduleOnEdit({
      saleBefore: baseSale(),
      signalInstallmentCount: '4',
      signalFirstDueDate: '2026-07-10',
      signalPaidAtSale: '2000',
    }),
    true,
    'mudança real do sinal marca persist_separate',
  );
}

{
  assert.equal(
    shouldRequestUnsignedContractDocumentUpdate({
      requestDocumentUpdate: true,
      contractStatus: 'ativo',
      signatureStatus: null,
    }),
    true,
    'contrato não assinado pode pedir atualização documental',
  );
  assert.equal(
    shouldRequestUnsignedContractDocumentUpdate({
      requestDocumentUpdate: true,
      contractStatus: 'assinado',
      signatureStatus: 'SIGNED',
    }),
    false,
    'contrato assinado não regenera automaticamente',
  );
}

{
  const before = fp();
  const after = fp();
  assert.equal(financePreservationEqual(before, after), true, 'fingerprint financeiro preservado');
  assert.equal(
    financePreservationEqual(before, fp({ amounts: [2000, 801] })),
    false,
    'detecta alteração de valor',
  );
  assert.equal(
    financePreservationEqual(before, fp({ receiptIds: ['r-signal', 'r-lot-NEW'] })),
    false,
    'detecta alteração de UUID',
  );
}

{
  // Sem boletos / com boletos / parcelas pagas: classificação cadastral permanece cadastral
  // quando só o telefone muda — a API só consulta contagens para trava de CPF.
  for (const scenario of [
    { paidReceiptCount: 0, bankChargeCount: 0, asaasChargeCount: 0, label: 'sem boletos' },
    { paidReceiptCount: 0, bankChargeCount: 3, asaasChargeCount: 0, label: 'com boletos' },
    { paidReceiptCount: 2, bankChargeCount: 0, asaasChargeCount: 1, label: 'com parcelas pagas' },
  ]) {
    const result = classifySaleCadastralEdit({
      saleBefore: baseSale(),
      customerBefore: baseCustomer(),
      form: baseForm({ phone: '94998887766' }),
      ...scenario,
    });
    assert.equal(result.intent, 'cadastral', scenario.label);
  }
}

console.log('OK mandatory-sale-cadastral-edit-separate-signal-tests');
