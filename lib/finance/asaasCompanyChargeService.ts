import type { SupabaseClient } from '@supabase/supabase-js';
import { isC6ProviderCode, throwIfC6EmissionAttempt, C6EmissionNotHomologatedError } from '@/lib/banking/c6/c6EmitGuard';
import { resolveChargePayer } from '@/lib/buyerLegalEntity';
import type { BankEnvironment } from '@/lib/banking/types';
import {
  getCompanyAsaasIntegrationConfig,
} from './asaasIntegrationRepository';
import { loadAsaasApiKeyForFinancialAccount } from './companyFinancialAccountRepository';
import { resolveFinancialAccountForInstallment } from './companyFinancialAccountResolver';
import {
  parseFinancialAccountId,
  resolveUniqueProviderAccount,
} from './financialAccountRequired';
import {
  asaasCompanyCancelPayment,
  asaasCompanyCreatePayment,
  asaasCompanyEnrichPaymentArtifacts,
  asaasCompanyFindOrCreateCustomer,
  asaasCompanyGetCustomerDocument,
  asaasCompanyListPaymentsByExternalReference,
  isActiveAsaasPaymentStatus,
} from './asaasCompanyClient';
import {
  AsaasChargeDivergentError,
  recoverAsaasChargeAttempt,
  runGuardedAsaasCreate,
  type AsaasAttemptRecoveryOutcome,
} from './asaasChargeAttempt';
import { selectAsaasPaymentForInstallment } from './asaasChargeMatch';
import { createSupabaseAsaasChargeAttemptPorts } from './companyAsaasChargeAttemptStore';
import {
  completeSaleChargeEmission,
  reserveSaleChargeEmission,
} from '@/lib/saleChargeEmissionReservation';
import {
  assertAsaasSeparateScheduleChargeAllowed,
  buildAsaasInstallmentChargeDescription,
} from './asaasSeparateScheduleCharge';
import {
  getCompanyAsaasChargeByPaymentId,
  getLatestCompanyAsaasChargeForInstallment,
  insertCompanyAsaasCharge,
  listPendingCompanyAsaasCharges,
  updateCompanyAsaasCharge,
} from './companyAsaasChargeRepository';
import {
  assertCanCreateCompanyAsaasCharge,
  assertCanRegenerateCompanyAsaasCharge,
  type CompanyAsaasChargeSummary,
  isActiveCompanyAsaasChargeStatus,
} from './companyAsaasChargeWorkflow';
import {
  executeCompanyAsaasPaymentReconciliation,
  ensureCompanyAsaasInstallmentReconciled,
} from './companyAsaasPaymentReconciliation';
import {
  CompanyAsaasEnvironmentMismatchError,
  isAsaasNotFoundError,
  resolveSafeSyncedChargeStatus,
  shouldPreserveLocalPaidAt,
} from './companyAsaasChargeLinkGuards';
import {
  type CreateCompanyInstallmentChargeInput,
  type CompanyAsaasChargeResponse,
  type CompanyAsaasChargeRow,
  isCompanyAsaasIntegrationReady,
  mapAsaasPaymentStatusToCompanyCharge,
} from './companyAsaasChargeTypes';
import {
  resolveAsaasApiBillingType,
  resolveStoredCompanyBillingType,
} from './asaasCompanyLateFees';
import { assertCompanyAsaasEnabled } from './companyAsaasAccess';
import { ASAAS_BOLETO_MIN_AMOUNT } from '@/lib/saasMasterConfig';
import { FINANCE_RECEIPTS_CHARGE_SELECT } from './financeReceiptsEmbed';
import { isMissingScheduleGroupColumn, readReceiptScheduleGroup } from '@/lib/finance/recantoReceiptSchedule';
import { saleGroupedScheduleFollowsLegacyRules } from '@/lib/finance/legacyGroupedScheduleServer';
import {
  isValidBrazilianTaxDocument,
  resolveCustomerDocumentDigits,
  type CustomerRecord,
} from '@/lib/customerIdentity';
import { INTER_PROVIDER_BLOCKED_ON_ASAAS_MESSAGE } from '@/lib/charges/chargeProviderRouting';
import {
  attachAsaasChargeToSplitLegs,
  createSupabaseRevenueSplitStore,
  prepareAsaasCompanyChargeSplit,
  setChargeRevenueSplitLegsStatus,
  syncChargeRevenueSplitLegsFromAsaasPayment,
} from '@/lib/finance/revenueSplit/server';

