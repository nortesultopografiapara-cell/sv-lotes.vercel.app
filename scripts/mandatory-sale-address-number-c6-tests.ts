/**
 * Número do imóvel na edição exclusivamente cadastral e conferência C6 antes do lote.
 * Dados sintéticos em memória. Não grava banco real e não chama APIs bancárias.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  buildCadastralCustomerPatch,
  cadastralFormWithUntouchedFieldsAsPersisted,
  classifySaleCadastralEdit,
} from '../lib/saleCadastralEdit';
import { applySaleCadastralEdit, SaleCadastralEditError } from '../lib/saleCadastralEditService';
import { customerToFormValues } from '../lib/customerIdentity';
import { extractCustomerAuditChanges } from '../lib/customerAudit';
import {
  assertC6PayersReadyForInstallments,
  c6PayerInputFromCustomer,
} from '../lib/banking/c6/c6SalePayerReadiness';
import { buildC6BankSlipCreateBody, C6BoletoValidationError } from '../lib/banking/c6/c6BoletoValidation';
import { C6_ADDRESS_NUMBER_REQUIRED_MESSAGE } from '../lib/banking/c6/c6PublicMessage';
import {
  clampGenerateMissingChargesQuantity,
  planGenerateMissingCharges,
  splitGenerateMissingChargesBatches,
  SALE_CHARGES_GENERATE_BATCH_LIMIT,
} from '../lib/finance/generateMissingSaleChargesPlan';

type Row = Record<string, unknown>;
type Tables = Record<string, Row[]>;
type Write = { table: string; op: 'insert' | 'update'; patch: Row };

const COMPANY = 'co-rr';
const OTHER_COMPANY = 'co-outra';
const CPF = '52998224725';

let failures = 0;
let passed = 0;
async function check(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (err) {
    failures += 1;
    console.error(`  FALHOU  ${name}\n    ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Supabase em memória com o subconjunto usado pela edição cadastral e pela conferência C6. */
function memoryAdmin(tables: Tables, options: { updateMatchesNothing?: boolean } = {}) {
  const writes: Write[] = [];
  class Query {
    private filters: Array<(row: Row) => boolean> = [];
    private op: 'select' | 'update' | 'insert' = 'select';
    private patch: Row = {};
    private head = false;
    private returning = false;
    constructor(private readonly table: string) {}
    select(_cols?: string, opts?: { head?: boolean; count?: string }) {
      if (this.op === 'select') this.head = Boolean(opts?.head);
      else this.returning = true;
      return this;
    }
    eq(column: string, value: unknown) {
      this.filters.push((row) => String(row[column] ?? '') === String(value ?? ''));
      return this;
    }
    in(column: string, values: unknown[]) {
      const set = new Set(values.map((v) => String(v)));
      this.filters.push((row) => set.has(String(row[column] ?? '')));
      return this;
    }
    not(column: string, operator: string, value: unknown) {
      if (operator === 'eq') this.filters.push((row) => String(row[column] ?? '') !== String(value));
      return this;
    }
    or() {
      return this;
    }
    order() {
      return this;
    }
    limit() {
      return this;
    }
    update(patch: Row) {
      this.op = 'update';
      this.patch = patch;
      return this;
    }
    insert(rows: Row | Row[]) {
      this.op = 'insert';
      for (const row of Array.isArray(rows) ? rows : [rows]) {
        writes.push({ table: this.table, op: 'insert', patch: row });
        (tables[this.table] ||= []).push({ ...row });
      }
      return this;
    }
    maybeSingle() {
      const res = this.run();
      const rows = (res.data as Row[] | null) || [];
      return Promise.resolve({ data: rows[0] ?? null, error: null });
    }
    single() {
      return this.maybeSingle();
    }
    then<T>(resolve: (value: { data: unknown; error: null; count: number | null }) => T) {
      return Promise.resolve(this.run()).then(resolve);
    }
    private matching() {
      return (tables[this.table] || []).filter((row) => this.filters.every((f) => f(row)));
    }
    private run(): { data: unknown; error: null; count: number | null } {
      if (this.op === 'insert') return { data: null, error: null, count: null };
      const rows = this.matching();
      if (this.op === 'update') {
        const hit = options.updateMatchesNothing && this.table === 'customers' ? [] : rows;
        for (const row of hit) Object.assign(row, this.patch);
        writes.push({ table: this.table, op: 'update', patch: this.patch });
        return { data: this.returning ? hit.map((r) => ({ ...r })) : null, error: null, count: null };
      }
      if (this.head) return { data: null, error: null, count: rows.length };
      return { data: rows.map((r) => ({ ...r })), error: null, count: rows.length };
    }
  }
  const admin = { from: (table: string) => new Query(table) } as unknown as SupabaseClient;
  return { admin, writes };
}

