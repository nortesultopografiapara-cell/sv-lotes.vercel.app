/**
 * Emissão nova de cobrança C6.
 * O POST /v1/bank_slips/ não é mais usado. O motor é o Bolepix v2,
 * e a chamada real só existe para a parcela nomeada. Consulta e PDF de cobrança
 * histórica continuam na leitura v1.
 */

import { createHash } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { resolveChargePayer } from '@/lib/buyerLegalEntity';
import {
  isC6EmissionActivated,
  isC6SettlementActivated,
  readC6BolepixActivationRequested,
} from '@/lib/banking/c6/c6EmissionAuthorization';
import {
  executeC6BankSlipGet,
  executeC6BankSlipPdf,
  type C6BoletoExecuteOptions,
  type C6BoletoFetchFn,
} from '@/lib/banking/c6/c6BoletoClient';
import { executeC6BolepixV2Get, executeC6BolepixV2Pdf, C6BolepixV2LiveDisabledError } from '@/lib/banking/c6/c6BolepixV2Client';
import {
  c6BolepixV2PaymentsToV1SlipShape,
  planC6BolepixV2PaymentListWindow,
} from '@/lib/banking/c6/c6BolepixV2List';
import {
  upsertC6BolepixBankCharge,
  upsertC6BolepixOfficialRecord,
} from '@/lib/banking/c6/c6BolepixV2Persist';
import {
  listC6BolepixV2Charges,
  postC6BolepixV2Charge,
  readC6BolepixV2Charge,
  type C6BolepixV2HttpPlan,
} from '@/lib/banking/c6/c6BolepixV2Transport';
import {
  C6_BOLEPIX_PREPARED_EMISSION_HELD,
  C6_BOLEPIX_PREPARED_HOLD_MESSAGE,
  C6_BOLEPIX_V2_BLOCK_QUERY_SETTLEMENT,
  C6_BOLEPIX_V2_COMMERCIAL_MODE,
  isC6BolepixV2ArchivedReceipt,
  isC6BolepixV2BlockedReference,
  isC6BolepixV2HomologBankSlipOnly,
  isC6BolepixV2LiveReceipt,
  isC6BolepixV2ReceiptCandidate,
  isC6BolepixV2SettlementPermitted,
  isC6BolepixV2SettlementReleasedReceipt,
} from '@/lib/banking/c6/c6BolepixV2OpenApi';
import {
  buildC6BolepixV2BankSlipOnlyBody,
  C6BolepixPixKeyRequiredError,
  c6BolepixV2ReferenceForInstallment,
} from '@/lib/banking/c6/c6BolepixV2Emission';
import {
  c6BolepixV2Endpoint,
  c6BolepixV2MayCallBank,
  c6BolepixV2PayloadFromSealedKey,
  completionForC6BolepixV2,
  captureC6BankDiagnostic,
  describeC6BolepixV2Outcome,
  type C6BankDiagnostic,
} from '@/lib/banking/c6/c6BolepixV2Issue';
import { c6BolepixRequestFingerprint } from '@/lib/banking/c6/c6BolepixV2Reservation';
import { reconcileC6BolepixV2Query, readC6BolepixV2Payments } from '@/lib/banking/c6/c6BolepixV2Reconcile';
import { C6EmissionNotHomologatedError } from '@/lib/banking/c6/c6EmitGuard';
import type { C6AuthCredentials, C6AuthFetchFn } from '@/lib/banking/c6/c6AuthClient';
import { loadC6SecretsForGrantedOperation, loadC6SecretsForIntegration } from '@/lib/banking/c6/c6ConfigRepository';
import {
  C6_BOLEPIX_OFFICIAL_SPEC_IN_REPO,
  c6PixCopyPasteFromBankSlip,
} from '@/lib/banking/c6/c6BolepixContract';
import { readOfficialC6BankSlip, settleC6PaidSlip, type C6SettlementResult } from '@/lib/banking/c6/c6PaymentSettlement';
import { restoreC6Homolog017OfficialPixIfMissing } from '@/lib/banking/c6/c6Homolog017PixRestore';
import { buildC6BankSlipCreateBody } from '@/lib/banking/c6/c6BoletoValidation';
import type { BankEnvironment } from '@/lib/banking/types';

export type C6InstallmentEmitResult = {
  emitted: boolean;
  reused: boolean;
  duplicate: boolean;
  needsReconciliation: boolean;
  bankSlipId: string | null;
  digitableLine: string | null;
  barCode: string | null;
  pixCopyPaste: string | null;
  bolepixSpecInRepo: false;
  amount: number;
  dueDate: string;
  installmentId: string;
  companyId: string;
  message: string;
  outcome?: 'succeeded' | 'rejected' | 'authentication' | 'configuration' | 'timeout' | 'uncertain' | 'waiting';
  httpStatus?: number | null;
  bankCode?: string | null;
  stage?: string | null;
  externalReference?: string | null;
  traceId?: string | null;
  bankDiagnostic?: C6BankDiagnostic | null;
};

export type C6InstallmentChargeOptions = {
  allowSimulatedHttp?: boolean;
  fetchFn?: C6BoletoFetchFn;
  authFetchFn?: C6AuthFetchFn;
  credentials?: C6AuthCredentials;
  transportRequest?: (plan: C6BolepixV2HttpPlan) => Promise<{ status: number; bodyText: string; contentType?: string | null }>;
  now?: Date;
  /** Operador da sessão — usado só para gravar tentativa inédita na allowlist de homologação. */
  authorizedByUserId?: string;
  /** false = consulta bancária sem settleC6PaidSlip (auditoria / purpose=status). */
  settle?: boolean;
  /**
   * Origem da liquidação.
   * Com BLOCK_QUERY_SETTLEMENT: só `webhook` (principal) ou `sweep` (recuperação).
   */
  settlementSource?: 'webhook' | 'query' | 'sweep';
};

function resolveC6QuerySettleAllowed(options?: C6InstallmentChargeOptions): boolean {
  if (options?.settle === false) return false;
  if (C6_BOLEPIX_V2_BLOCK_QUERY_SETTLEMENT) {
    return (
      options?.settlementSource === 'webhook' || options?.settlementSource === 'sweep'
    );
  }
  return options?.settle !== false;
}

function clean(value: unknown): string {
  return String(value || '').trim();
}

export function c6ExternalReferenceForInstallment(installmentId: string): string {
  const compact = clean(installmentId).replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
  return compact.slice(-10);
}

export function c6BoletoRequestFingerprint(input: {
  amount: number;
  dueDate: string;
  taxId: string;
  reference: string;
}): string {
  const canonical = JSON.stringify({
    amount: Number(input.amount).toFixed(2),
    dueDate: input.dueDate,
    taxId: input.taxId.replace(/\D/g, ''),
    reference: input.reference,
  });
  return createHash('sha256').update(canonical).digest('hex');
}

function dueDateOf(value: unknown): string {
  return clean(value).slice(0, 10);
}

function simulated(options?: C6InstallmentChargeOptions): boolean {
  return options?.allowSimulatedHttp === true && typeof options.fetchFn === 'function';
}

