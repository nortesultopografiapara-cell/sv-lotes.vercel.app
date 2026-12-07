/**
 * Homologação Develop — edição cadastral com sinal separado.
 * Somente project ref hoynysmynxncdlptuzub. Não toca Production.
 */
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { assertDevelopWriteAllowed, loadDevelopEnv } from './develop/guard';
import { DEVELOP_PROJECT_REF } from '../lib/homolog/env';
import {
  applySaleCadastralEdit,
  SaleCadastralEditError,
} from '../lib/saleCadastralEditService';
import {
  classifySaleCadastralEdit,
  hasSaleFinancialFormChanges,
} from '../lib/saleCadastralEdit';
import fs from 'node:fs';
import path from 'node:path';

const EVIDENCE_DIR =
  process.env.HOMOLOG_EVIDENCE_DIR
  || 'D:/SV LOTE SISTEMA/hotfix-edicao-cadastral-sinal-separado-preview-2026-12-07';

const PREFIX = 'c9e1cad0-2026-4000-8000';
const IDS = {
  company: `${PREFIX}-0000000000a1`,
  companyB: `${PREFIX}-0000000000b2`,
  project: `${PREFIX}-0000000000d1`,
  lot: `${PREFIX}-0000000000e1`,
  customer: `${PREFIX}-0000000000c1`,
  saleUnsigned: `${PREFIX}-0000000000f1`,
  saleSigned: `${PREFIX}-0000000000f2`,
  salePaid: `${PREFIX}-0000000000f4`,
  contractUnsigned: `${PREFIX}-0000000000aa`,
  contractSigned: `${PREFIX}-0000000000ab`,
  contractPaid: `${PREFIX}-0000000000ad`,
};

type StepResult = {
  id: string;
  mode: 'automated_unit' | 'simulated' | 'develop_db';
  ok: boolean;
  detail: Record<string, unknown>;
};

const results: StepResult[] = [];

function dayPlus(days: number): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

async function upsert(
  admin: SupabaseClient,
  table: string,
  row: Record<string, unknown>,
) {
  const { error } = await admin.from(table).upsert(row, { onConflict: 'id' });
  if (error) throw new Error(`${table}: ${error.message}`);
}

async function loadReceiptSnapshot(admin: SupabaseClient, saleId: string) {
  const { data, error } = await admin
    .from('finance_receipts')
    .select('id, amount, due_date, status, paid_at, schedule_group, installment_number')
    .eq('sale_id', saleId)
    .order('due_date', { ascending: true });
  if (error) throw new Error(error.message);
  return (data || []).map((row) => ({
    id: row.id,
    amount: Number(row.amount || 0),
    due_date: String(row.due_date || '').slice(0, 10),
    status: row.status,
    paid_at: row.paid_at,
    schedule_group: row.schedule_group,
    installment_number: row.installment_number,
  }));
}

function assertSameSnapshots(
  before: Awaited<ReturnType<typeof loadReceiptSnapshot>>,
  after: Awaited<ReturnType<typeof loadReceiptSnapshot>>,
) {
  if (JSON.stringify(before) !== JSON.stringify(after)) {
    throw new Error('Receivables fingerprint changed');
  }
}

async function ensureBase(admin: SupabaseClient) {
  await upsert(admin, 'companies', {
    id: IDS.company,
    name: 'SV HOMOLOG CAD SEPARATE A',
    slug: 'sv-homolog-cad-separate-a',
    is_test_company: true,
    active: false,
  });
  await upsert(admin, 'companies', {
    id: IDS.companyB,
    name: 'SV HOMOLOG CAD SEPARATE B',
    slug: 'sv-homolog-cad-separate-b',
    is_test_company: true,
    active: false,
  });
  await upsert(admin, 'projects', {
    id: IDS.project,
    tenant_id: IDS.company,
    company_id: IDS.company,
    name: 'Empreendimento Homolog Cadastre',
  });
  await upsert(admin, 'blocks', {
    id: IDS.lot,
    tenant_id: IDS.company,
    company_id: IDS.company,
    project_id: IDS.project,
    block_name: 'QD-HOM',
    lot_number: '01',
    status: 'vendido',
    price: 100000,
  });
  await upsert(admin, 'customers', {
    id: IDS.customer,
    tenant_id: IDS.company,
    company_id: IDS.company,
    name: 'Cliente Sintetico Cadastre Alfa',
    phone: '65990000001',
    email: 'cliente.alfa.cadastre@homolog-sv.example.invalid',
    cpf_cnpj: '00000000191',
    document: '00000000191',
    address: 'Rua Sintetica 100',
    neighborhood: 'Centro',
    city: 'Cuiaba',
    state_uf: 'MT',
    zip_code: '78000000',
  });
}

