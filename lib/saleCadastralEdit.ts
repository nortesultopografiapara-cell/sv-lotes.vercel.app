/**
 * Edição exclusivamente cadastral de venda.
 * Não recalcula sinal/lote, não mexe em recebíveis, cobranças, caixa ou comissões.
 */

import { parseCurrencyBRLNumber } from '@/lib/currencyBrl';
import { onlyDigits } from '@/lib/inputMasks';
import { resolveSaleSpouseContext, SALE_SPOUSE_DB_FIELDS } from '@/lib/saleSpouseFields';

export const SALE_CADASTRAL_EDIT_CPF_LOCKED_MESSAGE =
  'Não é possível alterar o CPF/CNPJ deste cliente enquanto houver pagamentos ou cobranças bancárias vinculadas à venda.';

export const SALE_CADASTRAL_EDIT_TITLE_TRANSFER_MESSAGE =
  'O CPF/CNPJ e o nome informados são de outra pessoa. Troca de comprador não é correção cadastral: use Disponibilizar → Alterar venda → Transferência de titularidade.';

export const SALE_CADASTRAL_EDIT_FINANCIAL_MESSAGE =
  'A alteração inclui campos financeiros. Use a edição completa da venda.';

export const SALE_CADASTRAL_CUSTOMER_FIELDS = [
  'name',
  'phone',
  'email',
  'rg',
  'rg_issuer',
  'rg_issuer_state',
  'profession',
  'nationality',
  'marital_status',
  'civil_state',
  'address',
  'address_number',
  'neighborhood',
  'city',
  'state',
  'state_uf',
  'zip_code',
  'address_complement',
  'trade_name',
] as const;

export type SaleCadastralCustomerField = (typeof SALE_CADASTRAL_CUSTOMER_FIELDS)[number];

export type SaleCadastralEditIntent =
  | 'noop'
  | 'cadastral'
  | 'financial'
  | 'cpf_forbidden'
  | 'title_transfer';

export type SaleCadastralFormLike = {
  name?: string | null;
  phone?: string | null;
  email?: string | null;
  cpf_cnpj?: string | null;
  rg?: string | null;
  rg_issuer?: string | null;
  rg_issuer_state?: string | null;
  profession?: string | null;
  nationality?: string | null;
  civil_state?: string | null;
  marital_status?: string | null;
  address?: string | null;
  address_number?: string | null;
  neighborhood?: string | null;
  city?: string | null;
  state_uf?: string | null;
  zip_code?: string | null;
  address_complement?: string | null;
  trade_name?: string | null;
  has_spouse?: boolean;
  sale_spouse_name?: string | null;
  sale_spouse_nationality?: string | null;
  sale_spouse_marital_status?: string | null;
  sale_spouse_profession?: string | null;
  sale_spouse_rg?: string | null;
  sale_spouse_rg_issuer?: string | null;
  sale_spouse_cpf?: string | null;
  sale_spouse_phone?: string | null;
  sale_spouse_email?: string | null;
  sale_spouse_address?: string | null;
  payment_type?: string | null;
  discount_value?: string | null;
  down_payment?: string | null;
  down_payment_due_date?: string | null;
  installments_count?: string | number | null;
  first_installment_due_date?: string | null;
  first_due_date?: string | null;
  broker_id?: string | null;
  financial_account_id?: string | null;
  lot_value?: number | null;
  final_value?: number | null;
  signal_contract_value?: string | null;
  signal_paid_at_sale?: string | null;
  signal_remaining_payment_mode?: string | null;
  signal_remaining_installments?: string | null;
  signal_installment_count?: string | null;
  signal_first_due_date?: string | null;
  installment_definition_mode?: string | null;
  regular_installment_amount?: string | null;
  generate_residual_installment?: boolean | null;
  use_balloon_installments?: boolean | null;
  persist_separate_signal_schedule?: boolean | null;
  lot_schedule_start_mode?: string | null;
  hold_lot_charges_until_signal_settled?: boolean | null;
};

function normText(value: unknown): string {
  return String(value ?? '')
    .trim()
    .replace(/\s+/g, ' ')
    .toUpperCase();
}

