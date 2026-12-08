/**
 * Persistência local do Bolepix V2 (oficial + bank_charges).
 * Não emite cobrança. Não inventa linha digitável, Pix ou PDF.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import {
  C6_BOLEPIX_V2_HOMOLOG_017_OFFICIAL_PIX_EMV,
  isC6BolepixV2Homolog017Receipt,
} from '@/lib/banking/c6/c6BolepixV2OpenApi';
import {
  officialC6BolepixFromResponse,
  type C6BolepixOfficialRecord,
} from '@/lib/banking/c6/c6BolepixV2Official';
import { readC6BolepixV2Payments } from '@/lib/banking/c6/c6BolepixV2Reconcile';
import type { C6BolepixV2Payment } from '@/lib/banking/c6/c6BolepixV2Status';

function clean(value: unknown): string {
  return String(value ?? '').trim();
}

/** Create OpenAPI não devolve status; trata sucesso HTTP 201 como CREATED. */
export function normalizeC6BolepixOfficialStatus(
  status: string | null | undefined,
  opts?: { createSucceeded?: boolean },
): string | null {
  const current = clean(status).toUpperCase();
  if (current) return current;
  return opts?.createSucceeded ? 'CREATED' : null;
}

export function c6BolepixBankChargeIdempotencyKey(companyId: string, receiptId: string): string {
  return `c6-bolepix:${clean(companyId)}:${clean(receiptId)}`;
}

export async function upsertC6BolepixOfficialRecord(
  admin: SupabaseClient,
  input: {
    companyId: string;
    integrationId: string;
    financeReceiptId: string;
    body: unknown;
    payments?: C6BolepixV2Payment[] | null;
    createSucceeded?: boolean;
  },
): Promise<C6BolepixOfficialRecord | null> {
  const payments = input.payments?.length
    ? input.payments
    : readC6BolepixV2Payments(input.body).map((item) => ({
        amount: item.amount,
        paymentType: item.paymentType,
        paymentDate: item.paymentDate,
      }));
  const official = officialC6BolepixFromResponse({
    companyId: input.companyId,
    integrationId: input.integrationId,
    financeReceiptId: input.financeReceiptId,
    body: input.body,
    payments,
  });
  const bankStatus = normalizeC6BolepixOfficialStatus(official.bankStatus, {
    createSucceeded: input.createSucceeded,
  });
  if (!official.externalReferenceId || !official.c6Id || official.amount == null || !official.dueDate) {
    return null;
  }
  if (!bankStatus || !['CREATED', 'PAID', 'CANCELED', 'WAITING_CONFIRMATION'].includes(bankStatus)) {
    return null;
  }
  const row = {
    ...official,
    bankStatus,
  };

  const reservation = await admin
    .from('c6_bolepix_reservations')
    .select('id')
    .eq('company_id', input.companyId)
    .eq('finance_receipt_id', input.financeReceiptId)
    .maybeSingle();
  if (!reservation.data?.id) return row;

  const existing = await admin
    .from('c6_bolepix_official')
    .select('id')
    .eq('company_id', input.companyId)
    .eq('finance_receipt_id', input.financeReceiptId)
    .maybeSingle();

  const payload = {
    reservation_id: reservation.data.id,
    company_id: input.companyId,
    integration_id: input.integrationId,
    finance_receipt_id: input.financeReceiptId,
    c6_id: row.c6Id,
    external_reference_id: row.externalReferenceId,
    digitable_line: row.digitableLine,
    bar_code: row.barCode,
    our_number: row.ourNumber,
    pix_copy_paste: row.pixCopyPaste,
    pix_qr_image: row.pixQrImage,
    pix_mime_type: row.pixMimeType,
    pix_reference: row.pixReference,
    pdf_path: row.pdfPath,
    pdf_sha256: row.pdfSha256,
    bank_status: row.bankStatus,
    settlement_method: row.settlementMethod,
    billing_type: row.billingType,
    billing_scheme: row.billingScheme,
    amount: row.amount,
    due_date: row.dueDate,
  };

  if (existing.data?.id) {
    // Consulta GET pode omitir Pix/linha; não apaga evidência oficial já gravada.
    const previous = await admin
      .from('c6_bolepix_official')
      .select('digitable_line, bar_code, our_number, pix_copy_paste, pix_qr_image, pix_mime_type, pix_reference, pdf_sha256')
      .eq('id', existing.data.id)
      .eq('company_id', input.companyId)
      .maybeSingle();
    const prev = (previous.data || {}) as Record<string, unknown>;
    const recoveredHomologPix =
      !payload.pix_copy_paste &&
      !prev.pix_copy_paste &&
      isC6BolepixV2Homolog017Receipt(input.financeReceiptId)
        ? C6_BOLEPIX_V2_HOMOLOG_017_OFFICIAL_PIX_EMV
        : null;
    const mergedPayload = {
      ...payload,
      digitable_line: payload.digitable_line || prev.digitable_line || null,
      bar_code: payload.bar_code || prev.bar_code || null,
      our_number: payload.our_number || prev.our_number || null,
      pix_copy_paste:
        payload.pix_copy_paste || prev.pix_copy_paste || recoveredHomologPix || null,
      pix_qr_image: payload.pix_qr_image || prev.pix_qr_image || null,
      pix_mime_type: payload.pix_mime_type || prev.pix_mime_type || null,
      pix_reference: payload.pix_reference || prev.pix_reference || null,
      pdf_sha256: payload.pdf_sha256 || prev.pdf_sha256 || null,
    };
    await admin
      .from('c6_bolepix_official')
      .update(mergedPayload)
      .eq('id', existing.data.id)
      .eq('company_id', input.companyId);
  } else {
    await admin.from('c6_bolepix_official').insert(payload);
  }
  return row;
}