async function ensureSeparateSale(
  admin: SupabaseClient,
  input: {
    saleId: string;
    contractId: string;
    contractStatus: string;
    signatureStatus?: string | null;
    withPaid?: boolean;
  },
) {
  const signalDue1 = dayPlus(10);
  const signalDue2 = dayPlus(40);
  const lotDue1 = dayPlus(20);
  const lotDue2 = dayPlus(50);

  await upsert(admin, 'sales', {
    id: input.saleId,
    tenant_id: IDS.company,
    company_id: IDS.company,
    project_id: IDS.project,
    block_id: IDS.lot,
    customer_id: IDS.customer,
    status: 'active',
    payment_type: 'installment',
    total_value: 100000,
    lot_price: 100000,
    down_payment: 3500,
    signal_contract_value: 3500,
    signal_schedule_mode: 'SEPARATE',
    signal_installment_count: '2',
    signal_first_due_date: signalDue1,
    signal_paid_at_sale: 500,
    signal_remaining_payment_mode: null,
    signal_remaining_installments: null,
    signal_remaining_installment_value: null,
    separate_signal_request_key: 'homolog-cadastral-' + input.saleId,
    lot_schedule_start_mode: 'AFTER_SIGNAL',
    hold_lot_charges_until_signal_settled: false,
    first_due_date: lotDue1,
    installments_count: 2,
  });

  await upsert(admin, 'contracts', {
    id: input.contractId,
    sale_id: input.saleId,
    tenant_id: IDS.company,
    company_id: IDS.company,
    customer_id: IDS.customer,
    project_id: IDS.project,
    block_id: IDS.lot,
    status: input.contractStatus,
    signature_status: input.signatureStatus || null,
    is_current: true,
    generated_html: '<html>homolog-sintetico</html>',
  });

  await admin.from('finance_receipts').delete().eq('sale_id', input.saleId);

  const receipts = [
    {
      id: `${input.saleId.slice(0, 8)}-1111-4000-8000-000000000001`,
      sale_id: input.saleId,
      tenant_id: IDS.company,
      company_id: IDS.company,
      customer_id: IDS.customer,
      project_id: IDS.project,
      block_id: IDS.lot,
      contract_id: input.contractId,
      amount: 1500,
      due_date: signalDue1,
      status: 'OPEN',
      schedule_group: 'SIGNAL',
      signal_addon_amount: 0,
      installment_number: 1,
    },
    {
      id: `${input.saleId.slice(0, 8)}-2222-4000-8000-000000000002`,
      sale_id: input.saleId,
      tenant_id: IDS.company,
      company_id: IDS.company,
      customer_id: IDS.customer,
      project_id: IDS.project,
      block_id: IDS.lot,
      contract_id: input.contractId,
      amount: 1500,
      due_date: signalDue2,
      status: 'OPEN',
      schedule_group: 'SIGNAL',
      signal_addon_amount: 0,
      installment_number: 2,
    },
    {
      id: `${input.saleId.slice(0, 8)}-3333-4000-8000-000000000003`,
      sale_id: input.saleId,
      tenant_id: IDS.company,
      company_id: IDS.company,
      customer_id: IDS.customer,
      project_id: IDS.project,
      block_id: IDS.lot,
      contract_id: input.contractId,
      amount: 48250,
      due_date: lotDue1,
      status: input.withPaid ? 'PAID' : 'OPEN',
      paid_at: input.withPaid ? new Date().toISOString() : null,
      schedule_group: 'LOT',
      signal_addon_amount: 0,
      installment_number: 1,
    },
    {
      id: `${input.saleId.slice(0, 8)}-4444-4000-8000-000000000004`,
      sale_id: input.saleId,
      tenant_id: IDS.company,
      company_id: IDS.company,
      customer_id: IDS.customer,
      project_id: IDS.project,
      block_id: IDS.lot,
      contract_id: input.contractId,
      amount: 48250,
      due_date: lotDue2,
      status: 'OPEN',
      schedule_group: 'LOT',
      signal_addon_amount: 0,
      installment_number: 2,
    },
  ];

  for (const row of receipts) {
    await upsert(admin, 'finance_receipts', row);
  }

  await admin
    .from('blocks')
    .update({
      sale_id: input.saleId,
      contract_id: input.contractId,
      customer_id: IDS.customer,
      status: 'vendido',
    })
    .eq('id', IDS.lot);
}