function normEmail(value: unknown): string {
  return String(value ?? '').trim().toLowerCase();
}

function normPhone(value: unknown): string {
  return onlyDigits(String(value ?? ''));
}

function normDoc(value: unknown): string {
  return onlyDigits(String(value ?? ''));
}

function moneyCents(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.round(value * 100);
  }
  return Math.round(parseCurrencyBRLNumber(String(value ?? '')) * 100);
}

function day(value: unknown): string {
  return String(value ?? '').slice(0, 10);
}

function sameMoney(a: unknown, b: unknown): boolean {
  return Math.abs(moneyCents(a) - moneyCents(b)) <= 1;
}

export function customerDocumentDigitsChanged(
  before: Record<string, unknown> | null | undefined,
  form: SaleCadastralFormLike,
): boolean {
  const previous = normDoc(before?.cpf_cnpj ?? before?.document);
  const next = normDoc(form.cpf_cnpj);
  if (!next) return false;
  if (!previous) return false;
  return previous !== next;
}

export function saleHasCpfLockingFinancialLinks(input: {
  paidReceiptCount: number;
  bankChargeCount: number;
  asaasChargeCount?: number;
}): boolean {
  return (
    Number(input.paidReceiptCount || 0) > 0
    || Number(input.bankChargeCount || 0) > 0
    || Number(input.asaasChargeCount || 0) > 0
  );
}

/** Venda antiga sem modo gravado foi definida por quantidade de parcelas. */
export function normalizeInstallmentDefinitionMode(value: unknown): string {
  return String(value ?? '').trim().toUpperCase() || 'BY_COUNT';
}

/** O formulário fora do sinal separado envia signal_contract_value vazio; vale a entrada. */
export function formContractDownPayment(form: SaleCadastralFormLike): string | null | undefined {
  const signal = String(form.signal_contract_value ?? '').trim();
  return signal !== '' ? form.signal_contract_value : form.down_payment;
}

function nameTokens(value: unknown): string[] {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .split(/[^A-Z0-9]+/)
    .filter((token) => token.length >= 2 && !['DA', 'DE', 'DO', 'DAS', 'DOS', 'E'].includes(token));
}

/**
 * CPF/CNPJ e nome trocados juntos indicam outro comprador, não correção de cadastro.
 * Correção de grafia mantém o primeiro nome e a maior parte dos sobrenomes.
 */
export function customerChangeLooksLikeTitleTransfer(
  before: Record<string, unknown> | null | undefined,
  form: SaleCadastralFormLike,
): boolean {
  if (!customerDocumentDigitsChanged(before, form)) return false;
  const previous = nameTokens(before?.name);
  const next = nameTokens(form.name);
  if (!previous.length || !next.length) return false;
  if (previous[0] !== next[0]) return true;
  const nextSet = new Set(next);
  const shared = previous.filter((token) => nextSet.has(token)).length;
  return shared * 2 < Math.max(previous.length, next.length);
}