function customerRow(overrides: Row = {}): Row {
  return {
    id: 'cust-83',
    tenant_id: COMPANY,
    company_id: COMPANY,
    name: 'COMPRADOR SINTETICO',
    cpf_cnpj: CPF,
    document: CPF,
    email: 'comprador@exemplo.com',
    phone: '94990000000',
    address: 'RUA TESTE QUADRA 37 LOTE 17',
    address_number: null,
    neighborhood: 'BAIRRO',
    city: 'PARAUAPEBAS',
    state: 'PA',
    state_uf: 'PA',
    zip_code: '68.515-000',
    cep: '68.515-000',
    ...overrides,
  };
}

function seed(input: { customer?: Row; contract?: Row; saleTenant?: string } = {}): Tables {
  const receipts: Row[] = [
    { id: 'r-0', sale_id: 'sale-83', customer_id: 'cust-83', installment_number: 0, amount: 3000, due_date: '2026-11-22', status: 'pago', paid_at: '2026-11-22', schedule_group: null },
  ];
  for (let n = 1; n <= 144; n += 1) {
    const month = ((10 + n) % 12) + 1;
    const year = 2026 + Math.floor((10 + n) / 12);
    receipts.push({
      id: `r-${n}`,
      sale_id: 'sale-83',
      customer_id: 'cust-83',
      installment_number: n,
      amount: 500,
      due_date: `${year}-${String(month).padStart(2, '0')}-28`,
      status: 'pendente',
      paid_at: null,
      schedule_group: null,
    });
  }
  return {
    sales: [{
      id: 'sale-83',
      tenant_id: input.saleTenant ?? COMPANY,
      company_id: input.saleTenant ?? COMPANY,
      customer_id: 'cust-83',
      payment_type: 'Parcelado',
      installments_count: 144,
      total_value: 75000,
      agreed_price: 75000,
      down_payment: 3000,
      discount: 0,
      first_installment_due_date: null,
      down_payment_due_date: '2026-11-22',
      broker_id: null,
      financial_account_id: 'acc-c6',
      installment_correction_type: 'IGPM',
    }],
    customers: [
      customerRow(input.customer),
      customerRow({ id: 'cust-outra', tenant_id: OTHER_COMPANY, company_id: OTHER_COMPANY, address_number: null }),
    ],
    finance_receipts: receipts,
    bank_charges: [],
    company_asaas_charges: [],
    cash_movements: [{ id: 'cash-entrada', sale_id: 'sale-83', amount: 3000 }],
    contracts: [{
      id: 'ct-83',
      sale_id: 'sale-83',
      status: 'ativo',
      signature_status: null,
      needs_regenerar: false,
      is_current: true,
      generated_html: '<p>RUA TESTE QUADRA 37 LOTE 17</p>',
      ...input.contract,
    }],
    audit_logs: [],
    customer_audit_logs: [],
  };
}

/** Formulário como o mapa envia: carregado ao abrir, editado e normalizado antes do POST. */
function formFrom(tables: Tables, overrides: Row = {}) {
  const customer = tables.customers.find((c) => c.id === 'cust-83')!;
  const baseline = loadedForm(customer);
  return cadastralFormWithUntouchedFieldsAsPersisted({
    form: { ...baseline, ...overrides },
    baselineForm: baseline as never,
    customerBefore: customer,
    saleBefore: tables.sales[0],
  });
}