type InstallmentRow = {
  id: string;
  company_id?: string | null;
  tenant_id?: string | null;
  sale_id: string | null;
  customer_id: string | null;
  project_id?: string | null;
  financial_account_id?: string | null;
  installment_number: number | null;
  due_date: string;
  amount: number;
  status: string;
  schedule_group?: string | null;
  legacy_grouped_schedule?: boolean;
  customers?: Pick<CustomerRecord, 'name' | 'cpf_cnpj' | 'document' | 'email' | 'phone'> | null;
  sales?: {
    financial_account_id?: string | null;
    project_id?: string | null;
    contracts?: Array<{ contract_number?: string }>;
    projects?: { financial_account_id?: string | null } | null;
  } | null;
  projects?: { financial_account_id?: string | null } | null;
};

export class CompanyAsaasIntegrationInactiveError extends Error {
  constructor(message = 'Integração Asaas Company não está ativa para esta empresa.') {
    super(message);
    this.name = 'CompanyAsaasIntegrationInactiveError';
  }
}

export class CompanyAsaasWrongProviderError extends Error {
  constructor(message = INTER_PROVIDER_BLOCKED_ON_ASAAS_MESSAGE) {
    super(message);
    this.name = 'CompanyAsaasWrongProviderError';
  }
}

export class CompanyAsaasChargePaidError extends Error {
  constructor(message = 'Esta parcela já foi paga.') {
    super(message);
    this.name = 'CompanyAsaasChargePaidError';
  }
}

export class CompanyAsaasChargeRecoveryPendingError extends Error {
  readonly outcome: Exclude<AsaasAttemptRecoveryOutcome, { kind: 'linked' }>;

  constructor(outcome: Exclude<AsaasAttemptRecoveryOutcome, { kind: 'linked' }>) {
    super(`Recuperação da cobrança Asaas: ${outcome.kind}`);
    this.name = 'CompanyAsaasChargeRecoveryPendingError';
    this.outcome = outcome;
  }
}

export class CompanyAsaasCustomerDocumentMissingError extends Error {
  constructor(message = 'Complete o CPF/CNPJ do cliente antes de gerar a cobrança Asaas.') {
    super(message);
    this.name = 'CompanyAsaasCustomerDocumentMissingError';
  }
}

async function resolveExistingChargeFinancialAccountId(
  admin: SupabaseClient,
  companyId: string,
  chargeFinancialAccountId: string | null | undefined,
): Promise<string> {
  const explicit = parseFinancialAccountId(chargeFinancialAccountId);
  if (explicit) return explicit;

  const unique = await resolveUniqueProviderAccount(admin, companyId, 'ASAAS_COMPANY');
  if (unique.financialAccountId) return unique.financialAccountId;

  throw new CompanyAsaasIntegrationInactiveError(
    'Cobrança sem conta financeira vinculada. Informe financial_account_id ou mantenha apenas uma conta Asaas ativa.',
  );
}

async function resolveCompanyAsaasCredentialsFromAccountId(
  admin: SupabaseClient,
  companyId: string,
  financialAccountId: string,
): Promise<{
  apiKey: string;
  environment: BankEnvironment;
  integrationId: string;
  financialAccountId: string;
}> {
  assertCompanyAsaasEnabled(companyId);
  const credentials = await loadAsaasApiKeyForFinancialAccount(
    admin,
    financialAccountId,
    companyId,
  );
  return credentials;
}