export function hasSaleFinancialFormChanges(input: {
  saleBefore: Record<string, unknown>;
  form: SaleCadastralFormLike;
}): boolean {
  const sale = input.saleBefore;
  const form = input.form;
  const opt = (value: unknown) => String(value ?? '').trim();

  // Datas: só contam se ambos os lados estiverem preenchidos e forem diferentes.
  // Evita falso positivo quando o formulário omite/esvazia um campo já persistido
  // sem intenção financeira (ruído de hidratação).
  const saleFirstDue = sale.first_installment_due_date ?? sale.first_due_date;
  const formFirstDue = form.first_installment_due_date ?? form.first_due_date;
  const dueChanged =
    (Boolean(day(saleFirstDue))
      && Boolean(day(formFirstDue))
      && day(saleFirstDue) !== day(formFirstDue))
    || (Boolean(day(sale.down_payment_due_date))
      && Boolean(day(form.down_payment_due_date))
      && day(sale.down_payment_due_date) !== day(form.down_payment_due_date));

  const brokerBefore = opt(sale.broker_id);
  const brokerNext = opt(form.broker_id);
  const accountBefore = opt(sale.financial_account_id);
  const accountNext = opt(form.financial_account_id);

  const signalScheduleChanged =
    opt(sale.signal_installment_count) !== opt(form.signal_installment_count)
    || (
      Boolean(day(sale.signal_first_due_date))
      && Boolean(day(form.signal_first_due_date))
      && day(sale.signal_first_due_date) !== day(form.signal_first_due_date)
    )
    || (
      form.signal_paid_at_sale != null
      && opt(form.signal_paid_at_sale) !== ''
      && !sameMoney(sale.signal_paid_at_sale, form.signal_paid_at_sale)
    )
    || opt(sale.signal_remaining_payment_mode) !== opt(form.signal_remaining_payment_mode)
    || opt(sale.signal_remaining_installments) !== opt(form.signal_remaining_installments)
    || (
      opt(form.lot_schedule_start_mode) !== ''
      && opt(sale.lot_schedule_start_mode) !== opt(form.lot_schedule_start_mode)
    )
    || (
      typeof form.hold_lot_charges_until_signal_settled === 'boolean'
      && Boolean(sale.hold_lot_charges_until_signal_settled)
        !== form.hold_lot_charges_until_signal_settled
    );

  const residualChanged =
    typeof form.generate_residual_installment === 'boolean'
    && Boolean(sale.has_residual_installment) !== form.generate_residual_installment;

  const modeBefore = normalizeInstallmentDefinitionMode(sale.installment_definition_mode);
  const modeNext = opt(form.installment_definition_mode);
  const modeChanged = modeNext !== '' && modeBefore !== normalizeInstallmentDefinitionMode(modeNext);

  const regularChanged =
    form.regular_installment_amount != null
    && opt(form.regular_installment_amount) !== ''
    && !sameMoney(sale.regular_installment_amount, form.regular_installment_amount);

  const balloonChanged =
    typeof form.use_balloon_installments === 'boolean'
    && Boolean(sale.use_balloon_installments) !== form.use_balloon_installments;

  return (
    opt(sale.payment_type) !== opt(form.payment_type)
    || Number(sale.installments_count || 0) !== Number(form.installments_count || 0)
    || !sameMoney(sale.total_value ?? sale.agreed_price, form.final_value ?? form.lot_value)
    || !sameMoney(sale.down_payment, formContractDownPayment(form))
    || !sameMoney(sale.discount, form.discount_value)
    || modeChanged
    || regularChanged
    || residualChanged
    || dueChanged
    || brokerBefore !== brokerNext
    || (accountNext !== '' && accountBefore !== accountNext)
    || signalScheduleChanged
    || balloonChanged
    || Boolean(form.persist_separate_signal_schedule)
  );
}

export function hasSaleCadastralFormChanges(input: {
  customerBefore: Record<string, unknown>;
  saleBefore: Record<string, unknown>;
  form: SaleCadastralFormLike;
}): boolean {
  const customer = input.customerBefore;
  const sale = input.saleBefore;
  const form = input.form;

  const customerChanged =
    normText(customer.name) !== normText(form.name)
    || normPhone(customer.phone) !== normPhone(form.phone)
    || normEmail(customer.email) !== normEmail(form.email)
    || normText(customer.rg) !== normText(form.rg)
    || normText(customer.rg_issuer) !== normText(form.rg_issuer)
    || normText(customer.rg_issuer_state) !== normText(form.rg_issuer_state)
    || normText(customer.profession) !== normText(form.profession)
    || normText(customer.nationality) !== normText(form.nationality)
    || normText(customer.marital_status ?? customer.civil_state)
      !== normText(form.civil_state ?? form.marital_status)
    || normText(customer.address) !== normText(form.address)
    || (form.address_number !== undefined
      && normText(customer.address_number) !== normText(form.address_number))
    || normText(customer.neighborhood) !== normText(form.neighborhood)
    || normText(customer.city) !== normText(form.city)
    || normText(customer.state ?? customer.state_uf) !== normText(form.state_uf)
    || onlyDigits(String(customer.zip_code || '')) !== onlyDigits(String(form.zip_code || ''))
    || normText(customer.address_complement) !== normText(form.address_complement)
    || normText(customer.trade_name) !== normText(form.trade_name);

  const spouseChanged =
    resolveSaleSpouseContext(sale).hasSpouse !== Boolean(form.has_spouse)
    || SALE_SPOUSE_DB_FIELDS.some((field) => {
      const before = sale[field];
      const next = form[field as keyof SaleCadastralFormLike];
      if (field === 'sale_spouse_cpf') {
        return normDoc(before) !== normDoc(next);
      }
      if (field === 'sale_spouse_phone') {
        return normPhone(before) !== normPhone(next);
      }
      if (field === 'sale_spouse_email') {
        return normEmail(before) !== normEmail(next);
      }
      return normText(before) !== normText(next);
    });

  return customerChanged || spouseChanged;
}