function loadedForm(customer: Row) {
  return {
    ...customerToFormValues(customer as never),
    payment_type: 'Parcelado',
    installments_count: '144',
    lot_value: 75000,
    final_value: 75000,
    down_payment: '3.000,00',
    signal_contract_value: '3.000,00',
    discount_value: '',
    down_payment_due_date: '2026-11-22',
    first_installment_due_date: '2026-12-28',
    broker_id: '',
    financial_account_id: 'acc-c6',
    has_spouse: false,
  };
}

function financeSnapshot(tables: Tables) {
  return JSON.stringify({
    receipts: tables.finance_receipts.map((r) => [r.id, r.amount, r.due_date, r.status, r.schedule_group]),
    cash: tables.cash_movements,
    bank: tables.bank_charges,
    asaas: tables.company_asaas_charges,
  });
}

async function editSale(tables: Tables, form: Row, options?: { updateMatchesNothing?: boolean; tenantId?: string }) {
  const { admin, writes } = memoryAdmin(tables, options);
  const result = await applySaleCadastralEdit(admin, {
    saleId: 'sale-83',
    tenantId: options?.tenantId ?? COMPANY,
    userId: 'user-admin',
    callerRole: 'ADMIN',
    form: form as never,
  });
  return { result, writes };
}

function reopen(tables: Tables) {
  return customerToFormValues(tables.customers.find((c) => c.id === 'cust-83') as never);
}