async function resolveCompanyAsaasCredentials(
  admin: SupabaseClient,
  companyId: string,
  installment: InstallmentRow,
): Promise<{
  apiKey: string;
  environment: BankEnvironment;
  integrationId: string;
  financialAccountId: string;
}> {
  assertCompanyAsaasEnabled(companyId);
  const resolved = await resolveFinancialAccountForInstallment(admin, companyId, installment);
  const account = resolved.account;

  const provider = String(account.provider || '').trim().toUpperCase();
  if (provider === 'INTER') {
    throw new CompanyAsaasWrongProviderError();
  }
  throwIfC6EmissionAttempt(provider, companyId);
  if (isC6ProviderCode(provider)) {
    throw new C6EmissionNotHomologatedError('A conta C6 não usa o fluxo do Asaas.');
  }

  if (!account.bankIntegrationId) {
    throw new CompanyAsaasIntegrationInactiveError(
      `Conta financeira "${account.name}" sem integração Asaas configurada.`,
    );
  }

  const config = await getCompanyAsaasIntegrationConfig(admin, companyId, {
    financialAccountId: account.id,
  });
  if (!isCompanyAsaasIntegrationReady(config) && resolved.source === 'company_default') {
    throw new CompanyAsaasIntegrationInactiveError();
  }

  const credentials = await loadAsaasApiKeyForFinancialAccount(
    admin,
    account.id,
    companyId,
    account.environment,
  );

  return {
    apiKey: credentials.apiKey,
    environment: credentials.environment,
    integrationId: credentials.integrationId,
    financialAccountId: credentials.financialAccountId,
  };
}

async function loadInstallment(
  admin: SupabaseClient,
  companyId: string,
  installmentId: string,
): Promise<InstallmentRow> {
  const { data, error } = await admin
    .from('finance_receipts')
    .select(FINANCE_RECEIPTS_CHARGE_SELECT)
    .eq('id', installmentId)
    .maybeSingle();

  if (error) throw new Error(error.message);
  if (!data) throw new Error('Parcela não encontrada.');

  const row = data as InstallmentRow;
  const grouped = await admin
    .from('finance_receipts')
    .select('schedule_group')
    .eq('id', installmentId)
    .maybeSingle();
  const scheduleGroup = isMissingScheduleGroupColumn(grouped.error)
    ? null
    : ((grouped.data as unknown as { schedule_group?: string | null } | null)?.schedule_group ?? null);
  if (grouped.error && !isMissingScheduleGroupColumn(grouped.error)) {
    throw new Error(grouped.error.message);
  }
  const projectId = row.project_id || row.sales?.project_id || null;
  const legacyGroupedSchedule =
    readReceiptScheduleGroup({ schedule_group: scheduleGroup }) !== 'LEGACY'
    && (await saleGroupedScheduleFollowsLegacyRules(admin, {
      saleId: row.sale_id,
      companyId: row.company_id || row.tenant_id || companyId,
    }));
  assertAsaasSeparateScheduleChargeAllowed({
    scheduleGroup,
    companyId: row.company_id || row.tenant_id,
    projectId,
    legacyGroupedSchedule,
  });
  const rowCompanyId = row.company_id || row.tenant_id;
  if (rowCompanyId && rowCompanyId !== companyId) {
    throw new Error('Parcela não pertence a esta empresa.');
  }
  const projectCompanyId = row.sales?.project_id && row.project_id && row.sales.project_id !== row.project_id;
  if (projectCompanyId) {
    throw new Error('Parcela não pertence ao empreendimento da venda.');
  }

  const status = String(row.status || '').toLowerCase();
  if (status === 'pago' || status === 'paid') {
    throw new Error('Parcela já está paga.');
  }
  if (status === 'cancelado' || status === 'canceled' || status === 'cancelled' || status === 'cancelada') {
    throw new Error('Parcela cancelada não gera cobrança.');
  }

  return {
    ...row,
    schedule_group: scheduleGroup,
    legacy_grouped_schedule: legacyGroupedSchedule,
    project_id: projectId,
  };
}

function resolvePayerDocument(customer: InstallmentRow['customers']): string {
  return resolveChargePayer(customer as Record<string, unknown> | null).documentDigits;
}

function assertPayerDocumentPresent(customer: InstallmentRow['customers']): string {
  const doc = resolvePayerDocument(customer);
  if (!isValidBrazilianTaxDocument(doc)) {
    const customerName = customer?.name?.trim() || 'Cliente';
    throw new CompanyAsaasCustomerDocumentMissingError(
      `Cadastro incompleto: informe o CPF ou CNPJ de "${customerName}" em Clientes antes de gerar a cobrança Asaas.`,
    );
  }
  return doc;
}