async function claimUnsentBolepixReservation(
  admin: SupabaseClient,
  companyId: string,
  integrationId: string,
  installmentId: string,
): Promise<boolean> {
  const { data, error } = await admin
    .from('c6_bolepix_reservations')
    .update({ status: 'PROCESSING', updated_at: new Date().toISOString() })
    .eq('company_id', companyId)
    .eq('integration_id', integrationId)
    .eq('finance_receipt_id', installmentId)
    .eq('status', 'RESERVED')
    .is('c6_charge_id', null)
    .is('last_http_status', null)
    .select('id');
  if (error) throw new Error('Não foi possível reservar o Bolepix.');
  return Array.isArray(data) && data.length === 1;
}

async function releaseUnsentBolepixReservation(
  admin: SupabaseClient,
  companyId: string,
  integrationId: string,
  installmentId: string,
): Promise<void> {
  await admin
    .from('c6_bolepix_reservations')
    .update({ status: 'RESERVED', updated_at: new Date().toISOString() })
    .eq('company_id', companyId)
    .eq('integration_id', integrationId)
    .eq('finance_receipt_id', installmentId)
    .eq('status', 'PROCESSING')
    .is('c6_charge_id', null)
    .is('last_http_status', null);
}

async function loadOpenBolepixAttempt(
  admin: SupabaseClient,
  companyId: string,
  installmentId: string,
): Promise<Record<string, unknown> | null> {
  const result = await admin
    .from('c6_bolepix_attempts')
    .select('id, status, c6_charge_id, last_http_status, external_reference_id')
    .eq('company_id', companyId)
    .eq('finance_receipt_id', installmentId);
  if (result.error) {
    const message = String(result.error.message || '');
    if (/c6_bolepix_attempts|does not exist|schema cache|Could not find the table/i.test(message)) return null;
    throw new Error('Não foi possível verificar a tentativa Bolepix.');
  }
  const rows = Array.isArray(result.data) ? result.data : [];
  return (
    rows.find((row) =>
      ['RESERVED', 'PROCESSING', 'SUCCEEDED', 'UNKNOWN'].includes(clean((row as { status?: string }).status).toUpperCase()),
    ) || null
  ) as Record<string, unknown> | null;
}

async function claimPreparedBolepixAttempt(
  admin: SupabaseClient,
  companyId: string,
  integrationId: string,
  installmentId: string,
): Promise<boolean> {
  const claimed = await admin.rpc('claim_c6_bolepix_attempt', {
    p_company_id: companyId,
    p_integration_id: integrationId,
    p_finance_receipt_id: installmentId,
  });
  if (claimed.error) throw new Error('Não foi possível reservar a nova tentativa.');
  return claimed.data?.accepted === true;
}

async function releasePreparedBolepixAttempt(
  admin: SupabaseClient,
  companyId: string,
  integrationId: string,
  installmentId: string,
): Promise<void> {
  await admin
    .from('c6_bolepix_attempts')
    .update({ status: 'RESERVED', updated_at: new Date().toISOString() })
    .eq('company_id', companyId)
    .eq('integration_id', integrationId)
    .eq('finance_receipt_id', installmentId)
    .eq('status', 'PROCESSING')
    .is('c6_charge_id', null)
    .is('last_http_status', null);
}

async function loadReceipt(admin: SupabaseClient, companyId: string, installmentId: string) {
  const { data, error } = await admin
    .from('finance_receipts')
    .select('id, company_id, tenant_id, sale_id, customer_id, financial_account_id, amount, due_date, status, installment_number')
    .eq('id', installmentId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!data?.id) throw new Error('Parcela não encontrada.');
  const owner = clean(data.company_id || data.tenant_id);
  if (owner !== companyId) throw new Error('Parcela de outra empresa.');
  return data;
}