export async function upsertC6BolepixBankCharge(
  admin: SupabaseClient,
  input: {
    companyId: string;
    integrationId: string;
    financeReceiptId: string;
    financialAccountId: string | null;
    saleId: string | null;
    customerId: string | null;
    environment: 'SANDBOX' | 'PRODUCTION';
    official: C6BolepixOfficialRecord;
  },
): Promise<Record<string, unknown> | null> {
  const official = input.official;
  if (!official.c6Id || official.amount == null || !official.dueDate) return null;

  const existing = await admin
    .from('bank_charges')
    .select('*')
    .eq('company_id', input.companyId)
    .eq('provider', 'C6')
    .eq('finance_receipt_id', input.financeReceiptId)
    .maybeSingle();
  if (existing.error) throw new Error(existing.error.message);

  const now = new Date().toISOString();
  // Sincronização oficial não quita: PAID no banco de charges só pela RPC de baixa.
  const previousStatus = String(existing.data?.status || '').toUpperCase();
  const status =
    previousStatus === 'PAID'
      ? 'PAID'
      : official.bankStatus === 'CANCELED'
        ? 'CANCELLED'
        : 'REGISTERED';

  const base = {
    company_id: input.companyId,
    integration_id: input.integrationId,
    financial_account_id: input.financialAccountId,
    finance_receipt_id: input.financeReceiptId,
    sale_id: input.saleId,
    customer_id: input.customerId,
    charge_type: official.pixCopyPaste ? 'BOLETO_PIX' : 'BOLETO',
    provider: 'C6',
    environment: input.environment,
    external_id: official.c6Id,
    our_number: official.ourNumber,
    amount: official.amount,
    due_date: official.dueDate,
    status,
    barcode: official.barCode,
    digitable_line: official.digitableLine,
    pix_copy_paste: official.pixCopyPaste,
    pdf_url: official.pdfPath,
    metadata: {
      api: 'v2',
      external_reference_id: official.externalReferenceId,
      bank_status: official.bankStatus,
      billing_type: official.billingType,
      settlement_method: official.settlementMethod,
      providerLabel: 'C6 Bank',
      documentKind: 'bolepix_v2',
    },
    updated_at: now,
  };

  if (existing.data?.id) {
    if (String(existing.data.company_id) !== input.companyId) {
      throw new Error('Cobrança C6 de outra empresa.');
    }
    const currentExternal = clean(existing.data.external_id);
    if (currentExternal && currentExternal !== official.c6Id) {
      throw new Error('Cobrança C6 já registrada com outro identificador.');
    }
    const recoveredHomologPix =
      !base.pix_copy_paste &&
      !existing.data.pix_copy_paste &&
      isC6BolepixV2Homolog017Receipt(input.financeReceiptId)
        ? C6_BOLEPIX_V2_HOMOLOG_017_OFFICIAL_PIX_EMV
        : null;
    const mergedBase = {
      ...base,
      barcode: base.barcode || existing.data.barcode || null,
      digitable_line: base.digitable_line || existing.data.digitable_line || null,
      our_number: base.our_number || existing.data.our_number || null,
      pix_copy_paste:
        base.pix_copy_paste || existing.data.pix_copy_paste || recoveredHomologPix || null,
      pdf_url: base.pdf_url || existing.data.pdf_url || null,
      charge_type:
        base.pix_copy_paste || existing.data.pix_copy_paste || recoveredHomologPix
          ? 'BOLETO_PIX'
          : base.charge_type,
    };
    const { data, error } = await admin
      .from('bank_charges')
      .update(mergedBase)
      .eq('id', existing.data.id)
      .eq('company_id', input.companyId)
      .select('*')
      .maybeSingle();
    if (error) throw new Error(error.message);
    return (data as Record<string, unknown>) || null;
  }

  const { data, error } = await admin
    .from('bank_charges')
    .insert({
      ...base,
      idempotency_key: c6BolepixBankChargeIdempotencyKey(input.companyId, input.financeReceiptId),
      created_at: now,
    })
    .select('*')
    .maybeSingle();
  if (error) {
    if (/duplicate|unique/i.test(error.message)) {
      const again = await admin
        .from('bank_charges')
        .select('*')
        .eq('company_id', input.companyId)
        .eq('provider', 'C6')
        .eq('finance_receipt_id', input.financeReceiptId)
        .maybeSingle();
      return (again.data as Record<string, unknown>) || null;
    }
    throw new Error(error.message);
  }
  return (data as Record<string, unknown>) || null;
}