type CadastralFieldSpec = {
  key: keyof SaleCadastralFormLike;
  same: (a: unknown, b: unknown) => boolean;
  persisted: (customer: Record<string, unknown>, sale: Record<string, unknown>) => unknown;
};

const sameText = (a: unknown, b: unknown) => normText(a) === normText(b);
const sameDigits = (a: unknown, b: unknown) => onlyDigits(String(a ?? '')) === onlyDigits(String(b ?? ''));
const sameEmail = (a: unknown, b: unknown) => normEmail(a) === normEmail(b);
const customerValue = (...keys: string[]) => (customer: Record<string, unknown>) => {
  for (const key of keys) {
    const value = customer[key];
    if (value != null && String(value).trim() !== '') return value;
  }
  return '';
};

const CADASTRAL_FIELD_SPECS: CadastralFieldSpec[] = [
  { key: 'name', same: sameText, persisted: customerValue('name') },
  { key: 'phone', same: sameDigits, persisted: customerValue('phone') },
  { key: 'email', same: sameEmail, persisted: customerValue('email') },
  { key: 'rg', same: sameText, persisted: customerValue('rg') },
  { key: 'rg_issuer', same: sameText, persisted: customerValue('rg_issuer') },
  { key: 'rg_issuer_state', same: sameText, persisted: customerValue('rg_issuer_state') },
  { key: 'profession', same: sameText, persisted: customerValue('profession') },
  { key: 'nationality', same: sameText, persisted: customerValue('nationality', 'nacionalidade') },
  { key: 'civil_state', same: sameText, persisted: customerValue('marital_status', 'civil_state') },
  { key: 'marital_status', same: sameText, persisted: customerValue('marital_status', 'civil_state') },
  { key: 'address', same: sameText, persisted: customerValue('address') },
  { key: 'address_number', same: sameText, persisted: customerValue('address_number') },
  { key: 'neighborhood', same: sameText, persisted: customerValue('neighborhood') },
  { key: 'city', same: sameText, persisted: customerValue('city') },
  { key: 'state_uf', same: sameText, persisted: customerValue('state', 'state_uf') },
  { key: 'zip_code', same: sameDigits, persisted: customerValue('zip_code', 'cep') },
  { key: 'address_complement', same: sameText, persisted: customerValue('address_complement') },
  { key: 'trade_name', same: sameText, persisted: customerValue('trade_name') },
  ...SALE_SPOUSE_DB_FIELDS.map((field): CadastralFieldSpec => ({
    key: field as keyof SaleCadastralFormLike,
    same: field === 'sale_spouse_cpf' || field === 'sale_spouse_phone'
      ? sameDigits
      : field === 'sale_spouse_email'
        ? sameEmail
        : sameText,
    persisted: (_customer, sale) => sale[field] ?? '',
  })),
];

/**
 * O formulário de edição preenche campos vazios do cadastro com sugestões
 * (ex.: UF emissor = UF do endereço). Campo que o usuário não alterou em
 * relação ao formulário carregado volta ao valor gravado: não conta como
 * alteração cadastral nem é gravado. Campos alterados seguem para as
 * verificações normais.
 */