async function main() {
  console.log('== número do imóvel: edição cadastral e C6 ==');

  await check('regressão: só o número alterado era classificado como sem alteração', () => {
    const tables = seed();
    const form = formFrom(tables, { address_number: '17' });
    const before = classifySaleCadastralEdit({
      saleBefore: tables.sales[0],
      customerBefore: tables.customers[0],
      form: { ...form, address_number: undefined },
    });
    assert.equal(before.intent, 'noop', 'sem o campo na comparação a edição vira noop');
    const after = classifySaleCadastralEdit({
      saleBefore: tables.sales[0],
      customerBefore: tables.customers[0],
      form,
    });
    assert.equal(after.intent, 'cadastral', 'número passa a contar como alteração cadastral');
  });

  await check('venda existente sem número: inclusão grava 17 e reabre com 17', async () => {
    const tables = seed();
    assert.equal(reopen(tables).address_number, '', 'começa vazio');
    const { result } = await editSale(tables, formFrom(tables, { address_number: '17' }));
    assert.equal(result.intent, 'cadastral');
    assert.equal(tables.customers[0].address_number, '17', 'persistido em customers.address_number');
    assert.equal(reopen(tables).address_number, '17', 'formulário reaberto mostra 17');
  });

  await check('número já cadastrado: atualização substitui o valor', async () => {
    const tables = seed({ customer: { address_number: '14' } });
    await editSale(tables, formFrom(tables, { address_number: '140' }));
    assert.equal(tables.customers[0].address_number, '140');
  });

  await check('campo não tocado volta ao valor gravado e não é apagado', async () => {
    const tables = seed({ customer: { address_number: '14' } });
    const baseline = formFrom(tables);
    const submitted = { ...baseline, phone: '94991112233' };
    const data = cadastralFormWithUntouchedFieldsAsPersisted({
      form: submitted,
      baselineForm: baseline,
      customerBefore: tables.customers[0],
      saleBefore: tables.sales[0],
    });
    await editSale(tables, data);
    assert.equal(tables.customers[0].address_number, '14', 'número preservado');
    assert.equal(tables.customers[0].phone, '94991112233', 'outro campo gravado');
  });

  await check('chamada sem a chave address_number não apaga o número', () => {
    const patch = buildCadastralCustomerPatch({
      customerBefore: customerRow({ address_number: '14' }),
      form: { name: 'X', address: 'RUA' },
      allowCpfChange: false,
    });
    assert.equal('address_number' in patch, false);
    const cleared = buildCadastralCustomerPatch({
      customerBefore: customerRow({ address_number: '14' }),
      form: { name: 'X', address: 'RUA', address_number: '  ' },
      allowCpfChange: false,
    });
    assert.equal(cleared.address_number, null, 'limpeza explícita vira null, sem valor inventado');
  });

  await check('salvamento sem linha gravada não retorna sucesso', async () => {
    const tables = seed();
    await assert.rejects(
      () => editSale(tables, formFrom(tables, { address_number: '17' }), { updateMatchesNothing: true }),
      (err: unknown) => err instanceof SaleCadastralEditError && err.code === 'CUSTOMER_UPDATE_NOT_PERSISTED',
    );
    assert.equal(tables.customers[0].address_number, null);
  });

  await check('auditoria do cliente registra a mudança do número', async () => {
    const tables = seed();
    await editSale(tables, formFrom(tables, { address_number: '17' }));
    const log = tables.customer_audit_logs[0];
    assert.ok(log, 'linha de auditoria criada');
    const changes = extractCustomerAuditChanges(log.old_data as Row, log.new_data as Row);
    assert.ok(changes.some((c) => c.field === 'address_number' && c.newValue === '17'));
  });

  await check('contrato assinado: nada é escrito em contracts; HTML e estado preservados', async () => {
    const contract = {
      status: 'assinado',
      signature_status: 'SIGNED',
      generated_html: '<p>conteúdo assinado</p>',
      document_hash: 'hash-assinado-original',
    };
    const tables = seed({ contract });
    const before = JSON.stringify(tables.contracts);
    const { result, writes } = await editSale(tables, formFrom(tables, { address_number: '17' }));
    assert.equal(writes.filter((w) => w.table === 'contracts').length, 0, 'sem escrita em contracts');
    assert.equal(JSON.stringify(tables.contracts), before, 'contrato idêntico, hash incluído');
    assert.equal(result.signedContractPreserved, true);
    assert.equal(tables.customers[0].address_number, '17');
  });

  await check('cronogramas, parcelas pagas, caixa e cobranças preservados', async () => {
    const tables = seed();
    const before = financeSnapshot(tables);
    const { result, writes } = await editSale(tables, formFrom(tables, { address_number: '17' }));
    assert.equal(financeSnapshot(tables), before);
    assert.equal(result.financePreserved, true);
    const tablesWritten = new Set(writes.map((w) => w.table));
    for (const t of ['finance_receipts', 'cash_movements', 'bank_charges', 'company_asaas_charges', 'contracts']) {
      assert.equal(tablesWritten.has(t), false, `sem escrita em ${t}`);
    }
    const saleKeys = writes.filter((w) => w.table === 'sales').flatMap((w) => Object.keys(w.patch));
    assert.ok(saleKeys.every((k) => k.startsWith('sale_spouse_')), `sales só recebe cônjuge: ${saleKeys.join(',')}`);
  });

  await check('isolamento: venda de outra empresa é recusada sem gravar', async () => {
    const tables = seed({ saleTenant: OTHER_COMPANY });
    await assert.rejects(
      () => editSale(tables, formFrom(tables, { address_number: '17' })),
      (err: unknown) => err instanceof SaleCadastralEditError && err.code === 'TENANT_MISMATCH',
    );
    assert.equal(tables.customers[0].address_number, null);
  });

  await check('Nova venda: patch do formulário continua gravando o número', async () => {
    const { customerPatchFromForm } = await import('../lib/customerIdentity');
    const patch = customerPatchFromForm({ name: 'NOVO', address_number: '14' } as never);
    assert.equal(patch.address_number, '14');
  });

  await check('payload C6 usa o número atualizado do cadastro', async () => {
    const tables = seed();
    await editSale(tables, formFrom(tables, { address_number: '17' }));
    const body = buildC6BankSlipCreateBody(
      {
        companyId: COMPANY,
        environment: 'SANDBOX',
        external_reference_id: 'REF0001',
        amount: 500,
        due_date: '2027-01-30',
        payer: c6PayerInputFromCustomer(tables.customers[0]),
      },
      new Date('2026-12-22T12:00:00-03:00'),
    );
    assert.equal(body.payer.address.number, 17);
    assert.equal(body.payer.address.street, 'RUA TESTE QUADRA 37 LOTE 17');
  });

  await check('conferência antes do lote: sem número bloqueia sem nenhuma escrita', async () => {
    const tables = seed();
    const { admin, writes } = memoryAdmin(tables);
    await assert.rejects(
      () => assertC6PayersReadyForInstallments(admin, COMPANY, ['r-1', 'r-2', 'r-3', 'r-4', 'r-5']),
      (err: unknown) => err instanceof C6BoletoValidationError && err.message === C6_ADDRESS_NUMBER_REQUIRED_MESSAGE,
    );
    assert.equal(writes.length, 0, 'nenhuma reserva ou escrita');
  });

  await check('conferência antes do lote: com número 17 libera', async () => {
    const tables = seed({ customer: { address_number: '17' } });
    const { admin, writes } = memoryAdmin(tables);
    await assertC6PayersReadyForInstallments(admin, COMPANY, ['r-1', 'r-2']);
    assert.equal(writes.length, 0);
  });

  await check('conferência antes do lote: número não numérico tem a mesma recusa da emissão', async () => {
    const tables = seed({ customer: { address_number: 'S/N' } });
    const { admin } = memoryAdmin(tables);
    await assert.rejects(
      () => assertC6PayersReadyForInstallments(admin, COMPANY, ['r-1']),
      (err: unknown) => err instanceof C6BoletoValidationError && /S\/N/.test(err.message),
    );
  });

  await check('conferência só lê clientes da própria empresa', async () => {
    const tables = seed();
    tables.finance_receipts[1].customer_id = 'cust-outra';
    tables.finance_receipts[2].customer_id = 'cust-outra';
    const { admin } = memoryAdmin(tables);
    await assertC6PayersReadyForInstallments(admin, COMPANY, ['r-1', 'r-2']);
  });

  await check('lote C6 confere o cadastro antes de qualquer emissão', () => {
    const src = readFileSync('lib/finance/saleChargesService.ts', 'utf8');
    const check = src.indexOf('await assertC6PayersReadyForInstallments(');
    const emit = src.indexOf('await emitC6PendingBoletosWhenReleased(');
    assert.ok(check > 0 && emit > 0 && check < emit);
    const route = readFileSync('app/api/finance/c6/sale-charges/generate-missing/route.ts', 'utf8');
    assert.ok(/C6BoletoValidationError[\s\S]*status: 422/.test(route), 'rota devolve 422 com a mensagem');
  });

  await check('emissão parcial de 12: 5+5+2, nunca acima do selecionado', () => {
    const missing = Array.from({ length: 144 }, (_, i) => ({
      id: `r-${i + 1}`,
      installmentNumber: i + 1,
      dueDate: '2027-01-30',
      amount: 500,
    }));
    for (const requested of [3, 6, 12, 7]) {
      const plan = planGenerateMissingCharges({ missingOrdered: missing as never, quantityRequested: requested });
      assert.equal(plan.quantity, requested);
      const batches = splitGenerateMissingChargesBatches(plan.quantity, SALE_CHARGES_GENERATE_BATCH_LIMIT);
      assert.ok(batches.every((b) => b <= 5));
      assert.equal(batches.reduce((a, b) => a + b, 0), requested);
    }
    assert.deepEqual(splitGenerateMissingChargesBatches(12), [5, 5, 2]);
    assert.equal(clampGenerateMissingChargesQuantity(12, 144), 12);
  });

  console.log(`\n${passed} ok, ${failures} falha(s)`);
  if (failures > 0) process.exit(1);
}

void main();