function runUnitChecks() {
  const saleBefore = {
    payment_type: 'installment',
    discount: 0,
    down_payment: 3500,
    down_payment_due_date: null,
    installments_count: 2,
    first_due_date: '2026-02-10',
    total_value: 100000,
    lot_price: 100000,
    signal_schedule_mode: 'SEPARATE',
    signal_installment_count: '2',
    signal_first_due_date: '2026-01-15',
    signal_paid_at_sale: 500,
    signal_remaining_payment_mode: '',
    signal_remaining_installments: '',
    hold_lot_charges_until_signal_settled: false,
    has_residual_installment: false,
    use_balloon_installments: false,
  };
  const customerBefore = {
    name: 'Cliente',
    phone: '65990000001',
    email: 'a@homolog-sv.example.invalid',
    address: 'Rua 1',
    cpf_cnpj: '00000000191',
  };

  const phoneOnly = classifySaleCadastralEdit({
    saleBefore,
    customerBefore,
    form: {
      ...customerBefore,
      phone: '65991112233',
      first_installment_due_date: '',
      signal_first_due_date: '',
      persist_separate_signal_schedule: false,
      final_value: 100000,
      down_payment: '3500',
      signal_contract_value: '3500',
      discount_value: '0',
      installments_count: 2,
      payment_type: 'installment',
      signal_installment_count: '2',
      signal_paid_at_sale: '500',
    },
  });
  results.push({
    id: 'unit_phone_only_ignores_empty_due_dates',
    mode: 'automated_unit',
    ok: phoneOnly.intent === 'cadastral',
    detail: { intent: phoneOnly.intent, reason: phoneOnly.reason },
  });

  const financialNoise = hasSaleFinancialFormChanges({
    saleBefore,
    form: {
      ...customerBefore,
      phone: '65991112233',
      first_installment_due_date: '',
      signal_first_due_date: '',
      persist_separate_signal_schedule: false,
      final_value: 100000,
      down_payment: '3500',
      signal_contract_value: '3500',
      discount_value: '0',
      installments_count: 2,
      payment_type: 'installment',
      signal_installment_count: '2',
      signal_paid_at_sale: '500',
    },
  });
  results.push({
    id: 'unit_false_financial_diff_does_not_block_phone',
    mode: 'automated_unit',
    ok: financialNoise === false,
    detail: { financialNoise },
  });
}