export function cadastralFormWithUntouchedFieldsAsPersisted<T extends SaleCadastralFormLike>(input: {
  form: T;
  baselineForm: Partial<SaleCadastralFormLike> | null | undefined;
  customerBefore: Record<string, unknown>;
  saleBefore: Record<string, unknown>;
}): T {
  const baseline = input.baselineForm;
  if (!baseline) return input.form;
  const next: Record<string, unknown> = { ...input.form };
  for (const spec of CADASTRAL_FIELD_SPECS) {
    if (!(spec.key in input.form) || !(spec.key in baseline)) continue;
    if (!spec.same(input.form[spec.key], baseline[spec.key])) continue;
    next[spec.key] = spec.persisted(input.customerBefore, input.saleBefore);
  }
  return next as T;
}

export function classifySaleCadastralEdit(input: {
  saleBefore: Record<string, unknown>;
  customerBefore: Record<string, unknown>;
  form: SaleCadastralFormLike;
  paidReceiptCount?: number;
  bankChargeCount?: number;
  asaasChargeCount?: number;
}): { intent: SaleCadastralEditIntent; reason: string } {
  const financial = hasSaleFinancialFormChanges(input);
  const cadastral = hasSaleCadastralFormChanges(input);
  const cpfChanged = customerDocumentDigitsChanged(input.customerBefore, input.form);

  if (customerChangeLooksLikeTitleTransfer(input.customerBefore, input.form)) {
    return { intent: 'title_transfer', reason: SALE_CADASTRAL_EDIT_TITLE_TRANSFER_MESSAGE };
  }

  if (cpfChanged) {
    if (
      saleHasCpfLockingFinancialLinks({
        paidReceiptCount: input.paidReceiptCount || 0,
        bankChargeCount: input.bankChargeCount || 0,
        asaasChargeCount: input.asaasChargeCount || 0,
      })
    ) {
      return { intent: 'cpf_forbidden', reason: SALE_CADASTRAL_EDIT_CPF_LOCKED_MESSAGE };
    }
  }

  if (financial) {
    return { intent: 'financial', reason: SALE_CADASTRAL_EDIT_FINANCIAL_MESSAGE };
  }

  if (!cadastral && !cpfChanged) {
    return { intent: 'noop', reason: 'Sem alterações cadastrais.' };
  }

  return { intent: 'cadastral', reason: 'Alteração exclusivamente cadastral.' };
}

export function buildCadastralCustomerPatch(input: {
  customerBefore: Record<string, unknown>;
  form: SaleCadastralFormLike;
  allowCpfChange: boolean;
}): Record<string, unknown> {
  const form = input.form;
  const patch: Record<string, unknown> = {
    name: String(form.name || '').trim().toUpperCase() || null,
    phone: String(form.phone || '').trim() || null,
    email: form.email == null || String(form.email).trim() === ''
      ? null
      : String(form.email).trim().toLowerCase(),
    rg: String(form.rg || '').trim() || null,
    rg_issuer: String(form.rg_issuer || '').trim() || null,
    rg_issuer_state: String(form.rg_issuer_state || '').trim().toUpperCase() || null,
    profession: String(form.profession || '').trim() || null,
    nationality: String(form.nationality || '').trim() || null,
    marital_status: String(form.civil_state || form.marital_status || '').trim() || null,
    civil_state: String(form.civil_state || form.marital_status || '').trim() || null,
    address: String(form.address || '').trim().toUpperCase() || null,
    neighborhood: String(form.neighborhood || '').trim().toUpperCase() || null,
    city: String(form.city || '').trim().toUpperCase() || null,
    state: String(form.state_uf || '').trim().toUpperCase() || null,
    state_uf: String(form.state_uf || '').trim().toUpperCase() || null,
    zip_code: String(form.zip_code || '').trim() || null,
    address_complement: String(form.address_complement || '').trim() || null,
    trade_name: String(form.trade_name || '').trim() || null,
  };

  // Chamadas que não enviam o campo não podem apagar o número já cadastrado.
  if (form.address_number !== undefined) {
    patch.address_number = String(form.address_number ?? '').trim() || null;
  }

  if (input.allowCpfChange && form.cpf_cnpj != null && String(form.cpf_cnpj).trim()) {
    const digits = normDoc(form.cpf_cnpj);
    patch.cpf_cnpj = digits || null;
    patch.document = digits || null;
  }

  return patch;
}