function buildChargeDescription(installment: InstallmentRow): string {
  return buildAsaasInstallmentChargeDescription({
    scheduleGroup: installment.legacy_grouped_schedule ? null : installment.schedule_group,
    installmentNumber: installment.installment_number,
    contractNumber: installment.sales?.contracts?.[0]?.contract_number,
  });
}

export async function createCompanyInstallmentCharge(
  admin: SupabaseClient,
  input: CreateCompanyInstallmentChargeInput,
): Promise<CompanyAsaasChargeResponse> {
  if (input.billingType === 'PIX') {
    return createCompanyPixCharge(admin, input);
  }
  return createCompanyBoletoCharge(admin, input);
}

export async function createCompanyPixCharge(
  admin: SupabaseClient,
  input: CreateCompanyInstallmentChargeInput,
): Promise<CompanyAsaasChargeResponse> {
  return createCompanyChargeWithBillingType(admin, input, 'PIX');
}

export async function createCompanyBoletoCharge(
  admin: SupabaseClient,
  input: CreateCompanyInstallmentChargeInput,
): Promise<CompanyAsaasChargeResponse> {
  return createCompanyChargeWithBillingType(admin, input, 'BOLETO');
}

/**
 * Consulta pela referência a cobrança de uma tentativa sem resposta e vincula se existir.
 * Nunca cria cobrança no Asaas.
 */
export async function recoverCompanyInstallmentCharge(
  admin: SupabaseClient,
  input: { companyId: string; installmentId: string; userId?: string | null },
): Promise<CompanyAsaasChargeResponse> {
  return createCompanyChargeWithBillingType(
    admin,
    { companyId: input.companyId, installmentId: input.installmentId, billingType: 'BOLETO', userId: input.userId },
    'BOLETO',
    'recover',
  );
}