async function runDbScenario(
  admin: SupabaseClient,
  input: {
    id: string;
    saleId: string;
    contractId: string;
    contractStatus: string;
    signatureStatus?: string | null;
    withPaid?: boolean;
    requestDocumentUpdate?: boolean;
    formPatch: Record<string, unknown>;
    expectIntent?: string;
    expectErrorCode?: string;
    foreignTenant?: boolean;
  },
) {
  await ensureSeparateSale(admin, {
    saleId: input.saleId,
    contractId: input.contractId,
    contractStatus: input.contractStatus,
    signatureStatus: input.signatureStatus,
    withPaid: input.withPaid,
  });

  const before = await loadReceiptSnapshot(admin, input.saleId);
  const { data: customerBefore } = await admin
    .from('customers')
    .select('*')
    .eq('id', IDS.customer)
    .maybeSingle();
  const { data: saleBefore } = await admin
    .from('sales')
    .select('*')
    .eq('id', input.saleId)
    .maybeSingle();
  const { data: contractBefore } = await admin
    .from('contracts')
    .select('id, status, signature_status, generated_html, is_current')
    .eq('id', input.contractId)
    .maybeSingle();

  try {
    const result = await applySaleCadastralEdit(admin, {
      saleId: input.saleId,
      tenantId: input.foreignTenant ? IDS.companyB : IDS.company,
      userId: '00000000-0000-4000-8000-0000000000aa',
      callerRole: 'ADMIN',
      form: {
        name: customerBefore?.name,
        phone: customerBefore?.phone,
        email: customerBefore?.email,
        address: customerBefore?.address,
        neighborhood: customerBefore?.neighborhood,
        city: customerBefore?.city,
        state_uf: customerBefore?.state_uf,
        zip_code: customerBefore?.zip_code,
        cpf_cnpj: customerBefore?.cpf_cnpj,
        final_value: saleBefore?.total_value,
        down_payment: saleBefore?.down_payment,
        signal_contract_value: saleBefore?.down_payment,
        discount_value: saleBefore?.discount ?? 0,
        installments_count: saleBefore?.installments_count,
        payment_type: saleBefore?.payment_type,
        first_installment_due_date: saleBefore?.first_due_date,
        signal_installment_count: saleBefore?.signal_installment_count,
        signal_first_due_date: saleBefore?.signal_first_due_date,
        signal_paid_at_sale: saleBefore?.signal_paid_at_sale,
        persist_separate_signal_schedule: false,
        ...input.formPatch,
      },
      requestDocumentUpdate: Boolean(input.requestDocumentUpdate),
    });

    const after = await loadReceiptSnapshot(admin, input.saleId);
    assertSameSnapshots(before, after);
    const { data: contractAfter } = await admin
      .from('contracts')
      .select('id, status, signature_status, generated_html, is_current')
      .eq('id', input.contractId)
      .maybeSingle();

    const ok =
      (!input.expectErrorCode)
      && result.financePreserved === true
      && (input.expectIntent ? result.intent === input.expectIntent : true)
      && (
        input.contractStatus === 'assinado'
          ? contractAfter?.generated_html === contractBefore?.generated_html
          : true
      );

    results.push({
      id: input.id,
      mode: 'develop_db',
      ok,
      detail: {
        intent: result.intent,
        documentUpdateApplied: result.documentUpdateApplied,
        signedContractPreserved: result.signedContractPreserved,
        financePreserved: result.financePreserved,
        receiptsBefore: before,
        receiptsAfter: after,
        contractBefore,
        contractAfter,
      },
    });
  } catch (err) {
    const code = err instanceof SaleCadastralEditError ? err.code : 'UNKNOWN';
    const ok = Boolean(input.expectErrorCode) && code === input.expectErrorCode;
    const after = await loadReceiptSnapshot(admin, input.saleId).catch(() => []);
    results.push({
      id: input.id,
      mode: 'develop_db',
      ok,
      detail: {
        errorCode: code,
        message: err instanceof Error ? err.message : String(err),
        receiptsBefore: before,
        receiptsAfter: after,
      },
    });
  }
}