export function buildCadastralSaleSpousePatch(form: SaleCadastralFormLike): Record<string, unknown> {
  // has_spouse é flag de UI; não existe como coluna em todos os ambientes.
  const spouseTouched =
    typeof form.has_spouse === 'boolean'
    || SALE_SPOUSE_DB_FIELDS.some((field) => form[field as keyof SaleCadastralFormLike] !== undefined);
  if (!spouseTouched) {
    return {};
  }

  const patch: Record<string, unknown> = {};
  if (form.has_spouse === false) {
    for (const field of SALE_SPOUSE_DB_FIELDS) {
      patch[field] = null;
    }
    return patch;
  }

  for (const field of SALE_SPOUSE_DB_FIELDS) {
    const raw = form[field as keyof SaleCadastralFormLike];
    if (raw === undefined) continue;
    if (field === 'sale_spouse_cpf') {
      patch[field] = normDoc(raw) || null;
    } else if (field === 'sale_spouse_email') {
      patch[field] = String(raw || '').trim().toLowerCase() || null;
    } else if (field === 'sale_spouse_phone') {
      patch[field] = String(raw || '').trim() || null;
    } else {
      patch[field] = String(raw || '').trim() || null;
    }
  }
  return patch;
}

export function isContractSignedForCadastralGuard(status: unknown, signatureStatus?: unknown): boolean {
  const st = String(status || '').trim().toLowerCase();
  const sig = String(signatureStatus || '').trim().toUpperCase();
  if (sig === 'SIGNED' || sig === 'COMPLETED') return true;
  return st === 'assinado' || st === 'signed';
}

export function shouldRequestUnsignedContractDocumentUpdate(input: {
  requestDocumentUpdate: boolean;
  contractStatus: unknown;
  signatureStatus?: unknown;
}): boolean {
  if (!input.requestDocumentUpdate) return false;
  return !isContractSignedForCadastralGuard(input.contractStatus, input.signatureStatus);
}

/** Snapshot de preservação financeira para testes/auditoria. */
export type FinancePreservationFingerprint = {
  receiptIds: string[];
  amounts: number[];
  dueDates: string[];
  statuses: string[];
  scheduleGroups: string[];
  chargeIds: string[];
  cashIds: string[];
  contractIds: string[];
  contractStatuses: string[];
  needsRegenerar: boolean[];
};

export function financePreservationEqual(
  before: FinancePreservationFingerprint,
  after: FinancePreservationFingerprint,
): boolean {
  const key = (fp: FinancePreservationFingerprint) =>
    JSON.stringify({
      receiptIds: fp.receiptIds,
      amounts: fp.amounts,
      dueDates: fp.dueDates,
      statuses: fp.statuses,
      scheduleGroups: fp.scheduleGroups,
      chargeIds: fp.chargeIds,
      cashIds: fp.cashIds,
      contractIds: fp.contractIds,
      contractStatuses: fp.contractStatuses,
    });
  return key(before) === key(after);
}

/**
 * Em edição SEPARATE, só persiste o cronograma do sinal quando os campos
 * do sinal realmente mudaram — evita marcar toda edição cadastral como financeira.
 */
export function shouldPersistSeparateSignalScheduleOnEdit(input: {
  saleBefore: Record<string, unknown> | null | undefined;
  signalInstallmentCount: string | number | null | undefined;
  signalFirstDueDate: string | null | undefined;
  signalPaidAtSale?: string | number | null | undefined;
}): boolean {
  const sale = input.saleBefore || {};
  if (String(sale.signal_schedule_mode || '').trim().toUpperCase() !== 'SEPARATE') {
    return false;
  }
  return (
    String(sale.signal_installment_count || '') !== String(input.signalInstallmentCount || '')
    || day(sale.signal_first_due_date) !== day(input.signalFirstDueDate)
    || (
      input.signalPaidAtSale != null
      && String(input.signalPaidAtSale).trim() !== ''
      && !sameMoney(sale.signal_paid_at_sale, input.signalPaidAtSale)
    )
  );
}