async function createCompanyChargeWithBillingType(
  admin: SupabaseClient,
  input: CreateCompanyInstallmentChargeInput,
  billingType: 'PIX' | 'BOLETO',
  mode: 'emit' | 'recover' = 'emit',
): Promise<CompanyAsaasChargeResponse> {
  const installment = await loadInstallment(admin, input.companyId, input.installmentId);

  const { apiKey, environment, financialAccountId } = await resolveCompanyAsaasCredentials(
    admin,
    input.companyId,
    installment,
  );

  const existing = await getLatestCompanyAsaasChargeForInstallment(
    admin,
    input.companyId,
    input.installmentId,
  );
  try {
    const reusable = assertCanCreateCompanyAsaasCharge(existing);
    if (reusable) return reusable;
  } catch (err) {
    if (err instanceof Error && err.message === 'Esta parcela já foi paga.') {
      throw new CompanyAsaasChargePaidError(err.message);
    }
    throw err;
  }

  const amount = Number(installment.amount);
  const asaasBillingType = resolveAsaasApiBillingType(billingType);
  if (asaasBillingType !== 'PIX' && amount < ASAAS_BOLETO_MIN_AMOUNT) {
    throw new Error(
      `O valor mínimo para cobrança com boleto é R$ ${ASAAS_BOLETO_MIN_AMOUNT.toFixed(2).replace('.', ',')}.`,
    );
  }

  const splitStore = createSupabaseRevenueSplitStore(admin);
  const preparedSplit = await prepareAsaasCompanyChargeSplit({
    store: splitStore,
    companyId: input.companyId,
    saleId: installment.sale_id,
    installmentId: input.installmentId,
    grossAmount: amount,
    environment,
  });

  const dueDate = String(installment.due_date || '').split('T')[0];
  const customerName =
    resolveChargePayer(installment.customers as Record<string, unknown> | null).name ||
    'Cliente';
  const payerDocument = assertPayerDocumentPresent(installment.customers);
  const description = buildChargeDescription(installment);

  const saleEmissionReservation = await reserveSaleChargeEmission(admin, {
    companyId: input.companyId,
    saleId: String(installment.sale_id || ''),
    financeReceiptId: input.installmentId,
    provider: 'ASAAS',
  });

  const attemptPorts = createSupabaseAsaasChargeAttemptPorts(admin, {
    companyId: input.companyId,
    installmentId: input.installmentId,
    saleId: installment.sale_id,
    projectId: installment.project_id || null,
    scheduleGroup: installment.schedule_group || null,
  });
  // A consulta usa a chave da conta recebedora da parcela: cobrança de outra conta não aparece.
  const findRemote = async () => {
    const payments = await asaasCompanyListPaymentsByExternalReference(
      apiKey,
      environment,
      input.installmentId,
    );
    const selection = selectAsaasPaymentForInstallment(
      payments,
      { value: amount, dueDate },
      isActiveAsaasPaymentStatus,
    );
    if (selection.kind === 'none') return null;
    if (selection.kind === 'divergent') throw new AsaasChargeDivergentError(selection.reason);
    const paymentId = String(selection.payment.id || '').trim();
    const customerId = String(selection.payment.customer || '').trim();
    if (!customerId) throw new Error('Asaas não informou o cliente da cobrança encontrada.');
    const remoteDocument = await asaasCompanyGetCustomerDocument(apiKey, environment, customerId);
    if (!remoteDocument) throw new Error('Asaas não informou o CPF/CNPJ do cliente da cobrança encontrada.');
    if (remoteDocument !== payerDocument.replace(/\D/g, '')) {
      throw new AsaasChargeDivergentError(`cobrança ${paymentId} pertence a outro cliente (CPF/CNPJ diferente)`);
    }
    return { id: paymentId };
  };

  let guarded: { kind: 'created' | 'reused'; asaasPaymentId: string; result: Awaited<ReturnType<typeof asaasCompanyCreatePayment>> | null };
  if (mode === 'recover') {
    let outcome: AsaasAttemptRecoveryOutcome;
    try {
      outcome = await recoverAsaasChargeAttempt({ ...attemptPorts, findRemote });
    } catch (recoverError) {
      await completeSaleChargeEmission(admin, {
        reservationId: saleEmissionReservation.reservationId,
        ownerToken: saleEmissionReservation.ownerToken,
        success: false,
        error: recoverError instanceof Error ? recoverError.message : 'falha na recuperação',
      });
      throw recoverError;
    }
    if (outcome.kind !== 'linked') {
      await completeSaleChargeEmission(admin, {
        reservationId: saleEmissionReservation.reservationId,
        ownerToken: saleEmissionReservation.ownerToken,
        success: false,
        error: `recuperação: ${outcome.kind}`,
      });
      throw new CompanyAsaasChargeRecoveryPendingError(outcome);
    }
    guarded = { kind: 'reused', asaasPaymentId: outcome.asaasPaymentId, result: null };
  } else try {
    guarded = await runGuardedAsaasCreate({
      ...attemptPorts,
      findRemote,
      createRemote: async ({ recordRemoteId }) => {
        const customerId = await asaasCompanyFindOrCreateCustomer(apiKey, environment, {
          name: customerName,
          cpfCnpj: payerDocument,
          email: installment.customers?.email || undefined,
          externalReference: input.companyId,
        });
        const created = await asaasCompanyCreatePayment(apiKey, environment, {
          customerId,
          billingType: asaasBillingType,
          value: amount,
          dueDate,
          description,
          externalReference: input.installmentId,
          split: preparedSplit.remoteSplits.length ? preparedSplit.remoteSplits : undefined,
        }, { onPaymentCreated: recordRemoteId });
        return { id: String(created.payment.id || ''), result: created };
      },
    });
  } catch (asaasError) {
    await completeSaleChargeEmission(admin, {
      reservationId: saleEmissionReservation.reservationId,
      ownerToken: saleEmissionReservation.ownerToken,
      success: false,
      error: asaasError instanceof Error ? asaasError.message : 'falha Asaas',
    });
    throw asaasError;
  }

  const alreadyStored = await getCompanyAsaasChargeByPaymentId(
    admin,
    input.companyId,
    guarded.asaasPaymentId,
  );
  if (alreadyStored) {
    await completeSaleChargeEmission(admin, {
      reservationId: saleEmissionReservation.reservationId,
      ownerToken: saleEmissionReservation.ownerToken,
      success: true,
    });
    return alreadyStored;
  }

  const recovered = guarded.result
    ? guarded.result
    : await asaasCompanyEnrichPaymentArtifacts(apiKey, environment, guarded.asaasPaymentId, {
        billingType: asaasBillingType,
      });
  const payment = recovered.payment;
  if (!payment.id) throw new Error('Asaas Company não retornou cobrança.');

  const storedBillingType = resolveStoredCompanyBillingType(billingType, payment.billingType);

  const inserted = await insertCompanyAsaasCharge(admin, {
    companyId: input.companyId,
    customerId: installment.customer_id,
    saleId: installment.sale_id,
    installmentId: input.installmentId,
    asaasPaymentId: payment.id,
    billingType: storedBillingType,
    status: mapAsaasPaymentStatusToCompanyCharge(payment.status),
    value: amount,
    dueDate,
    invoiceUrl: payment.invoiceUrl ?? null,
    bankSlipUrl: payment.bankSlipUrl ?? null,
    bankSlipIdentification: recovered.bankSlipIdentification,
    pixQrCode: recovered.pixQrCode || null,
    pixCopyPaste: recovered.pixCopyPaste || null,
    financialAccountId,
    scheduleGroup: installment.schedule_group || null,
    rawPayload: {
      ...(payment as Record<string, unknown>),
      svScheduleGroup: installment.schedule_group || null,
      svIdempotencyKey: `asaas-company:${input.companyId}:${input.installmentId}`,
    },
  });

  if (preparedSplit.enabled) {
    await attachAsaasChargeToSplitLegs({
      store: splitStore,
      companyId: input.companyId,
      installmentId: input.installmentId,
      chargeId: inserted.id,
      payment,
    });
  }

  await completeSaleChargeEmission(admin, {
    reservationId: saleEmissionReservation.reservationId,
    ownerToken: saleEmissionReservation.ownerToken,
    success: true,
  });
  return inserted;
}