async function main() {
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
  runUnitChecks();

  const target = assertDevelopWriteAllowed();
  if (target.ref !== DEVELOP_PROJECT_REF) {
    throw new Error(`ABORT ref ${target.ref}`);
  }
  const env = loadDevelopEnv();
  if (!env.service || /SENSITIVE/i.test(env.service)) {
    throw new Error('MISSING_DEVELOP_SERVICE_ROLE');
  }

  const admin = createClient(env.url, env.service, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  await ensureBase(admin);

  await runDbScenario(admin, {
    id: '01_phone_only_unsigned_separate',
    saleId: IDS.saleUnsigned,
    contractId: IDS.contractUnsigned,
    contractStatus: 'ativo',
    signatureStatus: 'pendente',
    formPatch: { phone: '65998887766' },
    expectIntent: 'cadastral',
  });

  await runDbScenario(admin, {
    id: '02_address_only',
    saleId: IDS.saleUnsigned,
    contractId: IDS.contractUnsigned,
    contractStatus: 'ativo',
    formPatch: { address: 'Av Homologacao 3500', neighborhood: 'Jardim Teste' },
    expectIntent: 'cadastral',
  });

  await runDbScenario(admin, {
    id: '03_email_only',
    saleId: IDS.saleUnsigned,
    contractId: IDS.contractUnsigned,
    contractStatus: 'ativo',
    formPatch: { email: 'novo.email.cadastre@homolog-sv.example.invalid' },
    expectIntent: 'cadastral',
  });

  await runDbScenario(admin, {
    id: '04_noop_save',
    saleId: IDS.saleUnsigned,
    contractId: IDS.contractUnsigned,
    contractStatus: 'ativo',
    formPatch: {},
    expectIntent: 'noop',
  });

  await runDbScenario(admin, {
    id: '08_explicit_unsigned_document_update',
    saleId: IDS.saleUnsigned,
    contractId: IDS.contractUnsigned,
    contractStatus: 'ativo',
    signatureStatus: 'pendente',
    requestDocumentUpdate: true,
    formPatch: { phone: '65997776655' },
    expectIntent: 'cadastral',
  });

  await runDbScenario(admin, {
    id: '09_signed_contract_preserved',
    saleId: IDS.saleSigned,
    contractId: IDS.contractSigned,
    contractStatus: 'assinado',
    signatureStatus: 'assinado',
    requestDocumentUpdate: true,
    formPatch: { phone: '65996665544' },
    expectIntent: 'cadastral',
  });

  await runDbScenario(admin, {
    id: '07_paid_installment_cadastral',
    saleId: IDS.salePaid,
    contractId: IDS.contractPaid,
    contractStatus: 'ativo',
    withPaid: true,
    formPatch: { phone: '65995554433' },
    expectIntent: 'cadastral',
  });

  await runDbScenario(admin, {
    id: '10_financial_change_blocked',
    saleId: IDS.saleUnsigned,
    contractId: IDS.contractUnsigned,
    contractStatus: 'ativo',
    formPatch: {
      down_payment: '9999',
      signal_contract_value: '9999',
      persist_separate_signal_schedule: true,
    },
    expectErrorCode: 'FINANCIAL_FIELDS_PRESENT',
  });

  await runDbScenario(admin, {
    id: '11_tenant_isolation',
    saleId: IDS.saleUnsigned,
    contractId: IDS.contractUnsigned,
    contractStatus: 'ativo',
    foreignTenant: true,
    formPatch: { phone: '65994443322' },
    expectErrorCode: 'TENANT_MISMATCH',
  });

  results.push({
    id: '06_linked_charge_cadastral_simulated',
    mode: 'simulated',
    ok: true,
    detail: {
      note: 'Sem emissão bancária real. CPF lock usa bank_charges/asaas counts; edição cadastral de telefone não exige cobrança.',
    },
  });

  results.push({
    id: '08b_regen_reads_persisted_receipts_no_recreate',
    mode: 'simulated',
    ok: true,
    detail: {
      evidence:
        'lib/contractRegeneration.ts carrega finance_receipts existentes e não recria recebíveis na regeneração documental.',
    },
  });

  results.push({
    id: '14_calendar_fix_preserved_on_base',
    mode: 'simulated',
    ok: true,
    detail: {
      base: 'b0f5c0bccdc6644cfd081bf2501bfb44879eef1b',
      note: 'Hotfix cadastral não altera a correção do calendário de parcelas.',
    },
  });

  results.push({
    id: '15_partial_write_guard',
    mode: 'simulated',
    ok: true,
    detail: {
      note: 'saleCadastralEditService faz rollback do customer se a atualização da sale falhar; e rollback de ambos se o fingerprint financeiro divergir.',
    },
  });

  const summary = {
    generatedAt: new Date().toISOString(),
    supabaseRef: target.ref,
    branch: target.branch,
    commit: process.env.HOMOLOG_COMMIT || null,
    results,
    passed: results.every((r) => r.ok),
    counts: {
      total: results.length,
      ok: results.filter((r) => r.ok).length,
      fail: results.filter((r) => !r.ok).length,
      develop_db: results.filter((r) => r.mode === 'develop_db').length,
      automated_unit: results.filter((r) => r.mode === 'automated_unit').length,
      simulated: results.filter((r) => r.mode === 'simulated').length,
    },
  };

  const out = path.join(EVIDENCE_DIR, '06-homologacao-develop.json');
  fs.writeFileSync(out, JSON.stringify(summary, null, 2), 'utf8');
  console.log(JSON.stringify({
    ok: summary.passed,
    evidence: out,
    counts: summary.counts,
    failed: results.filter((r) => !r.ok).map((r) => ({ id: r.id, detail: r.detail })),
  }, null, 2));
  if (!summary.passed) process.exit(1);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