async function existingCharge(admin: SupabaseClient, companyId: string, installmentId: string) {
  const { data, error } = await admin
    .from('bank_charges')
    .select('*')
    .eq('company_id', companyId)
    .eq('provider', 'C6')
    .eq('finance_receipt_id', installmentId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return data || null;
}

export async function emitC6InstallmentBoleto(
  admin: SupabaseClient,
  companyId: string,
  installmentId: string,
  options?: C6InstallmentChargeOptions,
): Promise<C6InstallmentEmitResult> {
  const live = !simulated(options);
  if (live && !isC6BolepixV2ReceiptCandidate(companyId, installmentId)) {
    throw new C6EmissionNotHomologatedError();
  }

  const receipt = await loadReceipt(admin, companyId, installmentId);
  if (clean(receipt.status).toLowerCase() === 'pago') {
    throw new Error('Parcela já está paga.');
  }
  const amount = Number(receipt.amount);
  const dueDate = dueDateOf(receipt.due_date);
  const original = { amount: receipt.amount, dueDate: receipt.due_date };

  const accountId = clean(receipt.financial_account_id);
  const { data: account, error: accountError } = await admin
    .from('company_financial_accounts')
    .select('id, company_id, bank_integration_id, active')
    .eq('id', accountId)
    .eq('company_id', companyId)
    .maybeSingle();
  if (accountError) throw new Error(accountError.message);
  if (!account?.bank_integration_id) throw new Error('A parcela não tem conta financeira C6.');
  if (account.active === false) {
    throw new Error('A chave Pix precisa da conta beneficiária vinculada a esta integração C6. CNPJ igual não basta.');
  }

  const { data: integration, error: integrationError } = await admin
    .from('bank_integrations')
    .select('id, company_id, provider, environment, metadata')
    .eq('id', account.bank_integration_id)
    .eq('company_id', companyId)
    .maybeSingle();
  if (integrationError) throw new Error(integrationError.message);
  if (clean(integration?.provider).toUpperCase() !== 'C6') {
    throw new Error('A conta financeira não é do C6 Bank.');
  }

  // Comercial: sem UUID no código, mas exige emission_enabled da própria empresa.
  // Homologação nomeada (RELEASED_RECEIPTS) continua pelo caminho LiveReceipt.
  if (live) {
    const { C6_BOLEPIX_V2_COMMERCIAL_MODE, C6_BOLEPIX_V2_RELEASED_RECEIPTS } = await import(
      '@/lib/banking/c6/c6BolepixV2OpenApi'
    );
    const namedHomolog = C6_BOLEPIX_V2_RELEASED_RECEIPTS.some(
      (row) =>
        row.companyId === companyId &&
        row.integrationId === clean(integration.id) &&
        row.receiptId === installmentId,
    );
    if (C6_BOLEPIX_V2_COMMERCIAL_MODE === true && !namedHomolog) {
      const activated = await isC6EmissionActivated(admin, companyId);
      if (!activated) {
        throw new C6EmissionNotHomologatedError(
          'Emissão C6 desativada para esta empresa. Ative emission_enabled após validar credenciais próprias.',
        );
      }
    }
  }

  const { data: customer, error: customerError } = await admin
    .from('customers')
    .select('id, company_id, name, cpf_cnpj, document, email, address, address_number, neighborhood, city, state, state_uf, cep, zip_code')
    .eq('id', receipt.customer_id)
    .eq('company_id', companyId)
    .maybeSingle();
  if (customerError) throw new Error(customerError.message);
  if (!customer?.id) throw new Error('Pagador não encontrado nesta empresa.');
  const payer = resolveChargePayer(customer as Record<string, unknown>);
  const reference = c6ExternalReferenceForInstallment(installmentId);
  const state = clean(customer.state_uf || customer.state).toUpperCase();
  const zip = clean(customer.cep || customer.zip_code).replace(/\D/g, '');

  const current = await existingCharge(admin, companyId, installmentId);
  let resumeUnsent = false;
  let preparedAttempt: { id: string; external_reference_id: string } | null = null;
  const bolepixReservation = await admin
    .from('c6_bolepix_reservations')
    .select('id, status, c6_charge_id, retry_allowed, external_reference_id, last_http_status')
    .eq('company_id', companyId)
    .eq('finance_receipt_id', installmentId)
    .maybeSingle();
  if (bolepixReservation.error) {
    const reservationError = String(bolepixReservation.error.message || '');
    if (!/c6_bolepix_reservations|does not exist|schema cache|Could not find the table/i.test(reservationError)) {
      throw new Error('Não foi possível verificar a reserva Bolepix.');
    }
  } else if (bolepixReservation.data?.id) {
    const reservedStatus = clean(bolepixReservation.data.status).toUpperCase();
    const chargeId = clean(bolepixReservation.data.c6_charge_id);
    const httpStatus = bolepixReservation.data.last_http_status;
    const uncertain =
      reservedStatus === 'UNKNOWN' ||
      reservedStatus === 'PROCESSING' ||
      Boolean(chargeId && reservedStatus !== 'SUCCEEDED');
    const unsent = reservedStatus === 'RESERVED' && !chargeId && httpStatus == null;
    if (reservedStatus === 'FAILED' && !chargeId) {
      const openAttempt = await loadOpenBolepixAttempt(admin, companyId, installmentId);
      if (
        openAttempt &&
        clean(openAttempt.status).toUpperCase() === 'RESERVED' &&
        !clean(openAttempt.c6_charge_id) &&
        openAttempt.last_http_status == null
      ) {
        preparedAttempt = {
          id: clean(openAttempt.id),
          external_reference_id: clean(openAttempt.external_reference_id),
        };
      } else if (openAttempt) {
        return {
          emitted: false,
          reused: false,
          duplicate: true,
          needsReconciliation: true,
          bankSlipId: clean(openAttempt.c6_charge_id) || null,
          digitableLine: null,
          barCode: null,
          pixCopyPaste: null,
          bolepixSpecInRepo: C6_BOLEPIX_OFFICIAL_SPEC_IN_REPO,
          amount,
          dueDate,
          installmentId,
          companyId,
          message: 'Há uma tentativa Bolepix em aberto ou com resultado incerto. Nenhuma nova emissão foi feita.',
        };
      } else if (
        isC6BolepixV2LiveReceipt(companyId, clean(integration.id), installmentId) &&
        clean(options?.authorizedByUserId)
      ) {
        // Tentativa 1 recusada (ex.: e-mail) + título ausente no banco → prepara referência inédita na allowlist.
        const { prepareC6BolepixAttempt } = await import('@/lib/banking/c6/c6BolepixAttempt');
        const prepared = await prepareC6BolepixAttempt(
          admin,
          companyId,
          installmentId,
          clean(options?.authorizedByUserId),
          options,
        );
        if (!prepared.prepared) {
          return {
            emitted: false,
            reused: false,
            duplicate: true,
            needsReconciliation: true,
            bankSlipId: null,
            digitableLine: null,
            barCode: null,
            pixCopyPaste: null,
            bolepixSpecInRepo: C6_BOLEPIX_OFFICIAL_SPEC_IN_REPO,
            amount,
            dueDate,
            installmentId,
            companyId,
            message: prepared.message,
          };
        }
        const nextAttempt = await loadOpenBolepixAttempt(admin, companyId, installmentId);
        if (
          !nextAttempt ||
          clean(nextAttempt.status).toUpperCase() !== 'RESERVED' ||
          clean(nextAttempt.c6_charge_id) ||
          nextAttempt.last_http_status != null
        ) {
          return {
            emitted: false,
            reused: false,
            duplicate: true,
            needsReconciliation: true,
            bankSlipId: null,
            digitableLine: null,
            barCode: null,
            pixCopyPaste: null,
            bolepixSpecInRepo: C6_BOLEPIX_OFFICIAL_SPEC_IN_REPO,
            amount,
            dueDate,
            installmentId,
            companyId,
            message: 'A nova tentativa não ficou disponível para emissão. Nenhuma emissão foi feita.',
          };
        }
        preparedAttempt = {
          id: clean(nextAttempt.id),
          external_reference_id: clean(nextAttempt.external_reference_id),
        };
      }
    }
    if (!unsent && !preparedAttempt) {
      return {
        emitted: false,
        reused: reservedStatus === 'SUCCEEDED',
        duplicate: true,
        needsReconciliation: uncertain || reservedStatus === 'FAILED' || reservedStatus === 'UNKNOWN',
        bankSlipId: chargeId || null,
        digitableLine: null,
        barCode: null,
        pixCopyPaste: null,
        bolepixSpecInRepo: C6_BOLEPIX_OFFICIAL_SPEC_IN_REPO,
        amount,
        dueDate,
        installmentId,
        companyId,
        message:
          reservedStatus === 'FAILED'
            ? 'A referência anterior permanece arquivada. Prepare uma nova tentativa com referência inédita. Nenhuma emissão foi feita.'
            : uncertain
              ? 'O resultado desta cobrança está incerto. Nenhuma nova emissão foi feita.'
              : 'Esta parcela já tem reserva Bolepix v2.',
      };
    }
    if (unsent) resumeUnsent = true;
  }
  if (clean(current?.external_id)) {
    return {
      emitted: false,
      reused: true,
      duplicate: true,
      needsReconciliation: false,
      bankSlipId: clean(current.external_id),
      digitableLine: clean(current.digitable_line) || null,
      barCode: clean(current.barcode) || null,
      pixCopyPaste: c6PixCopyPasteFromBankSlip(current),
      bolepixSpecInRepo: C6_BOLEPIX_OFFICIAL_SPEC_IN_REPO,
      amount,
      dueDate,
      installmentId,
      companyId,
      message: 'Boleto C6 já vinculado a esta parcela.',
    };
  }

  if (preparedAttempt && C6_BOLEPIX_PREPARED_EMISSION_HELD) {
    const preparedRef = clean(preparedAttempt.external_reference_id);
    const liveHomolog =
      isC6BolepixV2LiveReceipt(companyId, clean(integration.id), installmentId) &&
      !isC6BolepixV2BlockedReference(preparedRef);
    const { C6_BOLEPIX_V2_COMMERCIAL_MODE: commercialMode } = await import(
      '@/lib/banking/c6/c6BolepixV2OpenApi'
    );
    const commercialReady =
      commercialMode === true &&
      !isC6BolepixV2BlockedReference(preparedRef) &&
      (await isC6EmissionActivated(admin, companyId));
    // Hold global preserva refs bloqueadas; homologação nomeada ou empresa comercial ativada podem seguir.
    if (!liveHomolog && !commercialReady) {
      return {
        emitted: false,
        reused: false,
        duplicate: false,
        needsReconciliation: false,
        bankSlipId: null,
        digitableLine: null,
        barCode: null,
        pixCopyPaste: null,
        bolepixSpecInRepo: C6_BOLEPIX_OFFICIAL_SPEC_IN_REPO,
        amount,
        dueDate,
        installmentId,
        companyId,
        message: C6_BOLEPIX_PREPARED_HOLD_MESSAGE,
      };
    }
  }

  const environment = clean(integration.environment).toUpperCase() as BankEnvironment;
  if (environment !== 'SANDBOX' && environment !== 'PRODUCTION') {
    throw new Error('Ambiente C6 inválido.');
  }
  buildC6BankSlipCreateBody(
    {
      companyId,
      environment,
      external_reference_id: reference,
      amount,
      due_date: dueDate,
      payer: {
        name: payer.name,
        tax_id: payer.documentDigits,
        email: clean(customer.email).toLowerCase() || undefined,
        address: {
          street: clean(customer.address),
          number: clean(customer.address_number),
          city: clean(customer.city),
          state,
          zip_code: zip,
        },
      },
    },
    options?.now,
  );
  if (receipt.amount !== original.amount || receipt.due_date !== original.dueDate) {
    throw new Error('A emissão C6 alteraria valor ou vencimento da parcela.');
  }
  if (isC6BolepixV2ArchivedReceipt(companyId, installmentId)) {
    throw new Error('Esta parcela permanece arquivada. Nenhuma nova emissão C6 é permitida.');
  }
  const street = clean(customer.address);
  const number = clean(customer.address_number);
  const addressLine = street.includes(number) ? street : `${street}, ${number}`.trim();
  const bolepixReference = preparedAttempt
    ? preparedAttempt.external_reference_id
    : c6BolepixV2ReferenceForInstallment(installmentId);
  if (isC6BolepixV2BlockedReference(bolepixReference)) {
    throw new Error('A referência externa desta tentativa permanece bloqueada.');
  }
  const payerInput = {
    name: payer.name,
    taxId: payer.documentDigits,
    email: clean(customer.email).toLowerCase() || undefined,
    address: addressLine,
    neighborhood: clean(customer.neighborhood),
    city: clean(customer.city),
    state,
    zipCode: zip,
  };
  const description = `Parcela ${clean(receipt.installment_number) || ''}`.trim().slice(0, 100);
  const bankSlipOnly = isC6BolepixV2HomologBankSlipOnly();
  let prepared: { body: Record<string, unknown>; endpoint: string; pixKey: string | null };
  if (bankSlipOnly) {
    // Opção A — sem Pix. Não usa EVP e não é fallback de falha do Bolepix.
    prepared = {
      body: buildC6BolepixV2BankSlipOnlyBody(
        {
          environment,
          externalReferenceId: bolepixReference,
          amount,
          dueDate,
          description,
          payer: payerInput,
        },
        options?.now,
      ),
      endpoint: c6BolepixV2Endpoint(environment),
      pixKey: null,
    };
  } else {
    const storedKey = await admin
      .from('c6_bolepix_pix_keys')
      .select('company_id, integration_id, encrypted_key, key_fingerprint')
      .eq('company_id', companyId)
      .eq('integration_id', integration.id)
      .maybeSingle();
    if (storedKey.error) {
      const pixError = String(storedKey.error.message || '');
      if (!/c6_bolepix_pix_keys|does not exist|schema cache|Could not find the table/i.test(pixError)) {
        throw new Error('Não foi possível verificar a chave Pix.');
      }
    }
    const sealed = storedKey.data;
    if (
      !sealed ||
      clean(sealed.company_id) !== companyId ||
      clean(sealed.integration_id) !== clean(integration.id) ||
      !clean(sealed.encrypted_key) ||
      !clean(sealed.key_fingerprint)
    ) {
      throw new C6BolepixPixKeyRequiredError();
    }
    const withPix = c6BolepixV2PayloadFromSealedKey(
      {
        companyId,
        environment,
        externalReferenceId: bolepixReference,
        amount,
        dueDate,
        description,
        payer: payerInput,
        encryptedKey: clean(sealed.encrypted_key),
        fingerprint: clean(sealed.key_fingerprint),
      },
      options?.now,
    );
    prepared = { body: withPix.body, endpoint: withPix.endpoint, pixKey: withPix.pixKey };
  }
  const commercialActivated =
    live &&
    C6_BOLEPIX_V2_COMMERCIAL_MODE === true &&
    (await isC6EmissionActivated(admin, companyId));
  const activationGranted =
    !live ||
    commercialActivated ||
    (isC6BolepixV2LiveReceipt(companyId, clean(integration.id), installmentId) &&
      readC6BolepixActivationRequested(integration.metadata));
  if (live && !activationGranted) {
    throw new C6EmissionNotHomologatedError(
      'Emissão C6 desativada para esta empresa. Ative a emissão comercial da integração C6.',
    );
  }
  let credentials = options?.credentials
    ? { ...options.credentials, integrationId: clean(integration.id) }
    : null;
  if (live && !credentials) {
    const secrets = await loadC6SecretsForIntegration(admin, companyId, clean(integration.id));
    if (!secrets || secrets.environment !== environment || !secrets.clientId || !secrets.clientSecret) {
      throw new C6BolepixV2LiveDisabledError();
    }
    credentials = {
      companyId,
      integrationId: secrets.integrationId,
      environment: secrets.environment,
      clientId: secrets.clientId,
      clientSecret: secrets.clientSecret,
      certificatePem: secrets.certificatePem,
      privateKeyPem: secrets.privateKeyPem,
    };
  }
  const fingerprint = c6BolepixRequestFingerprint({
    amount: amount.toFixed(2),
    dueDate,
    taxId: payer.documentDigits,
    reference: bolepixReference,
    receiptId: installmentId,
  });
  if (clean(receipt.sale_id)) {
    const { dueDateAmendmentChargeBlockReason } = await import('@/lib/saleDueDateAmendment/service');
    const amendmentBlock = await dueDateAmendmentChargeBlockReason(admin, clean(receipt.sale_id));
    if (amendmentBlock) throw new Error(amendmentBlock);
  }
  if (!resumeUnsent && !preparedAttempt) {
    const reserved = await admin.rpc('reserve_c6_bolepix', {
      p_company_id: companyId,
      p_integration_id: integration.id,
      p_finance_receipt_id: installmentId,
      p_external_reference_id: bolepixReference,
      p_request_fingerprint: fingerprint,
    });
    if (reserved.error) throw new Error('Não foi possível reservar o Bolepix.');
    const reserveReason = clean(reserved.data?.reason);
    if (reserved.data?.accepted !== true) {
      return {
        emitted: false,
        reused: false,
        duplicate: reserveReason !== 'needs_reconciliation',
        needsReconciliation: reserveReason === 'needs_reconciliation',
        bankSlipId: null,
        digitableLine: null,
        barCode: null,
        pixCopyPaste: null,
        bolepixSpecInRepo: C6_BOLEPIX_OFFICIAL_SPEC_IN_REPO,
        amount,
        dueDate,
        installmentId,
        companyId,
        message:
          reserveReason === 'needs_reconciliation'
            ? 'O resultado desta cobrança está incerto. Nenhuma nova emissão foi feita.'
            : 'Esta parcela já tem reserva Bolepix v2.',
      };
    }
  }
  const claimed = preparedAttempt
    ? await claimPreparedBolepixAttempt(admin, companyId, clean(integration.id), installmentId)
    : await claimUnsentBolepixReservation(admin, companyId, clean(integration.id), installmentId);
  if (!claimed) {
    return {
      emitted: false,
      reused: false,
      duplicate: true,
      needsReconciliation: false,
      bankSlipId: null,
      digitableLine: null,
      barCode: null,
      pixCopyPaste: null,
      bolepixSpecInRepo: C6_BOLEPIX_OFFICIAL_SPEC_IN_REPO,
      amount,
      dueDate,
      installmentId,
      companyId,
      message: 'Outra emissão desta parcela já está em andamento.',
    };
  }
  let created;
  try {
    created = await postC6BolepixV2Charge({
      companyId,
      integrationId: clean(integration.id),
      receiptId: installmentId,
      activationGranted,
      environment,
      input: {
        environment,
        externalReferenceId: bolepixReference,
        amount,
        dueDate,
        description,
        payer: payerInput,
        ...(bankSlipOnly || !prepared.pixKey ? {} : { pixKey: prepared.pixKey }),
      },
      fetchFn: options?.fetchFn,
      allowSimulatedHttp: options?.allowSimulatedHttp,
      credentials,
      requestFn: options?.transportRequest,
      now: options?.now,
    });
  } catch (error) {
    if (preparedAttempt) {
      await releasePreparedBolepixAttempt(admin, companyId, clean(integration.id), installmentId);
    } else {
      await releaseUnsentBolepixReservation(admin, companyId, clean(integration.id), installmentId);
    }
    throw error;
  }
  const finished = completionForC6BolepixV2({
    disposition: created.disposition,
    httpStatus: created.httpStatus,
    chargeId: created.fields?.id,
  });
  if (finished.automaticRetry) {
    throw new Error('Uma emissão incerta não pode ser repetida.');
  }
  if (preparedAttempt) {
    await admin.rpc('complete_c6_bolepix_attempt', {
      p_company_id: companyId,
      p_integration_id: integration.id,
      p_external_reference_id: bolepixReference,
      p_status: finished.status,
      p_http_status: created.httpStatus,
      p_c6_charge_id: finished.chargeId,
      p_bank_diagnostic: null,
    });
    // A RPC da tentativa não reescreve a reserva — sincroniza para consulta/PDF oficiais.
    if (finished.status === 'SUCCEEDED' && finished.chargeId) {
      await admin
        .from('c6_bolepix_reservations')
        .update({
          status: 'SUCCEEDED',
          external_reference_id: bolepixReference,
          c6_charge_id: finished.chargeId,
          last_http_status: created.httpStatus,
          retry_allowed: false,
          updated_at: new Date().toISOString(),
        })
        .eq('company_id', companyId)
        .eq('integration_id', integration.id)
        .eq('finance_receipt_id', installmentId);
    }
  } else {
    await admin.rpc('complete_c6_bolepix', {
      p_company_id: companyId,
      p_integration_id: integration.id,
      p_external_reference_id: bolepixReference,
      p_status: finished.status,
      p_http_status: created.httpStatus,
      p_c6_charge_id: finished.chargeId,
      p_retry_allowed: finished.retryAllowed,
    });
  }
  if (finished.status === 'SUCCEEDED' && created.responseBody) {
    const official = await upsertC6BolepixOfficialRecord(admin, {
      companyId,
      integrationId: clean(integration.id),
      financeReceiptId: installmentId,
      body: created.responseBody,
      createSucceeded: true,
    });
    if (official) {
      await upsertC6BolepixBankCharge(admin, {
        companyId,
        integrationId: clean(integration.id),
        financeReceiptId: installmentId,
        financialAccountId: accountId || null,
        saleId: receipt.sale_id ? String(receipt.sale_id) : null,
        customerId: receipt.customer_id ? String(receipt.customer_id) : null,
        environment: (clean(integration.environment).toUpperCase() === 'PRODUCTION'
          ? 'PRODUCTION'
          : 'SANDBOX') as BankEnvironment,
        official,
      });
    }
  }
  const stage = created.transportCode
    ? 'transport'
    : created.httpStatus === 401 || created.httpStatus === 403
      ? 'bank_slip_authorization'
      : 'bank_slip_post';
  const bankDiagnostic = captureC6BankDiagnostic({
    httpStatus: created.httpStatus,
    contentType: created.contentType,
    bodyText: created.bodyText,
    stage,
    externalReference: bolepixReference,
    traceId: created.traceId,
  });
  const described = describeC6BolepixV2Outcome({
    status: finished.status,
    httpStatus: created.httpStatus,
    chargeId: finished.chargeId,
    transportCode: created.transportCode || null,
    bankCode: bankDiagnostic.code,
    bankMessage: bankDiagnostic.message,
  });
  if (described.kind !== 'succeeded') {
    console.info(
      JSON.stringify({
        source: 'c6_bolepix_v2',
        stage: bankDiagnostic.stage,
        httpStatus: bankDiagnostic.httpStatus,
        contentType: bankDiagnostic.contentType,
        bankCode: bankDiagnostic.code,
        message: bankDiagnostic.message,
        details: bankDiagnostic.details,
        fields: bankDiagnostic.fields,
        recordedAt: bankDiagnostic.recordedAt,
        externalReference: bankDiagnostic.externalReference,
        traceId: bankDiagnostic.traceId,
      }),
    );
  }
  return {
    emitted: finished.status === 'SUCCEEDED',
    reused: false,
    duplicate: false,
    needsReconciliation: finished.status === 'UNKNOWN',
    bankSlipId: finished.chargeId,
    digitableLine: created.fields?.digitableLine || null,
    barCode: created.fields?.barCode || null,
    pixCopyPaste: created.fields?.pixCopyPaste || null,
    bolepixSpecInRepo: C6_BOLEPIX_OFFICIAL_SPEC_IN_REPO,
    amount,
    dueDate,
    installmentId,
    companyId,
    message: described.message,
    outcome: described.kind,
    httpStatus: created.httpStatus,
    bankCode: bankDiagnostic.code,
    stage,
    externalReference: bolepixReference,
    traceId: bankDiagnostic.traceId,
    bankDiagnostic,
  };
}

async function loadBolepixV2Reference(
  admin: SupabaseClient,
  companyId: string,
  installmentId: string,
): Promise<{ reference: string; environment: BankEnvironment; integrationId: string } | null> {
  const { data, error } = await admin
    .from('c6_bolepix_reservations')
    .select('external_reference_id, environment, integration_id, status')
    .eq('company_id', companyId)
    .eq('finance_receipt_id', installmentId)
    .maybeSingle();
  if (error) {
    const message = String(error.message || '');
    if (/c6_bolepix_reservations|does not exist|schema cache|Could not find the table/i.test(message)) return null;
    throw new Error('Não foi possível verificar a reserva Bolepix.');
  }
  const reference = clean(data?.external_reference_id);
  const environment = clean(data?.environment).toUpperCase();
  if (reference && (environment === 'SANDBOX' || environment === 'PRODUCTION') && clean(data?.status).toUpperCase() === 'SUCCEEDED') {
    return {
      reference,
      environment: environment as BankEnvironment,
      integrationId: clean(data?.integration_id),
    };
  }
  // Recuperação: tentativa 2+ SUCCEEDED com reserva antiga ainda FAILED.
  const attempt = await admin
    .from('c6_bolepix_attempts')
    .select('external_reference_id, status, c6_charge_id, integration_id, attempt_number')
    .eq('company_id', companyId)
    .eq('finance_receipt_id', installmentId)
    .eq('status', 'SUCCEEDED');
  if (attempt.error) {
    const message = String(attempt.error.message || '');
    if (/c6_bolepix_attempts|does not exist|schema cache|Could not find the table/i.test(message)) return null;
    throw new Error('Não foi possível verificar a tentativa Bolepix.');
  }
  const rows = Array.isArray(attempt.data) ? attempt.data : [];
  const latest = rows
    .slice()
    .sort((a, b) => Number((b as { attempt_number?: number }).attempt_number || 0) - Number((a as { attempt_number?: number }).attempt_number || 0))[0] as
    | { external_reference_id?: string; c6_charge_id?: string; integration_id?: string }
    | undefined;
  const attemptRef = clean(latest?.external_reference_id);
  const attemptIntegration = clean(latest?.integration_id) || clean(data?.integration_id);
  if (!attemptRef || !clean(latest?.c6_charge_id) || !attemptIntegration) return null;
  if (environment !== 'SANDBOX' && environment !== 'PRODUCTION') return null;
  return {
    reference: attemptRef,
    environment: environment as BankEnvironment,
    integrationId: attemptIntegration,
  };
}

async function consultOwnedBolepix(
  admin: SupabaseClient,
  companyId: string,
  installmentId: string,
  options: C6InstallmentChargeOptions | undefined,
  pdf: boolean,
  missingMessage: string,
) {
  const bolepix = await loadBolepixV2Reference(admin, companyId, installmentId);
  if (!bolepix) throw new Error(missingMessage);
  if (simulated(options)) {
    if (!c6BolepixV2MayCallBank(companyId, bolepix.integrationId, true)) {
      throw new C6BolepixV2LiveDisabledError();
    }
    const result = pdf
      ? await executeC6BolepixV2Pdf({
          environment: bolepix.environment,
          externalReferenceId: bolepix.reference,
          fetchFn: options?.fetchFn,
          allowSimulatedHttp: options?.allowSimulatedHttp,
        })
      : await executeC6BolepixV2Get({
          environment: bolepix.environment,
          externalReferenceId: bolepix.reference,
          fetchFn: options?.fetchFn,
          allowSimulatedHttp: options?.allowSimulatedHttp,
        });
    return { result, integrationId: bolepix.integrationId };
  }
  const supplied = options?.credentials;
  if (supplied && (supplied.companyId !== companyId || supplied.integrationId !== bolepix.integrationId)) {
    throw new Error('Integração de outra empresa.');
  }
  const secrets =
    supplied || (await loadC6SecretsForGrantedOperation(admin, companyId, 'connection'));
  if (
    !secrets ||
    secrets.integrationId !== bolepix.integrationId ||
    secrets.environment !== bolepix.environment
  ) {
    throw new Error('Integração de outra empresa.');
  }
  const result = await readC6BolepixV2Charge({
    companyId,
    integrationId: bolepix.integrationId,
    environment: bolepix.environment,
    externalReferenceId: bolepix.reference,
    pdf,
    ownedByCompany: true,
    credentials: {
      companyId,
      integrationId: bolepix.integrationId,
      environment: secrets.environment,
      clientId: secrets.clientId,
      clientSecret: secrets.clientSecret,
      certificatePem: secrets.certificatePem,
      privateKeyPem: secrets.privateKeyPem,
    },
  });
  return { result, integrationId: bolepix.integrationId };
}

export async function consultC6BolepixSituation(
  admin: SupabaseClient,
  companyId: string,
  installmentId: string,
  options?: C6InstallmentChargeOptions,
): Promise<{
  consulted: true;
  emitted: false;
  settled: false;
  emissionBlocked: true;
  referenceReusable: false;
  titleFound: boolean;
  httpStatus: number | null;
  bankStatus: string | null;
  bankId: string | null;
  externalReference: string;
  message: string;
  bankDiagnostic: C6BankDiagnostic;
}> {
  await loadReceipt(admin, companyId, installmentId);
  const { data: reservation, error } = await admin
    .from('c6_bolepix_reservations')
    .select('company_id, integration_id, finance_receipt_id, external_reference_id, environment, status')
    .eq('company_id', companyId)
    .eq('finance_receipt_id', installmentId)
    .maybeSingle();
  if (error) throw new Error('Não foi possível verificar a reserva Bolepix.');
  let reference = clean(reservation?.external_reference_id);
  const environment = clean(reservation?.environment).toUpperCase();
  let integrationId = clean(reservation?.integration_id);
  if (clean(reservation?.status).toUpperCase() !== 'SUCCEEDED') {
    const owned = await loadBolepixV2Reference(admin, companyId, installmentId);
    if (owned) {
      reference = owned.reference;
      integrationId = owned.integrationId;
    }
  }
  if (!reservation || !reference || (environment !== 'SANDBOX' && environment !== 'PRODUCTION')) {
    throw new Error('Parcela sem reserva Bolepix desta empresa.');
  }
  const { data: account, error: accountError } = await admin
    .from('finance_receipts')
    .select('financial_account_id')
    .eq('id', installmentId)
    .eq('company_id', companyId)
    .maybeSingle();
  if (accountError) throw new Error(accountError.message);
  const { data: financial, error: financialError } = await admin
    .from('company_financial_accounts')
    .select('id, company_id, bank_integration_id')
    .eq('id', clean(account?.financial_account_id))
    .eq('company_id', companyId)
    .maybeSingle();
  if (financialError) throw new Error(financialError.message);
  if (clean(financial?.bank_integration_id) !== integrationId) {
    throw new Error('Integração de outra empresa.');
  }
  const simulatedCall = simulated(options);
  const supplied = options?.credentials;
  if (supplied && (supplied.companyId !== companyId || supplied.integrationId !== integrationId)) {
    throw new Error('Integração de outra empresa.');
  }
  const secrets = simulatedCall
    ? null
    : supplied || (await loadC6SecretsForIntegration(admin, companyId, integrationId));
  if (!simulatedCall && (!secrets || secrets.integrationId !== integrationId || secrets.environment !== environment)) {
    throw new Error('Integração de outra empresa.');
  }
  let result;
  try {
    result = await readC6BolepixV2Charge({
    companyId,
    integrationId,
    environment: environment as BankEnvironment,
    externalReferenceId: reference,
    pdf: false,
    allowSimulatedHttp: options?.allowSimulatedHttp,
    fetchFn: options?.fetchFn,
    ownedByCompany: true,
    credentials: secrets
      ? {
          companyId,
          integrationId,
          environment: secrets.environment,
          clientId: secrets.clientId,
          clientSecret: secrets.clientSecret,
          certificatePem: secrets.certificatePem,
          privateKeyPem: secrets.privateKeyPem,
        }
      : supplied || null,
  });
  } catch (error) {
    if (error instanceof C6BolepixV2LiveDisabledError) throw error;
    const bankDiagnostic = captureC6BankDiagnostic({
      httpStatus: null,
      stage: 'bank_slip_get',
      externalReference: reference,
      bodyText: '',
    });
    return {
      consulted: true,
      emitted: false,
      settled: false,
      emissionBlocked: true,
      referenceReusable: false,
      titleFound: false,
      httpStatus: null,
      bankStatus: null,
      bankId: null,
      externalReference: reference,
      message: 'O C6 não respondeu à consulta. Nova emissão permanece bloqueada.',
      bankDiagnostic,
    };
  }
  const raw = result as typeof result & {
    bodyText?: string;
    contentType?: string | null;
    traceId?: string | null;
  };
  const bankDiagnostic = captureC6BankDiagnostic({
    httpStatus: result.httpStatus,
    contentType: raw.contentType,
    bodyText: raw.bodyText || (result.responseBody ? JSON.stringify(result.responseBody) : ''),
    stage: 'bank_slip_get',
    externalReference: reference,
    traceId: raw.traceId,
  });
  const bankId = clean(result.fields?.id) || null;
  const titleFound = result.httpStatus === 200 && Boolean(bankId);
  const http = result.httpStatus;
  const message =
    titleFound
      ? 'O C6 localizou o título. Nova emissão bloqueada até a reconciliação.'
      : http === 404
        ? 'O C6 não localizou o título. A referência não foi autorizada para reutilização.'
        : http === 401 || http === 403
          ? `O C6 não autorizou a consulta (HTTP ${http}).`
          : http != null && http >= 500
            ? `O C6 não confirmou a consulta (HTTP ${http}). Nova emissão permanece bloqueada.`
            : http == null
              ? 'O C6 não respondeu à consulta. Nova emissão permanece bloqueada.'
              : bankDiagnostic.message || `O C6 respondeu HTTP ${http}.`;
  return {
    consulted: true,
    emitted: false,
    settled: false,
    emissionBlocked: true,
    referenceReusable: false,
    titleFound,
    httpStatus: http,
    bankStatus: clean(result.fields?.status) || null,
    bankId,
    externalReference: reference,
    message,
    bankDiagnostic,
  };
}

export async function queryC6InstallmentBoleto(
  admin: SupabaseClient,
  companyId: string,
  installmentId: string,
  options?: C6InstallmentChargeOptions,
): Promise<{
  slip: ReturnType<typeof readOfficialC6BankSlip>;
  settlement: C6SettlementResult | null;
  bolepix?: {
    writesFinance: boolean;
    settleCash: boolean;
    message: string;
    status: string;
    paymentType: 'BANK_SLIP' | 'PIX' | null;
    externalPaymentId: string | null;
    paymentAmount: string | null;
    paymentDate: string | null;
  };
}> {
  const receipt = await loadReceipt(admin, companyId, installmentId);
  const bolepixRef = await loadBolepixV2Reference(admin, companyId, installmentId);
  if (bolepixRef) {
    const owned = await consultOwnedBolepix(
      admin,
      companyId,
      installmentId,
      options,
      false,
      'Parcela sem boleto C6.',
    );
    let payments = readC6BolepixV2Payments(owned.result.responseBody);
    const status = String(owned.result.fields?.status || '').toUpperCase();
    const listCredentials = simulated(options)
      ? null
      : options?.credentials ||
        (await loadC6SecretsForGrantedOperation(admin, companyId, 'connection'));
    if (
      status === 'PAID' &&
      payments.length === 0 &&
      owned.result.fields?.externalReferenceId &&
      (simulated(options) || listCredentials)
    ) {
      const window = planC6BolepixV2PaymentListWindow({
        dueDate: owned.result.fields.dueDate,
        paymentDateHint: (options?.now || new Date()).toISOString().slice(0, 10),
        today: options?.now || new Date(),
      });
      const listed = await listC6BolepixV2Charges({
        companyId,
        integrationId: owned.integrationId,
        environment: bolepixRef.environment,
        query: {
          externalReferenceId: owned.result.fields.externalReferenceId,
          status: 'PAID',
          ...window,
        },
        allowSimulatedHttp: options?.allowSimulatedHttp,
        fetchFn:
          options?.allowSimulatedHttp === true && options.fetchFn
            ? async (url, init) => {
                const response = await (
                  options.fetchFn as unknown as (
                    url: string,
                    init: { method: string; headers: Record<string, string>; body?: string },
                  ) => Promise<{ status: number; bodyText: string; contentType?: string | null }>
                )(url, init);
                return {
                  status: response.status,
                  bodyText: response.bodyText,
                  contentType: response.contentType,
                  traceId: null,
                };
              }
            : undefined,
        ownedByCompany: true,
        credentials: listCredentials
          ? {
              companyId,
              integrationId: owned.integrationId,
              environment: listCredentials.environment,
              clientId: listCredentials.clientId,
              clientSecret: listCredentials.clientSecret,
              certificatePem: listCredentials.certificatePem,
              privateKeyPem: listCredentials.privateKeyPem,
            }
          : null,
        requestFn: options?.transportRequest
          ? async (plan) => {
              const response = await options.transportRequest!(plan);
              return {
                status: response.status,
                bodyText: response.bodyText,
                contentType: response.contentType || null,
              };
            }
          : undefined,
      });
      if (listed.payments.length) payments = listed.payments;
    }

    const companySettlementEnabled = simulated(options)
      ? true
      : await isC6SettlementActivated(admin, companyId).catch(() => false);
    const settlementGranted =
      simulated(options) ||
      isC6BolepixV2SettlementPermitted(
        companyId,
        owned.integrationId,
        installmentId,
        companySettlementEnabled,
      );
    const decision = reconcileC6BolepixV2Query({
      status: owned.result.fields?.status,
      billingType: owned.result.fields?.billingType,
      payments,
      companyId,
      integrationId: owned.integrationId,
      receiptId: installmentId,
      expectedCompanyId: companyId,
      expectedIntegrationId: owned.integrationId,
      expectedReceiptId: installmentId,
      settlementGranted,
    });

    const official = owned.result.responseBody
      ? await upsertC6BolepixOfficialRecord(admin, {
          companyId,
          integrationId: owned.integrationId,
          financeReceiptId: installmentId,
          body: owned.result.responseBody,
          payments,
          createSucceeded: false,
        })
      : null;
    let charge =
      official != null
        ? await upsertC6BolepixBankCharge(admin, {
            companyId,
            integrationId: owned.integrationId,
            financeReceiptId: installmentId,
            financialAccountId: receipt.financial_account_id
              ? String(receipt.financial_account_id)
              : null,
            saleId: receipt.sale_id ? String(receipt.sale_id) : null,
            customerId: receipt.customer_id ? String(receipt.customer_id) : null,
            environment: bolepixRef.environment,
            official,
          })
        : await existingCharge(admin, companyId, installmentId);

    // Recupera EMV oficial do 017 se sync anterior apagou o campo (sem fabricar Pix).
    await restoreC6Homolog017OfficialPixIfMissing(admin, companyId, installmentId);
    charge = (await existingCharge(admin, companyId, installmentId)) || charge;

    const allowSettle = resolveC6QuerySettleAllowed(options);
    let settlement: C6SettlementResult | null = null;
    if (allowSettle && decision.writesFinance && charge && official?.c6Id) {
      const slip = c6BolepixV2PaymentsToV1SlipShape({
        id: official.c6Id,
        amount: official.amount,
        status: decision.status,
        payments,
      });
      settlement = await settleC6PaidSlip(admin, { companyId, charge, slip });
    }
    return { slip: null, settlement, bolepix: decision };
  }

  const charge = await existingCharge(admin, companyId, installmentId);
  const bankSlipId = clean(charge?.external_id);
  if (!charge || !bankSlipId) {
    throw new Error('Parcela sem boleto C6.');
  }
  const emissionActivated = simulated(options) || (await isC6EmissionActivated(admin, companyId));
  if (!emissionActivated) {
    throw new C6EmissionNotHomologatedError();
  }
  if (clean(charge.company_id) !== companyId) throw new Error('Cobrança de outra empresa.');

  const secrets =
    options?.credentials ||
    (await loadC6SecretsForGrantedOperation(admin, companyId, 'emission'));
  if (!secrets) throw new Error('Credenciais C6 ausentes para esta empresa.');
  const result = await executeC6BankSlipGet(
    {
      companyId,
      integrationId: clean(charge.integration_id),
      environment: secrets.environment,
      clientId: secrets.clientId,
      clientSecret: secrets.clientSecret,
      certificatePem: secrets.certificatePem,
      privateKeyPem: secrets.privateKeyPem,
    },
    bankSlipId,
    {
      companyId,
      allowSimulatedHttp: options?.allowSimulatedHttp,
      fetchFn: options?.fetchFn,
      authFetchFn: options?.authFetchFn,
      emissionActivated,
    },
  );
  const slip = readOfficialC6BankSlip(result.evidence.responseBody);
  if (!slip) throw new Error('Consulta C6 sem o contrato oficial do boleto.');
  const allowSettle = resolveC6QuerySettleAllowed(options);
  const settlement =
    allowSettle && String(slip.status || '').toUpperCase() === 'PAID'
      ? await settleC6PaidSlip(admin, { companyId, charge, slip })
      : null;
  return { slip, settlement };
}

export type C6InstallmentPdfResult = {
  ok: boolean;
  httpStatus: number | null;
  bytes: Buffer | null;
  contentType: string | null;
  externalReference: string | null;
  bankCode: string | null;
  bankMessage: string | null;
  bodyPreview: string | null;
  looksLikePdf: boolean;
  api: 'v1' | 'v2';
};

function sanitizePdfErrorBody(raw: string | null | undefined): {
  bankCode: string | null;
  bankMessage: string | null;
  bodyPreview: string | null;
} {
  const text = String(raw || '').trim();
  if (!text || text.startsWith('%PDF')) {
    return { bankCode: null, bankMessage: null, bodyPreview: null };
  }
  let bankCode: string | null = null;
  let bankMessage: string | null = null;
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    bankCode =
      parsed.code != null
        ? String(parsed.code).slice(0, 200)
        : parsed.title != null
          ? String(parsed.title).slice(0, 200)
          : null;
    bankMessage =
      parsed.message != null
        ? String(parsed.message).slice(0, 500)
        : parsed.detail != null
          ? String(parsed.detail).slice(0, 500)
          : null;
  } catch {
    bankMessage = text.slice(0, 500);
  }
  return { bankCode, bankMessage, bodyPreview: text.slice(0, 500) };
}