export async function getCompanyChargeStatus(
  admin: SupabaseClient,
  companyId: string,
  chargeId: string,
): Promise<CompanyAsaasChargeResponse> {
  const { data, error } = await admin
    .from('company_asaas_charges')
    .select('*')
    .eq('id', chargeId)
    .eq('company_id', companyId)
    .maybeSingle();

  if (error) throw new Error(error.message);
  if (!data) throw new Error('Cobrança não encontrada.');

  const existingRow = data as CompanyAsaasChargeRow;
  const financialAccountId = await resolveExistingChargeFinancialAccountId(
    admin,
    companyId,
    existingRow.financial_account_id,
  );

  const { apiKey, environment } = await resolveCompanyAsaasCredentialsFromAccountId(
    admin,
    companyId,
    financialAccountId,
  );

  let enriched: Awaited<ReturnType<typeof asaasCompanyEnrichPaymentArtifacts>>;
  try {
    enriched = await asaasCompanyEnrichPaymentArtifacts(
      apiKey,
      environment,
      existingRow.asaas_payment_id,
      {
        billingType: existingRow.billing_type,
        existingPixCopy: existingRow.pix_copy_paste,
      },
    );
  } catch (err) {
    if (isAsaasNotFoundError(err)) {
      // Nunca apaga vínculo local — sinaliza mismatch de ambiente / chave.
      throw new CompanyAsaasEnvironmentMismatchError(
        `Cobrança ${existingRow.asaas_payment_id} não encontrada no ambiente ${environment}. ` +
          'O vínculo local foi preservado. Verifique se a API Key/ambiente corresponde à cobrança original.',
        {
          asaasPaymentId: existingRow.asaas_payment_id,
          chargeId: chargeId,
        },
      );
    }
    throw err;
  }

  const payment = enriched.payment;

  const mappedRemote = mapAsaasPaymentStatusToCompanyCharge(payment.status);
  const mappedStatus = resolveSafeSyncedChargeStatus({
    localStatus: existingRow.status,
    remoteMappedStatus: mappedRemote,
  });
  const paidAtSafe = shouldPreserveLocalPaidAt({
    localStatus: existingRow.status,
    nextStatus: mappedStatus,
    localPaidAt: existingRow.paid_at,
    remotePaidAt:
      payment.paymentDate || payment.clientPaymentDate || null,
  });

  const updated = await updateCompanyAsaasCharge(admin, chargeId, companyId, {
    status: mappedStatus,
    invoiceUrl: payment.invoiceUrl ?? existingRow.invoice_url ?? null,
    bankSlipUrl: payment.bankSlipUrl ?? existingRow.bank_slip_url ?? null,
    bankSlipIdentification:
      enriched.bankSlipIdentification ?? existingRow.bank_slip_identification ?? null,
    pixQrCode: enriched.pixQrCode || existingRow.pix_qr_code || null,
    pixCopyPaste: enriched.pixCopyPaste || existingRow.pix_copy_paste || null,
    rawPayload: payment as Record<string, unknown>,
    paidAt: paidAtSafe,
  });

  await syncChargeRevenueSplitLegsFromAsaasPayment({
    store: createSupabaseRevenueSplitStore(admin),
    companyId,
    chargeId,
    payment,
    chargePaid: mappedStatus === 'PAID',
  });

  if (mappedStatus === 'PAID') {
    const paidAt =
      payment.paymentDate || payment.clientPaymentDate || new Date().toISOString();
    await ensureCompanyAsaasInstallmentReconciled(admin, companyId, updated.installmentId, {
      asaasPaymentId: payment.id || (data as { asaas_payment_id: string }).asaas_payment_id,
      eventType: 'MANUAL_STATUS_SYNC',
      paidAt,
      paymentPayload: payment as Record<string, unknown>,
      paymentDate: payment.paymentDate ?? null,
      creditedDate: payment.creditDate ?? payment.estimatedCreditDate ?? null,
    });
    const refreshed = await getLatestCompanyAsaasChargeForInstallment(
      admin,
      companyId,
      updated.installmentId,
    );
    return refreshed ?? updated;
  }

  return updated;
}

export async function getCompanyChargeStatusByInstallment(
  admin: SupabaseClient,
  companyId: string,
  installmentId: string,
): Promise<CompanyAsaasChargeResponse | null> {
  const charge = await getLatestCompanyAsaasChargeForInstallment(admin, companyId, installmentId);
  if (!charge) return null;
  if (charge.status === 'CANCELLED') return charge;

  if (charge.status === 'PAID') {
    await ensureCompanyAsaasInstallmentReconciled(admin, companyId, installmentId, {
      asaasPaymentId: charge.asaasPaymentId,
      eventType: 'INSTALLMENT_RECONCILE_PREFETCH',
      paidAt: charge.paidAt,
    });
  }

  try {
    return await getCompanyChargeStatus(admin, companyId, charge.id);
  } catch (err) {
    if (charge.status === 'PAID') {
      await ensureCompanyAsaasInstallmentReconciled(admin, companyId, installmentId, {
        asaasPaymentId: charge.asaasPaymentId,
        eventType: 'MANUAL_STATUS_SYNC_FALLBACK',
        paidAt: charge.paidAt,
      });
      return (
        (await getLatestCompanyAsaasChargeForInstallment(admin, companyId, installmentId)) ??
        charge
      );
    }
    // 404/ambiente: propaga erro tipado — NÃO apaga vínculo; bulk marca failed com mensagem clara.
    throw err;
  }
}

export async function regenerateCompanyInstallmentCharge(
  admin: SupabaseClient,
  input: CreateCompanyInstallmentChargeInput,
): Promise<CompanyAsaasChargeResponse> {
  const existing = await getLatestCompanyAsaasChargeForInstallment(
    admin,
    input.companyId,
    input.installmentId,
  );

  try {
    assertCanRegenerateCompanyAsaasCharge(existing);
  } catch (err) {
    if (err instanceof Error && err.message === 'Esta parcela já foi paga.') {
      throw new CompanyAsaasChargePaidError(err.message);
    }
    throw err;
  }

  if (existing && isActiveCompanyAsaasChargeStatus(existing.status)) {
    await cancelCompanyCharge(admin, input.companyId, existing.id);
  }

  return createCompanyChargeWithBillingType(admin, input, input.billingType);
}