export async function fetchC6InstallmentPdf(
  admin: SupabaseClient,
  companyId: string,
  installmentId: string,
  options?: C6InstallmentChargeOptions,
): Promise<C6InstallmentPdfResult> {
  // Cobrança V2 (reserva/attempt) sempre consulta PDF pela referência externa — nunca mascarar como V1.
  const bolepix = await loadBolepixV2Reference(admin, companyId, installmentId);
  if (bolepix) {
    const owned = await consultOwnedBolepix(
      admin,
      companyId,
      installmentId,
      options,
      true,
      'Parcela sem boleto C6 desta empresa.',
    );
    const raw = owned.result as typeof owned.result & {
      contentType?: string | null;
      bodyText?: string | null;
    };
    const looksLikePdf = Boolean(owned.result.pdfBody?.startsWith('%PDF'));
    const ok = owned.result.ok && looksLikePdf;
    const err = sanitizePdfErrorBody(raw.bodyText);
    return {
      ok,
      httpStatus: owned.result.httpStatus,
      bytes: ok && owned.result.pdfBody ? Buffer.from(owned.result.pdfBody, 'latin1') : null,
      contentType: raw.contentType || null,
      externalReference: bolepix.reference,
      bankCode: err.bankCode,
      bankMessage: err.bankMessage,
      bodyPreview: err.bodyPreview,
      looksLikePdf,
      api: 'v2',
    };
  }

  const charge = await existingCharge(admin, companyId, installmentId);
  const bankSlipId = clean(charge?.external_id);
  if (!charge || !bankSlipId || clean(charge.company_id) !== companyId) {
    throw new Error('Parcela sem boleto C6 desta empresa.');
  }
  const emissionActivated = simulated(options) || (await isC6EmissionActivated(admin, companyId));
  if (!emissionActivated) {
    throw new C6EmissionNotHomologatedError();
  }
  const secrets =
    options?.credentials ||
    (await loadC6SecretsForGrantedOperation(admin, companyId, 'emission'));
  if (!secrets) throw new Error('Credenciais C6 ausentes para esta empresa.');
  const result = await executeC6BankSlipPdf(
    {
      companyId,
      environment: secrets.environment,
      clientId: secrets.clientId,
      clientSecret: secrets.clientSecret,
      certificatePem: secrets.certificatePem,
      privateKeyPem: secrets.privateKeyPem,
    },
    bankSlipId,
    {
      companyId,
      allowSimulatedHttp: options?.allowSimulatedHttp,
      fetchFn: options?.fetchFn,
      authFetchFn: options?.authFetchFn,
      emissionActivated,
    },
  );
  const looksLikePdf = Boolean(result.pdfBuffer?.length);
  const ok = result.ok && looksLikePdf;
  const evidenceBody =
    !ok && result.evidence?.responseBody != null
      ? typeof result.evidence.responseBody === 'string'
        ? result.evidence.responseBody
        : JSON.stringify(result.evidence.responseBody)
      : null;
  const err = sanitizePdfErrorBody(evidenceBody);
  return {
    ok,
    httpStatus: result.httpStatus,
    bytes: ok ? result.pdfBuffer || null : null,
    contentType: ok
      ? 'application/pdf'
      : result.evidence?.responseContentType || null,
    externalReference: null,
    bankCode: err.bankCode,
    bankMessage: ok ? null : err.bankMessage || result.evidence?.message || 'PDF V1 indisponível ou inválido.',
    bodyPreview: err.bodyPreview,
    looksLikePdf,
    api: 'v1',
  };
}