export async function getCompanyAsaasChargeDashboardSummary(
  admin: SupabaseClient,
  companyId: string,
): Promise<CompanyAsaasChargeSummary> {
  const { count, error } = await admin
    .from('company_asaas_charges')
    .select('*', { count: 'exact', head: true })
    .eq('company_id', companyId);

  if (error) throw new Error(error.message);

  const pending = await listPendingCompanyAsaasCharges(admin, companyId);
  return {
    totalCharges: count ?? 0,
    pendingCount: pending.length,
    openValue: pending.reduce((sum, charge) => sum + Number(charge.value || 0), 0),
  };
}

export async function cancelCompanyCharge(
  admin: SupabaseClient,
  companyId: string,
  chargeId: string,
): Promise<CompanyAsaasChargeResponse> {
  const { data, error } = await admin
    .from('company_asaas_charges')
    .select('asaas_payment_id, status, financial_account_id')
    .eq('id', chargeId)
    .eq('company_id', companyId)
    .maybeSingle();

  if (error) throw new Error(error.message);
  if (!data) throw new Error('Cobrança não encontrada.');
  if ((data as { status: string }).status === 'PAID') {
    throw new Error('Cobrança já paga — cancelamento não permitido.');
  }

  const financialAccountId = await resolveExistingChargeFinancialAccountId(
    admin,
    companyId,
    (data as { financial_account_id?: string | null }).financial_account_id,
  );

  const { apiKey, environment } = await resolveCompanyAsaasCredentialsFromAccountId(
    admin,
    companyId,
    financialAccountId,
  );
  try {
    await asaasCompanyCancelPayment(
      apiKey,
      environment,
      (data as { asaas_payment_id: string }).asaas_payment_id,
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.toLowerCase().includes('404') && !msg.toLowerCase().includes('not found')) {
      throw err;
    }
  }

  const updated = await updateCompanyAsaasCharge(admin, chargeId, companyId, {
    status: 'CANCELLED',
  });
  await setChargeRevenueSplitLegsStatus({
    store: createSupabaseRevenueSplitStore(admin),
    companyId,
    chargeId,
    status: 'CANCELLED',
  });
  return updated;
}

export async function syncCompanyCharges(
  admin: SupabaseClient,
  companyId: string,
): Promise<{ synced: number; updated: number }> {
  const pending = await listPendingCompanyAsaasCharges(admin, companyId);
  let updated = 0;
  for (const charge of pending) {
    const refreshed = await getCompanyChargeStatus(admin, companyId, charge.id);
    if (refreshed.status !== charge.status) updated += 1;
  }
  return { synced: pending.length, updated };
}

export async function reconcileCompanyAsaasPaidCharge(
  admin: SupabaseClient,
  companyId: string,
  asaasPaymentId: string,
  options?: {
    paidAt?: string | null;
    userId?: string | null;
    eventType?: string | null;
    paymentDate?: string | null;
    creditedDate?: string | null;
    paymentPayload?: Record<string, unknown> | null;
    installmentId?: string | null;
  },
): Promise<{ ok: boolean; duplicate: boolean; chargeId?: string; cashMovementId?: string }> {
  const result = await executeCompanyAsaasPaymentReconciliation(admin, {
    companyId,
    asaasPaymentId,
    installmentId: options?.installmentId ?? null,
    paidAt: options?.paidAt,
    userId: options?.userId,
    eventType: options?.eventType,
    paymentDate: options?.paymentDate,
    creditedDate: options?.creditedDate,
    paymentPayload: options?.paymentPayload,
  });

  return {
    ok: result.ok,
    duplicate: result.duplicate,
    chargeId: result.chargeId,
    cashMovementId: result.cashMovementId,
  };
}

/** Garante resposta segura — nunca incluir segredos ou raw_payload completo na API pública. */
export function assertCompanyAsaasChargeResponseSafe(response: CompanyAsaasChargeResponse): void {
  const forbidden = ['apiKey', 'access_token', 'encrypted_payload', 'raw_payload'];
  const json = JSON.stringify(response);
  for (const key of forbidden) {
    if (json.includes(`"${key}"`)) {
      throw new Error(`Resposta de cobrança expõe campo proibido: ${key}`);
    }
  }
}
