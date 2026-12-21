'use client';

import { useEffect, useMemo, useState } from 'react';
import { useIsWideDesktop } from '@/hooks/use-mobile';
import { setSaleWorkspaceChromeOpen } from '@/lib/saleWorkspaceChrome';
import { AssistantSaleUiBridge } from '@/components/assistant/AssistantSaleUiBridge';
import { Loader2, X } from 'lucide-react';
import { supabase } from '@/lib/supabase';
import { CustomerSearchPicker } from '@/components/customers/CustomerSearchPicker';
import { SaleDocumentsPanel } from '@/components/sales/SaleDocumentsPanel';
import { BuyerLegalEntityFields } from '@/components/customers/BuyerLegalEntityFields';
import { SaleChargesPanel } from '@/components/sales/SaleChargesPanel';
import { SaleCarneCoverPanel } from '@/components/sales/SaleCarneCoverPanel';
import { DueDateAmendmentPanel } from '@/components/map/DueDateAmendmentPanel';
import {
  customerToFormValues,
  emptyCustomerFormValues,
  loadCustomerById,
  type CustomerFormValues,
} from '@/lib/customerIdentity';
import { validateOptionalCustomerEmail, validateSaleLotFormSubmission } from '@/lib/saleLotFormValidation';
import {
  type CustomerContractValidation,
} from '@/lib/validateCustomerForContract';
import {
  DocumentFieldFeedback,
  documentFieldInputClass,
} from '@/components/customers/DocumentFieldFeedback';
import { useCustomerDocumentAutofill } from '@/hooks/useCustomerDocumentAutofill';
import { InstallmentsCountCombobox } from '@/components/map/InstallmentsCountCombobox';
import { validateInstallmentsCount } from '@/lib/installmentsCount';
import {
  emptySaleSpouseFormFields,
  type SaleSpouseFormFields,
} from '@/lib/saleSpouseFields';
import {
  formatSpouseCpf,
  getSpouseCpfValidationState,
} from '@/lib/saleSpouseCpf';
import {
  applySpouseSuggestionToForm,
  clearSpouseFormFields,
  saleSpouseFormHasContent,
  type CustomerSpouseSuggestion,
} from '@/lib/customerSpouses';
import { listCustomerSpouseSuggestions } from '@/lib/customerSpousesService';
import {
  computeInstallmentDisplayValue,
  resolveInstallmentPrincipal,
  splitInstallmentAmounts,
} from '@/lib/saleInstallmentCalc';
import {
  applySignalAddonToInstallmentAmounts,
  resolveRecantoSignalPlan,
  type SignalRemainingPaymentMode,
} from '@/lib/recantoSignalRemaining';
import {
  buildRecantoSeparateSignalPreview,
  describeCentsInstallments,
  separateLotDueConflictMessage,
  separateLotStartIsCalculated,
  validateRecantoSaleSignalOnSubmit,
  RECANTO_SEPARATE_SIGNAL_PERSIST_WARNING,
  RECANTO_SEPARATE_SIGNAL_SIMULATION_LABEL,
  type RecantoSeparateSignalPreview,
} from '@/lib/recantoSeparateSignalForm';
import { shouldPersistSeparateSignalScheduleOnEdit } from '@/lib/saleCadastralEdit';
import type { RecantoLotStartMode } from '@/lib/recantoBrokerageInstallments';
import {
  buildRecantoLotParcelamentoClauseText,
  formatRecantoLotInstallmentPreview,
  normalizeRecantoInstallmentDefinitionMode,
  resolveRecantoLotInstallmentPlan,
  validateRecantoLotInstallmentPlan,
} from '@/lib/recantoFixedInstallmentPlan';
import {
  applyBalloonToInstallmentAmounts,
  emptyBalloonFormConfig,
  resolveSaleBalloonPlan,
  validateSaleBalloonConfiguration,
  type SaleBalloonFormConfig,
} from '@/lib/saleBalloonInstallments';
import {
  DEFAULT_INSTALLMENT_CORRECTION_TYPE,
  INSTALLMENT_CORRECTION_OPTIONS,
  normalizeInstallmentCorrectionType,
  parseInstallmentCorrectionType,
} from '@/lib/installmentCorrectionType';
import {
  normalizeSaleContractModel,
  type SaleContractModel,
} from '@/lib/contractModel';
import {
  assertLfEstrelaCorrectionCoherentWithHardcodedLegal,
  isInstallmentCorrectionOptionEnabled,
  LF_ESTRELA_CORRECTION_SELECTOR_HINT,
  lfEstrelaRequiresHardcodedIgpm,
  resolvePersistInstallmentCorrectionType,
  resolveProjectInstallmentCorrectionType,
  shouldForceFixedInstallmentCorrection,
  usesSplitDownPaymentFinance,
} from '@/lib/saleFinanceConfig';
import {
  formatCurrencyBRL,
  parseCurrencyBRLNumber,
  serializeCurrencyBRL,
} from '@/lib/currencyBrl';
import {
  formatFinancialAccountLabel,
  type CompanyFinancialAccountResponse,
} from '@/lib/finance/companyFinancialAccountTypes';
import { isTenantEnterpriseAdminRole } from '@/lib/rolePermissions';
import { CurrencyInput } from '@/components/ui/CurrencyInput';
import { SaleBalloonInstallmentsPanel } from '@/components/map/SaleBalloonInstallmentsPanel';
import {
  resolveSalePaymentMode,
  salePaymentModeSelectOptions,
} from '@/lib/salePaymentMode';
import { formatContractDueDateBr } from '@/lib/contractPaymentDates';
import {
  formatBrokerCommissionPreview,
  normalizeBrokerCommissionMode,
  resolveBrokerDefaultCommissionPlan,
  resolveSaleCommissionPlan,
  type BrokerCommissionMode,
} from '@/lib/brokerCommissionMode';

export type LotFormState = CustomerFormValues &
  SaleSpouseFormFields & {
  payment_type: string;
  discount_value: string;
  down_payment: string;
  down_payment_due_date: string;
  installments_count: string;
  first_installment_due_date: string;
  broker_id: string;
  /** true = herda modelo do cadastro do corretor */
  use_broker_default_commission: boolean;
  sale_commission_mode: BrokerCommissionMode;
  sale_commission_percent: number;
  sale_commission_fixed_amount: string;
  financial_account_id: string;
  notes: string;
  installment_correction_type: string;
  signal_amount?: string;
  signal_date?: string;
  signal_payment_method?: string;
  signal_notes?: string;
  reservation_signal_paid?: number;
  /** Recanto: sinal contratado (espelha down_payment). */
  signal_contract_value?: string;
  /** Recanto: valor pago no ato do sinal. */
  signal_paid_at_sale?: string;
  /** Recanto: FIRST_INSTALLMENTS | ALL_INSTALLMENTS */
  signal_remaining_payment_mode?: SignalRemainingPaymentMode | '';
  /** Recanto: qtd de parcelas para o restante (primeiras parcelas). */
  signal_remaining_installments?: string;
  signal_schedule_mode?: 'SEPARATE' | '';
  /** Vencimentos das parcelas de sinal já separadas, por id do recebível. */
  legacy_signal_due_dates?: Record<string, string>;
  /** Edição: gravar o saldo do sinal em parcelas SIGNAL, sem mudar o modo SEPARATE. */
  persist_separate_signal_schedule?: boolean;
  signal_installment_count?: string;
  signal_first_due_date?: string;
  lot_schedule_start_mode?: string;
  hold_lot_charges_until_signal_settled?: boolean;
  /** Recanto: BY_COUNT | FIXED_AMOUNT */
  installment_definition_mode?: string;
  /** Recanto FIXED_AMOUNT: valor fixo da parcela regular (string currency). */
  regular_installment_amount?: string;
  /** Recanto: gerar parcela final de ajuste. */
  generate_residual_installment?: boolean;
  /** Parcelas balão (opcional) — desligado = fluxo idêntico ao atual. */
  use_balloon_installments?: boolean;
  balloon_config?: SaleBalloonFormConfig | null;
  balloon_locked?: boolean;
  /** Atualiza customer_spouses para compras futuras (não altera vendas antigas). */
  update_spouse_registry?: boolean;
};

export type LotFormConfirmPayload = LotFormState & {
  lot_value: number;
  final_value: number;
  installment_value: number;
  /** Confirmação explícita quando sinal e lote mudam de vencimento juntos. */
  confirm_cross_schedule_due_edit?: boolean;
  /** Confirma a identificação das parcelas antigas, sem alterar valores. */
  confirm_legacy_schedule_classification?: boolean;
};

/** Campos legíveis em modais GIS (fundo claro; evita herdar text-white do tema global). */
const GIS_INPUT =
  'form-input-light w-full px-3 py-2 rounded-lg text-sm disabled:cursor-not-allowed';
const GIS_INPUT_DATE =
  'form-input-light w-full px-3 py-2 rounded-lg text-sm [color-scheme:light] disabled:cursor-not-allowed';
const GIS_INPUT_READONLY =
  'form-input-light w-full px-3 py-2 rounded-lg text-sm bg-slate-100 text-slate-700 border-slate-300 cursor-not-allowed';

function readSeparateSignalEditState(data?: Partial<LotFormState> | null): {
  selected: boolean;
  installmentCount: string;
  firstDueDate: string;
  lotStartMode: RecantoLotStartMode | '';
  holdCharges: boolean;
} {
  if (data?.signal_schedule_mode !== 'SEPARATE') {
    return {
      selected: false,
      installmentCount: '',
      firstDueDate: '',
      lotStartMode: 'AFTER_BROKERAGE',
      holdCharges: false,
    };
  }
  const mode = data.lot_schedule_start_mode;
  const lotStartMode: RecantoLotStartMode | '' =
    mode === 'AFTER_BROKERAGE' || mode === 'SIMULTANEOUS' || mode === 'SPECIFIC_DATE'
      ? mode
      : '';
  return {
    selected: true,
    installmentCount: String(data.signal_installment_count || ''),
    firstDueDate: String(data.signal_first_due_date || '').slice(0, 10),
    lotStartMode,
    holdCharges: data.hold_lot_charges_until_signal_settled === true,
  };
}

function emptyLotFormState(installmentCorrectionType: string): LotFormState {
  return {
    ...emptyCustomerFormValues(),
    ...emptySaleSpouseFormFields(),
    payment_type: 'À vista',
    discount_value: '',
    down_payment: '',
    down_payment_due_date: '',
    installments_count: '',
    first_installment_due_date: '',
    broker_id: '',
    use_broker_default_commission: true,
    sale_commission_mode: 'PERCENT',
    sale_commission_percent: 0,
    sale_commission_fixed_amount: '',
    financial_account_id: '',
    notes: '',
    installment_correction_type: installmentCorrectionType,
    signal_contract_value: '',
    signal_paid_at_sale: '',
    signal_remaining_payment_mode: 'FIRST_INSTALLMENTS',
    signal_remaining_installments: '',
    installment_definition_mode: 'BY_COUNT',
    regular_installment_amount: '',
    generate_residual_installment: true,
    use_balloon_installments: false,
    balloon_config: emptyBalloonFormConfig(),
    balloon_locked: false,
    update_spouse_registry: false,
  };
}

type Props = {
  lot: {
    id: string;
    block: string;
    number: string;
    projectName?: string | null;
    status?: string;
    customerId?: string | null;
    project_id?: string | null;
    saleId?: string | null;
    signal_amount?: number | null;
    signal_date?: string | null;
    signal_payment_method?: string | null;
    signal_notes?: string | null;
  };
  actionName: string;
  price: number;
  tenantId: string | null;
  isSuperAdmin: boolean;
  userRole?: string | null;
  prefillFromReservation?: boolean;
  mode?: 'create' | 'edit';
  initialFormData?: Partial<LotFormState>;
  brokers?: {
    id: string;
    name: string;
    commission_percent?: number | string | null;
    commission_mode?: string | null;
    commission_fixed_amount?: number | string | null;
  }[];
  contractModel?: SaleContractModel | string | null;
  /**
   * Liga a opção de parcelar o sinal fora das parcelas do lote.
   * Omitido, permanece desligada. Só tem efeito em RECANTO_PRIMAVERA.
   */
  separateSignalEnabled?: boolean;
  /** Liberação vinda do servidor. O padrão false impede o cliente de confirmar. */
  separateSignalWriteEnabled?: boolean;
  /** Venda existente — necessário para a aba Documentos. */
  saleId?: string | null;
  onClose: () => void;
  onConfirm: (data: LotFormConfirmPayload) => Promise<void>;
  onCustomerValidationFailed?: (validation: CustomerContractValidation) => void;
};

export function CustomerLotFormModal({
  lot,
  actionName,
  price,
  tenantId,
  isSuperAdmin,
  userRole = null,
  prefillFromReservation,
  mode = 'create',
  initialFormData,
  brokers = [],
  contractModel = 'PADRAO',
  separateSignalEnabled,
  separateSignalWriteEnabled = false,
  saleId = null,
  onClose,
  onConfirm,
  onCustomerValidationFailed,
}: Props) {
  const isEditMode = mode === 'edit';
  const [legacySignalRows, setLegacySignalRows] = useState<Array<{
    id: string;
    installment_number: number | string | null;
    amount: number | string | null;
    due_date: string | null;
    status: string | null;
    paid_at: string | null;
  }>>([]);
  const [legacySignalDueDates, setLegacySignalDueDates] = useState<Record<string, string>>({});

  useEffect(() => {
    if (!isEditMode || !saleId) {
      setLegacySignalRows([]);
      setLegacySignalDueDates({});
      return;
    }
    let cancelled = false;
    void supabase
      .from('finance_receipts')
      .select('id, installment_number, amount, due_date, status, paid_at')
      .eq('sale_id', saleId)
      .eq('schedule_group', 'SIGNAL')
      .order('installment_number', { ascending: true })
      .then(({ data }) => {
        if (cancelled) return;
        const rows = data || [];
        setLegacySignalRows(rows);
        setLegacySignalDueDates(Object.fromEntries(
          rows.filter((row) => row.due_date).map((row) => [row.id, String(row.due_date).slice(0, 10)]),
        ));
      });
    return () => {
      cancelled = true;
    };
  }, [isEditMode, saleId]);
  const isWideDesktop = useIsWideDesktop();
  const isSaleWorkspaceDesktop =
    isWideDesktop && !isEditMode && actionName === 'Vendido';
  const isSaleEditWorkspaceDesktop = isWideDesktop && isEditMode;
  const isReservationWorkspaceDesktop =
    isWideDesktop && !isEditMode && actionName === 'Reservado';
  const isSaleFormWorkspaceDesktop =
    isSaleWorkspaceDesktop || isSaleEditWorkspaceDesktop;
  const isWorkspaceDesktop =
    isSaleFormWorkspaceDesktop || isReservationWorkspaceDesktop;

  useEffect(() => {
    setSaleWorkspaceChromeOpen(isWorkspaceDesktop);
    return () => setSaleWorkspaceChromeOpen(false);
  }, [isWorkspaceDesktop]);
  const projectLabel = String(lot.projectName || '').trim();
  const [activeTab, setActiveTab] = useState<
    'dados' | 'cobrancas' | 'capa_carne' | 'documentos'
  >('dados');
  const [formData, setFormData] = useState<LotFormState>(() => ({
    ...emptyLotFormState(
      resolveProjectInstallmentCorrectionType({ contractModel }),
    ),
    ...initialFormData,
  }));
  const [submitting, setSubmitting] = useState(false);
  const persistedSeparate = readSeparateSignalEditState(initialFormData);
  const [separateSignalSelected, setSeparateSignalSelected] = useState(persistedSeparate.selected);
  const [separateSignalInstallmentCount, setSeparateSignalInstallmentCount] = useState(persistedSeparate.installmentCount);
  const [separateSignalFirstDueDate, setSeparateSignalFirstDueDate] = useState(persistedSeparate.firstDueDate);
  const [separateLotStartMode, setSeparateLotStartMode] = useState<RecantoLotStartMode | ''>(
    persistedSeparate.lotStartMode,
  );
  const [holdLotChargesUntilSignalSettled, setHoldLotChargesUntilSignalSettled] = useState(
    persistedSeparate.holdCharges,
  );
  const [prefillLoading, setPrefillLoading] = useState(false);
  const [prefillBanner, setPrefillBanner] = useState<string | null>(null);
  const [financialAccounts, setFinancialAccounts] = useState<CompanyFinancialAccountResponse[]>([]);
  const [financialAccountsLoading, setFinancialAccountsLoading] = useState(false);
  const [financialAccountsUnavailable, setFinancialAccountsUnavailable] = useState(false);
  const [spouseSuggestions, setSpouseSuggestions] = useState<CustomerSpouseSuggestion[]>([]);
  const [spouseSuggestionsLoading, setSpouseSuggestionsLoading] = useState(false);
  const [spouseReuseFromPrior, setSpouseReuseFromPrior] = useState(false);
  const canEditFinancialAccount =
    isSuperAdmin || isTenantEnterpriseAdminRole(userRole);

  useEffect(() => {
    if (initialFormData) {
      setFormData((prev) => ({ ...prev, ...initialFormData }));
      const persisted = readSeparateSignalEditState(initialFormData);
      if (persisted.selected) {
        setSeparateSignalSelected(true);
        setSeparateSignalInstallmentCount(persisted.installmentCount);
        setSeparateSignalFirstDueDate(persisted.firstDueDate);
        setSeparateLotStartMode(persisted.lotStartMode);
        setHoldLotChargesUntilSignalSettled(persisted.holdCharges);
      }
    }
  }, [initialFormData]);

  useEffect(() => {
    if (!lfEstrelaRequiresHardcodedIgpm(contractModel)) return;
    setFormData((prev) =>
      prev.installment_correction_type === 'IGPM'
        ? prev
        : { ...prev, installment_correction_type: 'IGPM' },
    );
  }, [contractModel, initialFormData]);

  useEffect(() => {
    let cancelled = false;

    async function loadFinancialAccounts() {
      if (!tenantId) return;
      setFinancialAccountsLoading(true);
      setFinancialAccountsUnavailable(false);
      try {
        const [accountsRes, projectResRaw] = await Promise.all([
          fetch('/api/finance/financial-accounts', { credentials: 'include' }),
          lot.project_id
            ? supabase
                .from('projects')
                .select('financial_account_id, lf_contract_config_json')
                .eq('id', lot.project_id)
                .maybeSingle()
            : Promise.resolve({ data: null, error: null }),
        ]);

        let projectRes = projectResRaw;
        if (
          lot.project_id &&
          projectRes.error &&
          /lf_contract_config_json/i.test(String(projectRes.error.message || ''))
        ) {
          projectRes = await supabase
            .from('projects')
            .select('financial_account_id')
            .eq('id', lot.project_id)
            .maybeSingle();
        }

        if (cancelled) return;

        if (accountsRes.status === 403 || accountsRes.status === 404) {
          setFinancialAccounts([]);
          setFinancialAccountsUnavailable(true);
          return;
        }

        const accountsJson = await accountsRes.json().catch(() => ({}));
        const accounts = accountsRes.ok
          ? ((accountsJson.accounts as CompanyFinancialAccountResponse[]) ?? [])
          : [];
        setFinancialAccounts(accounts);

        const projectRow = projectRes.data as {
          financial_account_id?: string;
          lf_contract_config_json?: unknown;
        } | null;
        const projectAccountId = String(projectRow?.financial_account_id || '');
        const defaultAccount =
          accounts.find((account) => account.isDefault) || accounts[0] || null;
        const resolvedAccountId = projectAccountId || defaultAccount?.id || '';
        const inheritedCorrection = resolveProjectInstallmentCorrectionType({
          contractModel,
          projectLfConfig: projectRow?.lf_contract_config_json,
        });

        if (resolvedAccountId || (!isEditMode && !initialFormData?.installment_correction_type)) {
          setFormData((prev) => {
            const next = { ...prev };
            if (resolvedAccountId && !prev.financial_account_id) {
              next.financial_account_id = resolvedAccountId;
            }
            if (!isEditMode && !initialFormData?.installment_correction_type) {
              next.installment_correction_type = inheritedCorrection;
            }
            return next;
          });
        }
      } catch {
        if (!cancelled) setFinancialAccounts([]);
      } finally {
        if (!cancelled) setFinancialAccountsLoading(false);
      }
    }

    void loadFinancialAccounts();
    return () => {
      cancelled = true;
    };
  }, [tenantId, lot.project_id, contractModel, isEditMode, initialFormData?.installment_correction_type]);

  useEffect(() => {
    let cancelled = false;
    async function loadSpouseSuggestions() {
      const customerId = String(
        formData.selected_customer_id || lot.customerId || '',
      ).trim();
      if (!tenantId || !customerId || !(actionName === 'Vendido' || isEditMode)) {
        setSpouseSuggestions([]);
        return;
      }
      setSpouseSuggestionsLoading(true);
      try {
        const list = await listCustomerSpouseSuggestions(supabase, {
          companyId: tenantId,
          customerId,
        });
        if (!cancelled) setSpouseSuggestions(list);
      } catch {
        if (!cancelled) setSpouseSuggestions([]);
      } finally {
        if (!cancelled) setSpouseSuggestionsLoading(false);
      }
    }
    void loadSpouseSuggestions();
    return () => {
      cancelled = true;
    };
  }, [
    tenantId,
    formData.selected_customer_id,
    lot.customerId,
    actionName,
    isEditMode,
  ]);

  useEffect(() => {
    let cancelled = false;

    async function loadPrefill() {
      if (isEditMode) return;
      const customerId = lot.customerId;
      if (!prefillFromReservation || !customerId) return;

      setPrefillLoading(true);
      try {
        console.log('RESERVATION_LOADED', { blockId: lot.id, customerId });

        const customer = await loadCustomerById(supabase, customerId);
        if (!customer || cancelled) return;

        let signalAmount = lot.signal_amount;
        let signalDate = lot.signal_date;
        let signalMethod = lot.signal_payment_method;
        let signalNotes = lot.signal_notes;

        const { data: blockRow } = await supabase
          .from('blocks')
          .select(
            'customer_id, signal_amount, signal_date, signal_payment_method, signal_notes, status',
          )
          .eq('id', lot.id)
          .maybeSingle();

        if (blockRow) {
          signalAmount = blockRow.signal_amount ?? signalAmount;
          signalDate = blockRow.signal_date ?? signalDate;
          signalMethod = blockRow.signal_payment_method ?? signalMethod;
          signalNotes = blockRow.signal_notes ?? signalNotes;
        }

        const { data: reservationLog } = await supabase
          .from('reservation_logs')
          .select('customer_id, signal_amount, signal_date, signal_payment_method, signal_notes')
          .eq('block_id', lot.id)
          .eq('status', 'active')
          .order('created_at', { ascending: false })
          .limit(1)
          .maybeSingle();

        if (reservationLog) {
          signalAmount = reservationLog.signal_amount ?? signalAmount;
          signalDate = reservationLog.signal_date ?? signalDate;
          signalMethod = reservationLog.signal_payment_method ?? signalMethod;
          signalNotes = reservationLog.signal_notes ?? signalNotes;
        }

        const paidSignal = Number(signalAmount) || 0;
        const next: LotFormState = {
          ...emptyLotFormState(
            resolveProjectInstallmentCorrectionType({ contractModel }),
          ),
          ...customerToFormValues(customer),
          signal_amount: paidSignal > 0 ? formatCurrencyBRL(paidSignal) : '',
          signal_date: signalDate ? String(signalDate).split('T')[0] : '',
          signal_payment_method: signalMethod || '',
          signal_notes: signalNotes || '',
          reservation_signal_paid: paidSignal,
        };

        if (actionName === 'Vendido' && paidSignal > 0) {
          next.down_payment = formatCurrencyBRL(paidSignal);
          next.payment_type = 'Parcelado';
        }

        if (!cancelled) {
          setFormData(next);
          setPrefillBanner(
            `Dados carregados da reserva: ${customer.name || ''}${
              paidSignal > 0 ? ` · Sinal R$ ${paidSignal.toFixed(2)}` : ''
            }`,
          );
          console.log('CUSTOMER_REUSED_FROM_RESERVATION', { customerId });
          console.log('SALE_FORM_PREFILLED', { customerId, paidSignal });
        }
      } finally {
        if (!cancelled) setPrefillLoading(false);
      }
    }

    void loadPrefill();
    return () => {
      cancelled = true;
    };
  }, [lot.id, lot.customerId, lot.signal_amount, prefillFromReservation, actionName, isEditMode]);

  const discountValue = parseCurrencyBRLNumber(formData.discount_value);
  const paymentType = formData.payment_type || 'À vista';
  const paymentMode = resolveSalePaymentMode({
    payment_type: paymentType,
    installments_count: formData.installments_count,
    down_payment: formData.down_payment,
  });
  const downPaymentStr = formData.down_payment || '';
  const installmentsCountStr = formData.installments_count ?? '';
  const installmentsValidation = paymentMode.isInstallment
    ? validateInstallmentsCount(installmentsCountStr)
    : null;

  const finalValue = Math.max(0, price - discountValue);
  const downPayment = parseCurrencyBRLNumber(downPaymentStr);

  const selectedBroker = useMemo(
    () => brokers.find((b) => b.id === formData.broker_id) || null,
    [brokers, formData.broker_id],
  );

  const commissionPreview = useMemo(() => {
    if (!formData.broker_id || !selectedBroker) return null;
    const plan = resolveSaleCommissionPlan({
      broker: selectedBroker,
      useBrokerDefault: formData.use_broker_default_commission,
      saleCommissionMode: formData.sale_commission_mode,
      saleCommissionPercent: formData.sale_commission_percent,
      saleCommissionFixedAmount: parseCurrencyBRLNumber(
        formData.sale_commission_fixed_amount,
      ),
      saleValue: finalValue,
    });
    return {
      plan,
      ...formatBrokerCommissionPreview(plan),
      brokerName: selectedBroker.name,
    };
  }, [
    formData.broker_id,
    formData.use_broker_default_commission,
    formData.sale_commission_mode,
    formData.sale_commission_percent,
    formData.sale_commission_fixed_amount,
    selectedBroker,
    finalValue,
  ]);

  const applyBrokerDefaultCommission = (brokerId: string) => {
    const broker = brokers.find((b) => b.id === brokerId);
    if (!broker) {
      setField({
        broker_id: brokerId,
        sale_commission_mode: 'NONE',
        sale_commission_percent: 0,
        sale_commission_fixed_amount: '',
      });
      return;
    }
    const defaults = resolveBrokerDefaultCommissionPlan(broker);
    setField({
      broker_id: brokerId,
      sale_commission_mode: defaults.mode,
      sale_commission_percent: defaults.percent,
      sale_commission_fixed_amount:
        defaults.mode === 'FIXED'
          ? serializeCurrencyBRL(String(defaults.fixedAmount))
          : '',
    });
  };
  const installmentsCount =
    installmentsValidation?.valid === true ? installmentsValidation.value : 0;
  const isRecantoSinal = usesSplitDownPaymentFinance(contractModel);
  const isEstrelaSinalForm =
    isRecantoSinal && normalizeSaleContractModel(contractModel) === 'ESTRELA_DO_SUL';
  const isStandardSaleForm = !isRecantoSinal;
  const showsInstallmentCorrectionSelector =
    isStandardSaleForm || isEstrelaSinalForm;
  const signalContractValue = isRecantoSinal
    ? parseCurrencyBRLNumber(
        formData.signal_contract_value || downPaymentStr || '',
      )
    : downPayment;
  const signalPaidAtSale = isRecantoSinal
    ? parseCurrencyBRLNumber(formData.signal_paid_at_sale || '')
    : 0;
  const recantoSignalPlan = isRecantoSinal
    ? resolveRecantoSignalPlan({
        contractValue: signalContractValue,
        paidAtSale: signalPaidAtSale,
        paymentMode: formData.signal_remaining_payment_mode || 'FIRST_INSTALLMENTS',
        remainingInstallments: formData.signal_remaining_installments
          ? Number(formData.signal_remaining_installments)
          : null,
        totalInstallments: installmentsCount,
      })
    : null;
  const installmentDefinitionMode = isRecantoSinal
    ? normalizeRecantoInstallmentDefinitionMode(formData.installment_definition_mode)
    : 'BY_COUNT';
  const regularInstallmentAmountFixed = parseCurrencyBRLNumber(
    formData.regular_installment_amount || '',
  );
  const generateResidualInstallment = formData.generate_residual_installment !== false;

  const balloonPlan = resolveSaleBalloonPlan({
    useBalloon: Boolean(formData.use_balloon_installments),
    installmentsCount,
    contractValue: finalValue,
    config: formData.balloon_config ?? null,
  });
  const installmentPrincipal =
    installmentsCount > 0
      ? resolveInstallmentPrincipal({
          totalValue: finalValue,
          downPayment: isRecantoSinal ? signalContractValue : downPayment,
          contractModel,
        })
      : 0;

  const recantoLotPlan =
    isRecantoSinal && installmentsCount > 0
      ? resolveRecantoLotInstallmentPlan({
          lotValue: installmentPrincipal,
          regularCount: installmentsCount,
          mode: installmentDefinitionMode,
          regularAmount:
            installmentDefinitionMode === 'FIXED_AMOUNT'
              ? regularInstallmentAmountFixed
              : null,
          generateResidual: generateResidualInstallment,
          useBalloon: balloonPlan.enabled,
        })
      : null;

  const balloonComps =
    installmentsCount > 0 &&
    !(isRecantoSinal && installmentDefinitionMode === 'FIXED_AMOUNT')
      ? applyBalloonToInstallmentAmounts(
          installmentPrincipal,
          installmentsCount,
          balloonPlan,
        )
      : [];
  const installmentValue =
    installmentsCount > 0
      ? isRecantoSinal && installmentDefinitionMode === 'FIXED_AMOUNT'
        ? recantoLotPlan?.regularAmount ?? 0
        : balloonPlan.enabled && balloonPlan.items.length > 0
          ? balloonComps[0]?.baseAmount ?? 0
          : computeInstallmentDisplayValue({
              finalValue,
              downPayment: isRecantoSinal ? signalContractValue : downPayment,
              installmentsCount,
              contractModel,
            })
      : 0;
  const lotBaseAmountsForPreview =
    isRecantoSinal && recantoLotPlan
      ? recantoLotPlan.baseAmounts.slice(0, recantoLotPlan.regularCount)
      : balloonPlan.enabled && balloonPlan.items.length > 0
        ? balloonComps.map((c) => c.amount)
        : splitInstallmentAmounts(installmentPrincipal, installmentsCount);
  const recantoInstallmentPreview =
    isRecantoSinal && installmentsCount > 0 && recantoSignalPlan
      ? applySignalAddonToInstallmentAmounts(
          lotBaseAmountsForPreview,
          recantoSignalPlan,
        )
      : null;
  const installmentValueFmt = formatCurrencyBRL(installmentValue);
  const recantoPreviewLines =
    recantoLotPlan && installmentDefinitionMode === 'FIXED_AMOUNT'
      ? formatRecantoLotInstallmentPreview(recantoLotPlan)
      : null;
  const separateSignalPreview = useMemo(
    () => buildRecantoSeparateSignalPreview({
      contractModel,
      enabled: isEditMode || separateSignalEnabled,
      writeEnabled: isEditMode || separateSignalWriteEnabled,
      selected: separateSignalSelected,
      installmentSale: paymentMode.isInstallment,
      lotPrice: finalValue,
      signalContract: signalContractValue,
      paidAtAct: signalPaidAtSale,
      signalInstallmentCount: Number(separateSignalInstallmentCount) || 0,
      actDate: formData.down_payment_due_date,
      signalFirstDueDate: separateSignalFirstDueDate,
      lotInstallmentCount: installmentsCount,
      lotStartMode: separateLotStartMode || (isEditMode ? 'SPECIFIC_DATE' : ''),
      lotSpecificStartDate: formData.first_installment_due_date,
      holdLotChargesUntilSignalSettled,
    }),
    [
      contractModel,
      separateSignalEnabled,
      separateSignalWriteEnabled,
      separateSignalSelected,
      paymentMode.isInstallment,
      finalValue,
      signalContractValue,
      signalPaidAtSale,
      separateSignalInstallmentCount,
      formData.down_payment_due_date,
      separateSignalFirstDueDate,
      installmentsCount,
      separateLotStartMode,
      formData.first_installment_due_date,
      holdLotChargesUntilSignalSettled,
    ],
  );
  const separateLotCalculated =
    separateSignalPreview.active && separateLotStartIsCalculated(separateLotStartMode);
  const separateLotConflict = separateLotDueConflictMessage({
    lotStartMode: separateLotStartMode,
    typedLotDueDate: formData.first_installment_due_date,
    calculatedLotDueDate: separateSignalPreview.schedule?.lotFirstDueDate,
  });

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (separateSignalPreview.confirmBlocked) {
      alert(separateSignalPreview.confirmBlockMessage);
      return;
    }
    let confirmedInstallmentsCount = installmentsCountStr;
    let confirmedInstallmentValue = installmentValue;

    const emailCheck = validateOptionalCustomerEmail(formData.email);
    if (!emailCheck.valid) {
      alert(emailCheck.message);
      return;
    }

    if (actionName === 'Reservado') {
      if (!formData.name?.trim()) {
        alert('Preencha o campo obrigatório: Nome completo.');
        return;
      }
    }

    if (actionName === 'Vendido' || isEditMode) {
      if (paymentMode.isImmediateCash || paymentMode.isSingleFuture) {
        if (discountValue > price) {
          alert('O desconto não pode ser maior que o valor do lote.');
          return;
        }
        if (finalValue <= 0) {
          alert('O valor final não pode ser zero ou negativo.');
          return;
        }
        if (!formData.down_payment_due_date) {
          alert('Por favor, preencha a data de vencimento.');
          return;
        }
      } else {
        if (discountValue > price) {
          alert('O desconto não pode ser maior que o valor do lote.');
          return;
        }
        if (finalValue <= 0) {
          alert('O valor final não pode ser zero ou negativo.');
          return;
        }
        const effectiveDownPayment = isRecantoSinal
          ? signalContractValue
          : downPayment;
        if (effectiveDownPayment > price) {
          alert(
            isRecantoSinal
              ? 'O sinal não pode ser maior que o valor do lote.'
              : 'A entrada não pode ser maior que o valor do lote.',
          );
          return;
        }
        const installmentsResult = validateInstallmentsCount(formData.installments_count);
        if (!installmentsResult.valid) {
          alert(installmentsResult.message);
          return;
        }
        confirmedInstallmentsCount = String(installmentsResult.value);
        confirmedInstallmentValue =
          isRecantoSinal &&
          normalizeRecantoInstallmentDefinitionMode(formData.installment_definition_mode) ===
            'FIXED_AMOUNT'
            ? parseCurrencyBRLNumber(formData.regular_installment_amount || '')
            : computeInstallmentDisplayValue({
                finalValue,
                downPayment: effectiveDownPayment,
                installmentsCount: installmentsResult.value,
                contractModel,
              });

        if (isRecantoSinal) {
          const lotValidation = validateRecantoLotInstallmentPlan({
            lotValue: resolveInstallmentPrincipal({
              totalValue: finalValue,
              downPayment: effectiveDownPayment,
              contractModel,
            }),
            regularCount: installmentsResult.value,
            mode: formData.installment_definition_mode,
            regularAmount: parseCurrencyBRLNumber(
              formData.regular_installment_amount || '',
            ),
            generateResidual: formData.generate_residual_installment !== false,
            useBalloon: Boolean(formData.use_balloon_installments),
          });
          if (!lotValidation.valid) {
            alert(lotValidation.message);
            return;
          }
          const signalValidation = validateRecantoSaleSignalOnSubmit({
            separateActive: separateSignalPreview.active,
            separateInstallmentCount: Number(separateSignalInstallmentCount) || 0,
            contractValue: signalContractValue,
            paidAtSale: signalPaidAtSale,
            embeddedPaymentMode: formData.signal_remaining_payment_mode,
            embeddedRemainingInstallments: formData.signal_remaining_installments
              ? Number(formData.signal_remaining_installments)
              : null,
            totalInstallments: installmentsResult.value,
          });
          if (!signalValidation.valid) {
            alert(signalValidation.message);
            return;
          }
          if (
            (signalContractValue > 0 || signalPaidAtSale > 0) &&
            !formData.down_payment_due_date
          ) {
            alert('Por favor, preencha a data de vencimento do sinal.');
            return;
          }
        } else if (downPayment > 0 && !formData.down_payment_due_date) {
          alert('Por favor, preencha a data de vencimento da entrada.');
          return;
        }
        if (separateLotCalculated) {
          if (!separateSignalPreview.schedule?.lotFirstDueDate) {
            alert(
              separateSignalPreview.error ||
                'Não foi possível calcular o início das parcelas do lote.',
            );
            return;
          }
        } else if (!formData.first_installment_due_date) {
          alert(
            separateSignalPreview.active && separateLotStartMode === 'SPECIFIC_DATE'
              ? 'Por favor, preencha a data específica de início do lote.'
              : 'Por favor, preencha a data de vencimento da primeira parcela.',
          );
          return;
        }

        if (formData.use_balloon_installments && !formData.balloon_locked) {
          const balloonValidation = validateSaleBalloonConfiguration({
            plan: resolveSaleBalloonPlan({
              useBalloon: true,
              installmentsCount: installmentsResult.value,
              contractValue: finalValue,
              config: formData.balloon_config ?? null,
            }),
            paymentType: paymentType,
            installmentsCount: installmentsResult.value,
            principal: resolveInstallmentPrincipal({
              totalValue: finalValue,
              downPayment: effectiveDownPayment,
              contractModel,
            }),
            finalValue,
            entryAmount: isRecantoSinal ? 0 : downPayment,
            firstInstallmentDueDate: formData.first_installment_due_date,
            entryReducesPrincipal: !isRecantoSinal,
          });
          if (!balloonValidation.valid) {
            alert(balloonValidation.message);
            return;
          }
        }
      }
    }

    if (actionName === 'Vendido' || isEditMode) {
      const saleValidation = validateSaleLotFormSubmission({
        form: formData,
        finalValue,
      });
      if (!saleValidation.valid) {
        alert(saleValidation.message || 'Preencha os campos obrigatórios.');
        if (saleValidation.contractValidation) {
          onCustomerValidationFailed?.(saleValidation.contractValidation);
        }
        return;
      }
    }

    setSubmitting(true);
    try {
      const recantoDownPayment = isRecantoSinal
        ? serializeCurrencyBRL(String(signalContractValue || 0))
        : serializeCurrencyBRL(downPaymentStr);
      const persistedCorrection = resolvePersistInstallmentCorrectionType({
        contractModel,
        selected: formData.installment_correction_type,
      });
      assertLfEstrelaCorrectionCoherentWithHardcodedLegal(
        contractModel,
        persistedCorrection,
      );
      const lotFirstDueToSave = separateLotCalculated
        ? separateSignalPreview.schedule?.lotFirstDueDate || ''
        : formData.first_installment_due_date;
      await onConfirm({
        ...formData,
        first_installment_due_date: lotFirstDueToSave || formData.first_installment_due_date,
        legacy_signal_due_dates: legacySignalDueDates,
        payment_type: paymentType,
        discount_value: serializeCurrencyBRL(formData.discount_value),
        down_payment: recantoDownPayment,
        signal_contract_value: isRecantoSinal
          ? serializeCurrencyBRL(String(signalContractValue || 0))
          : '',
        signal_paid_at_sale: isRecantoSinal
          ? serializeCurrencyBRL(String(signalPaidAtSale || 0))
          : '',
        signal_remaining_payment_mode: isRecantoSinal
          ? formData.signal_remaining_payment_mode || 'FIRST_INSTALLMENTS'
          : '',
        signal_remaining_installments: isRecantoSinal
          ? formData.signal_remaining_installments || ''
          : '',
        installment_definition_mode: isRecantoSinal
          ? normalizeRecantoInstallmentDefinitionMode(
              formData.installment_definition_mode,
            )
          : 'BY_COUNT',
        regular_installment_amount:
          isRecantoSinal &&
          normalizeRecantoInstallmentDefinitionMode(
            formData.installment_definition_mode,
          ) === 'FIXED_AMOUNT'
            ? serializeCurrencyBRL(formData.regular_installment_amount || '0')
            : '',
        generate_residual_installment:
          isRecantoSinal &&
          normalizeRecantoInstallmentDefinitionMode(
            formData.installment_definition_mode,
          ) === 'FIXED_AMOUNT'
            ? formData.generate_residual_installment !== false
            : false,
        installments_count: paymentMode.isInstallment
          ? confirmedInstallmentsCount
          : '1',
        lot_value: price,
        final_value: finalValue,
        installment_value: paymentMode.isInstallment
          ? confirmedInstallmentValue
          : finalValue,
        use_balloon_installments:
          paymentMode.isInstallment &&
          Boolean(formData.use_balloon_installments) &&
          !(
            isRecantoSinal &&
            normalizeRecantoInstallmentDefinitionMode(
              formData.installment_definition_mode,
            ) === 'FIXED_AMOUNT'
          ),
        balloon_config:
          paymentMode.isInstallment &&
          formData.use_balloon_installments &&
          !(
            isRecantoSinal &&
            normalizeRecantoInstallmentDefinitionMode(
              formData.installment_definition_mode,
            ) === 'FIXED_AMOUNT'
          )
            ? formData.balloon_config || emptyBalloonFormConfig()
            : null,
        installment_correction_type: persistedCorrection,
        sale_commission_fixed_amount: String(
          parseCurrencyBRLNumber(formData.sale_commission_fixed_amount) || 0,
        ),
        ...(isEditMode && separateSignalPreview.active
          ? {
              ...(shouldPersistSeparateSignalScheduleOnEdit({
                saleBefore: {
                  signal_schedule_mode: 'SEPARATE',
                  signal_installment_count:
                    initialFormData?.signal_installment_count
                    ?? persistedSeparate.installmentCount
                    ?? '',
                  signal_first_due_date:
                    initialFormData?.signal_first_due_date
                    ?? persistedSeparate.firstDueDate
                    ?? '',
                  signal_paid_at_sale:
                    initialFormData?.signal_paid_at_sale
                    ?? formData.signal_paid_at_sale
                    ?? '',
                },
                signalInstallmentCount: separateSignalInstallmentCount,
                signalFirstDueDate: separateSignalFirstDueDate,
                signalPaidAtSale: formData.signal_paid_at_sale,
              })
                ? { persist_separate_signal_schedule: true as const }
                : {}),
              signal_installment_count: separateSignalInstallmentCount,
              signal_first_due_date: separateSignalFirstDueDate,
              signal_remaining_payment_mode: '' as const,
              signal_remaining_installments: '',
            }
          : {}),
        ...(separateSignalWriteEnabled && separateSignalPreview.active && !isEditMode
          ? {
              signal_schedule_mode: 'SEPARATE' as const,
              signal_installment_count: separateSignalInstallmentCount,
              signal_first_due_date: separateSignalFirstDueDate,
              lot_schedule_start_mode: separateLotStartMode,
              hold_lot_charges_until_signal_settled: holdLotChargesUntilSignalSettled,
              signal_remaining_payment_mode: '' as const,
              signal_remaining_installments: '',
            }
          : {}),
      });
    } catch (err) {
      console.error('CUSTOMER_LOT_FORM_SUBMIT_ERROR', err);
      const msg =
        err instanceof Error
          ? err.message
          : 'Não foi possível concluir a operação.';
      alert(msg);
      throw err;
    } finally {
      setSubmitting(false);
    }
  };

  const setField = (patch: Partial<LotFormState>) => {
    setFormData((prev) => ({ ...prev, ...patch }));
  };

  const setSpouseField = (patch: Partial<SaleSpouseFormFields>) => {
    setFormData((prev) => ({
      ...prev,
      ...patch,
      update_spouse_registry: true,
    }));
    setSpouseReuseFromPrior(false);
  };

  const handleSpouseCpfChange = (raw: string) => {
    setSpouseField({ sale_spouse_cpf: formatSpouseCpf(raw) });
  };

  const spouseCpfValidation = getSpouseCpfValidationState(formData.sale_spouse_cpf);

  const applySpouseSuggestion = (suggestion: CustomerSpouseSuggestion) => {
    if (saleSpouseFormHasContent(formData)) {
      const ok = window.confirm(
        'Substituir os dados atuais pelos dados cadastrados anteriormente?',
      );
      if (!ok) return;
    }
    setFormData((prev) => ({
      ...prev,
      ...applySpouseSuggestionToForm(suggestion),
      update_spouse_registry: false,
    }));
    setSpouseReuseFromPrior(true);
  };

  const {
    cpfCnpjValidation,
    cepValidation,
    cepLookupMessage,
    cnpjLookupMessage,
    handleCpfCnpjChange,
    handleCepChange,
  } = useCustomerDocumentAutofill({
    formData,
    setFormData,
    disabled: submitting || prefillLoading,
    fields: {
      cpf_cnpj: 'cpf_cnpj',
      name: 'name',
      address: 'address',
      neighborhood: 'neighborhood',
      city: 'city',
      state_uf: 'state_uf',
      zip_code: 'zip_code',
      email: 'email',
      phone: 'phone',
      trade_name: 'trade_name',
      registration_status: 'registration_status',
      address_number: 'address_number',
      address_complement: 'address_complement',
    },
  });
  const isBuyerPj = cpfCnpjValidation.isCompleteCnpj;

  const onCustomerFormChange = (data: CustomerFormValues) => {
    setFormData((prev) => ({ ...prev, ...data }));
  };

  const title = isSaleEditWorkspaceDesktop
    ? 'Editar venda'
    : isSaleWorkspaceDesktop
    ? 'Nova venda'
    : isReservationWorkspaceDesktop
      ? 'Nova reserva'
    : isEditMode
      ? 'Editar Venda do Lote'
      : formData.selected_customer_id || prefillFromReservation
        ? actionName === 'Vendido'
          ? 'Venda de Lote'
          : 'Reserva de Lote'
        : `Novo Cliente${actionName === 'Vendido' ? ' - Venda de Lote' : ''}`;

  const workspaceShellClass = isSaleFormWorkspaceDesktop
    ? 'sv-modal-shell--sale-workspace'
    : isReservationWorkspaceDesktop
      ? 'sv-modal-shell--sale-workspace sv-modal-shell--reservation-workspace'
      : '';

  const renderEditTabs = (placement: 'shell' | 'body') => {
    if (!isEditMode) return null;
    if (placement === 'shell' && !isSaleEditWorkspaceDesktop) return null;
    if (placement === 'body' && isSaleEditWorkspaceDesktop) return null;
    return (
          <div className={
            isSaleEditWorkspaceDesktop
              ? 'sv-sale-workspace-edit-tabs shrink-0 flex flex-nowrap gap-1 border-b border-gray-200 px-5 bg-white'
              : 'mb-4 flex flex-nowrap gap-1 border-b border-gray-200 overflow-x-auto'
          }>
            <button
              type="button"
              onClick={() => setActiveTab('dados')}
              className={`px-3 py-2 text-sm font-semibold border-b-2 -mb-px transition-colors whitespace-nowrap shrink-0 ${
                activeTab === 'dados'
                  ? 'border-emerald-700 text-emerald-800'
                  : 'border-transparent text-gray-500 hover:text-gray-800'
              }`}
            >
              Dados
            </button>
            {isEditMode && saleId ? (
              <button
                type="button"
                onClick={() => setActiveTab('cobrancas')}
                className={`px-3 py-2 text-sm font-semibold border-b-2 -mb-px transition-colors whitespace-nowrap shrink-0 ${
                  activeTab === 'cobrancas'
                    ? 'border-emerald-700 text-emerald-800'
                    : 'border-transparent text-gray-500 hover:text-gray-800'
                }`}
              >
                Cobranças
              </button>
            ) : null}
            {isEditMode && saleId ? (
              <button
                type="button"
                onClick={() => setActiveTab('capa_carne')}
                className={`px-3 py-2 text-sm font-semibold border-b-2 -mb-px transition-colors whitespace-nowrap shrink-0 ${
                  activeTab === 'capa_carne'
                    ? 'border-emerald-700 text-emerald-800'
                    : 'border-transparent text-gray-500 hover:text-gray-800'
                }`}
              >
                Capa do Carnê
              </button>
            ) : null}
            {isEditMode && saleId ? (
            <button
              type="button"
              onClick={() => setActiveTab('documentos')}
              className={`px-3 py-2 text-sm font-semibold border-b-2 -mb-px transition-colors whitespace-nowrap shrink-0 ${
                activeTab === 'documentos'
                  ? 'border-emerald-700 text-emerald-800'
                  : 'border-transparent text-gray-500 hover:text-gray-800'
              }`}
            >
              Documentos da Venda
            </button>
            ) : null}
          </div>
    );
  };

  return (
    <div className={`sv-modal-overlay z-[1000] pointer-events-auto font-sans${isWorkspaceDesktop ? " sv-modal-overlay--sale-workspace" : ""}`}>
      <AssistantSaleUiBridge
        paymentMode={formData.payment_type}
        customerSelected={Boolean(formData.selected_customer_id)}
        lotId={lot?.id ? String(lot.id) : null}
        projectId={lot?.project_id || null}
        blockNumber={lot?.block || null}
        lotNumber={lot?.number != null ? String(lot.number) : null}
        lotStatus={lot?.status || null}
        installmentsFilled={Boolean(String(formData.installments_count || '').trim())}
        firstDueFilled={Boolean(String(formData.first_installment_due_date || formData.down_payment_due_date || '').trim())}
        brokerSelected={Boolean(formData.broker_id)}
        downPaymentFilled={Boolean(String(formData.down_payment || formData.signal_contract_value || '').trim())}
        isEditMode={isEditMode}
        saleEditTab={isEditMode ? activeTab : null}
      />
      <div className={`sv-modal-shell sv-modal-shell--full-mobile ${workspaceShellClass} bg-white animate-in fade-in slide-in-from-bottom sm:slide-in-from-bottom-0 sm:zoom-in duration-200`}>
        <div className={`sv-modal-header sticky top-0 z-20 border-b border-gray-100 flex items-center justify-between gap-4 bg-white shadow-sm ${isWorkspaceDesktop ? "px-5 py-2 sv-sale-workspace-header" : "p-4"}`}>
          <div className="min-w-0 flex-1">
            <h3 className={`font-bold text-gray-900 tracking-tight ${isWorkspaceDesktop ? "text-base leading-tight" : "text-lg"}`}>{title}</h3>
            <p className="text-xs text-gray-500 mt-0.5">
              {isWorkspaceDesktop
                ? `Lote ${lot.number} · Quadra ${lot.block}${projectLabel ? ` · ${projectLabel}` : ""}`
                : `Lote ${lot.number} - Quadra ${lot.block} (${actionName})`}
            </p>
          </div>
          <div className="flex items-start gap-3 shrink-0">
            {isSaleEditWorkspaceDesktop ? (
              <div className="text-right pt-0.5">
                <p className="text-[10px] font-semibold uppercase tracking-wide text-gray-500">
                  {lot.status || actionName || 'Venda'}
                </p>
                <p className="text-base font-bold text-emerald-800 tabular-nums">
                  {formatCurrencyBRL(finalValue)}
                </p>
              </div>
            ) : isWorkspaceDesktop ? (
              <div className="text-right pt-0.5">
                <p className="text-[10px] font-semibold uppercase tracking-wide text-gray-500">
                  VALOR DO LOTE
                </p>
                <p className="text-base font-bold text-emerald-800 tabular-nums">
                  {formatCurrencyBRL(price)}
                </p>
              </div>
            ) : null}
            <button
              type="button"
              onClick={onClose}
              className="p-2 text-gray-400 hover:text-gray-600 rounded-full hover:bg-gray-200 transition-colors"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {renderEditTabs('shell')}

        <div className={`gis-commercial-modal sv-modal-body flex-1 text-slate-900 ${isWorkspaceDesktop ? "p-3 px-4" : "p-5 pr-4"}`}>
          {prefillLoading && (
            <div className="mb-4 flex items-center gap-2 text-sm text-blue-700">
              <Loader2 className="w-4 h-4 animate-spin" />
              Carregando dados da reserva...
            </div>
          )}
          {prefillBanner && (
            <div className="mb-4 p-3 text-sm bg-emerald-50 border border-emerald-200 text-emerald-900 rounded-lg">
              {prefillBanner}
            </div>
          )}

          {renderEditTabs('body')}

          {activeTab === 'documentos' ? (
            <SaleDocumentsPanel
              saleId={isEditMode ? saleId : null}
              disabled={submitting || prefillLoading}
            />
          ) : activeTab === 'cobrancas' ? (
            <SaleChargesPanel
              saleId={isEditMode ? saleId : null}
              disabled={submitting || prefillLoading}
            />
          ) : activeTab === 'capa_carne' ? (
            <SaleCarneCoverPanel
              saleId={isEditMode ? saleId : null}
              disabled={submitting || prefillLoading}
            />
          ) : (
          <>
          {isEditMode && saleId ? (
            <DueDateAmendmentPanel
              saleId={saleId}
              disabled={submitting || prefillLoading}
            />
          ) : null}
          <form id="customer-lot-form" onSubmit={handleSubmit} className={isSaleFormWorkspaceDesktop ? "sv-sale-workspace-grid" : isReservationWorkspaceDesktop ? "sv-reservation-workspace-grid" : "space-y-6"}>
            <div className={isWorkspaceDesktop ? "sv-sale-workspace-col-client" : "contents"}>
            <div className={isWorkspaceDesktop ? "sv-sale-workspace-card" : "space-y-4"}>
            {!isEditMode && (
              <CustomerSearchPicker
                tenantId={tenantId}
                isSuperAdmin={isSuperAdmin}
                formData={formData}
                onFormChange={onCustomerFormChange}
                disabled={submitting || prefillLoading}
                showCreateNewButton={false}
                compact={isWorkspaceDesktop}
              />
            )}

              <h4 className={isWorkspaceDesktop ? "sv-sale-workspace-card-title" : "text-sm font-bold text-gray-900 border-b pb-1"}>
                {isWorkspaceDesktop ? "Cliente" : "DADOS DO CLIENTE"}
              </h4>
              <div className={isWorkspaceDesktop ? "sv-sale-workspace-fields" : "space-y-4"}>
              <div className={isWorkspaceDesktop ? "sv-sale-ws-row sv-sale-ws-row--full" : undefined}>
                <label className="block text-xs font-semibold text-gray-700 mb-1">{isBuyerPj ? 'Razão social *' : 'Nome Completo *'}</label>
                <input
                  required
                  type="text"
                  value={formData.name}
                  onChange={(e) => setField({ name: e.target.value })}
                  className={GIS_INPUT}
                />
              </div>
              <div className={isWorkspaceDesktop ? "sv-sale-ws-row sv-sale-ws-row--docs" : "contents"}>
              <div className={isWorkspaceDesktop ? "contents" : "grid grid-cols-1 md:grid-cols-2 gap-4"}>
                <div>
                  <label className="block text-xs font-semibold text-gray-700 mb-1">CPF / CNPJ *</label>
                  <input
                    type="text"
                    value={formData.cpf_cnpj}
                    onChange={(e) => handleCpfCnpjChange(e.target.value)}
                    placeholder="000.000.000-00"
                    className={documentFieldInputClass(GIS_INPUT, cpfCnpjValidation.tone)}
                  />
                  <DocumentFieldFeedback
                    message={cpfCnpjValidation.message}
                    tone={cpfCnpjValidation.tone}
                    lookupMessage={cnpjLookupMessage}
                  />
                </div>
                {!isBuyerPj && <div>
                  <label className="block text-xs font-semibold text-gray-700 mb-1">RG *</label>
                  <input
                    type="text"
                    value={formData.rg}
                    onChange={(e) => setField({ rg: e.target.value })}
                    className={GIS_INPUT}
                  />
                </div>}
              </div>
              {!isBuyerPj && <div className={isWorkspaceDesktop ? "contents" : "grid grid-cols-1 md:grid-cols-2 gap-4"}>
                <div>
                  <label className="block text-xs font-semibold text-gray-700 mb-1">Órgão emissor</label>
                  <input
                    type="text"
                    value={formData.rg_issuer}
                    onChange={(e) => setField({ rg_issuer: e.target.value })}
                    className={GIS_INPUT}
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-gray-700 mb-1">UF emissor</label>
                  <input
                    type="text"
                    maxLength={2}
                    value={formData.rg_issuer_state}
                    onChange={(e) => setField({ rg_issuer_state: e.target.value })}
                    className={GIS_INPUT}
                  />
                </div>
              </div>}
              </div>
              <div className={isWorkspaceDesktop ? "sv-sale-ws-row sv-sale-ws-row--contact" : "grid grid-cols-1 md:grid-cols-2 gap-4"}>
                <div className={isWorkspaceDesktop ? "sv-sale-ws-field--phone" : undefined}>
                  <label className="block text-xs font-semibold text-gray-700 mb-1">Telefone</label>
                  <input
                    type="tel"
                    value={formData.phone}
                    onChange={(e) => setField({ phone: e.target.value })}
                    className={GIS_INPUT}
                  />
                </div>
                <div className={isWorkspaceDesktop ? "sv-sale-ws-field--email" : undefined}>
                  <label className="block text-xs font-semibold text-gray-700 mb-1">E-mail</label>
                  <input
                    type="email"
                    value={formData.email}
                    onChange={(e) => setField({ email: e.target.value })}
                    className={GIS_INPUT}
                  />
                </div>
              </div>
              {!isBuyerPj && <div className={isWorkspaceDesktop ? "sv-sale-ws-row sv-sale-ws-row--split" : "grid grid-cols-1 md:grid-cols-2 gap-4"}>
                <div>
                  <label className="block text-xs font-semibold text-gray-700 mb-1">Profissão *</label>
                  <input
                    type="text"
                    value={formData.profession}
                    onChange={(e) => setField({ profession: e.target.value })}
                    className={GIS_INPUT}
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-gray-700 mb-1">Nacionalidade</label>
                  <input
                    type="text"
                    value={formData.nationality || ''}
                    onChange={(e) => setField({ nationality: e.target.value })}
                    className={GIS_INPUT}
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-gray-700 mb-1">Estado Civil *</label>
                  <select
                    value={formData.civil_state}
                    onChange={(e) => setField({ civil_state: e.target.value })}
                    className={GIS_INPUT}
                  >
                    <option value="">Selecione...</option>
                    <option value="Solteiro(a)">Solteiro(a)</option>
                    <option value="Casado(a)">Casado(a)</option>
                    <option value="Divorciado(a)">Divorciado(a)</option>
                    <option value="Viúvo(a)">Viúvo(a)</option>
                    <option value="União Estável">União Estável</option>
                  </select>
                </div>
              </div>}
              <div className={isWorkspaceDesktop ? "sv-sale-ws-row sv-sale-ws-row--full" : undefined}>
                <label className="block text-xs font-semibold text-gray-700 mb-1">Endereço *</label>
                <input
                  type="text"
                  value={formData.address}
                  onChange={(e) => setField({ address: e.target.value })}
                  className={GIS_INPUT}
                />
              </div>
              <div className={isWorkspaceDesktop ? "sv-sale-ws-row sv-sale-ws-row--number" : undefined}>
                <label className="block text-xs font-semibold text-gray-700 mb-1">Número do imóvel</label>
                <input
                  type="text"
                  inputMode="numeric"
                  autoComplete="off"
                  value={formData.address_number || ''}
                  onChange={(e) => setField({ address_number: e.target.value })}
                  placeholder="Ex.: 123"
                  className={GIS_INPUT}
                />
                <p className="text-[11px] text-gray-500 mt-1">
                  Opcional para concluir a venda. O Banco C6 só emite boleto com um número inteiro neste campo. Imóvel sem número não é aceito pelo C6.
                </p>
              </div>
              <div className={isWorkspaceDesktop ? "sv-sale-ws-row sv-sale-ws-row--city" : "grid grid-cols-2 md:grid-cols-4 gap-4"}>
                <div>
                  <label className="block text-xs font-semibold text-gray-700 mb-1">Bairro</label>
                  <input
                    type="text"
                    value={formData.neighborhood}
                    onChange={(e) => setField({ neighborhood: e.target.value })}
                    className={GIS_INPUT}
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-gray-700 mb-1">Cidade *</label>
                  <input
                    type="text"
                    value={formData.city}
                    onChange={(e) => setField({ city: e.target.value })}
                    className={GIS_INPUT}
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-gray-700 mb-1">UF *</label>
                  <input
                    type="text"
                    maxLength={2}
                    value={formData.state_uf}
                    onChange={(e) => setField({ state_uf: e.target.value })}
                    className={GIS_INPUT}
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-gray-700 mb-1">CEP</label>
                  <input
                    type="text"
                    value={formData.zip_code}
                    onChange={(e) => handleCepChange(e.target.value)}
                    placeholder="00.000-000"
                    className={documentFieldInputClass(GIS_INPUT, cepValidation.tone)}
                  />
                  <DocumentFieldFeedback
                    message={cepValidation.message}
                    tone={cepValidation.tone}
                    lookupMessage={cepLookupMessage}
                  />
                </div>
              </div>
              {isBuyerPj && (
                <BuyerLegalEntityFields
                  tradeName={formData.trade_name || ''}
                  registrationStatus={formData.registration_status || ''}
                  addressNumber={formData.address_number || ''}
                  addressComplement={formData.address_complement || ''}
                  signatureMode={formData.buyer_signature_mode === 'JOINT' ? 'JOINT' : 'INDIVIDUAL'}
                  representatives={formData.legal_representatives || []}
                  hideAddressNumber
                  disabled={submitting || prefillLoading}
                  onChange={(patch) => setField(patch)}
                />
              )}
              </div>
            </div>

            {!isBuyerPj && (actionName === 'Vendido' || isEditMode || isReservationWorkspaceDesktop) && (
              <div className={isWorkspaceDesktop ? (formData.has_spouse ? "sv-sale-workspace-card sv-sale-workspace-spouse" : "sv-sale-workspace-spouse-compact") : "space-y-4"}>
                <label className="flex items-center gap-2 text-sm font-semibold text-gray-900 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={formData.has_spouse}
                    onChange={(e) => {
                      if (!e.target.checked) {
                        setFormData((prev) => ({
                          ...prev,
                          ...emptySaleSpouseFormFields(),
                        }));
                      } else {
                        setField({ has_spouse: true, update_spouse_registry: true });
                      }
                    }}
                    disabled={submitting || prefillLoading}
                    className="rounded border-gray-300"
                  />
                  Possui Cônjuge
                </label>


                {formData.has_spouse && (
                  <div className={isWorkspaceDesktop ? "sv-sale-workspace-fields mt-3" : "space-y-4 bg-slate-50 p-4 rounded-lg border border-slate-200"}>
                    <div className="flex items-center justify-between gap-2 border-b pb-1 sv-sale-workspace-span-2">
                      <h4 className="text-sm font-bold text-gray-900">
                        {isWorkspaceDesktop ? "Dados do cônjuge" : "DADOS DO CÔNJUGE"}
                      </h4>
                      <button
                        type="button"
                        onClick={() => {
                          setFormData((prev) => ({
                            ...prev,
                            ...clearSpouseFormFields(),
                            has_spouse: true,
                            update_spouse_registry: false,
                          }));
                          setSpouseReuseFromPrior(false);
                        }}
                        disabled={submitting || prefillLoading}
                        className="text-[11px] font-semibold text-slate-600 hover:text-slate-900 underline"
                      >
                        Limpar dados
                      </button>
                    </div>

                    {spouseSuggestionsLoading ? (
                      <p className="text-xs text-slate-500 flex items-center gap-2">
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        Buscando cônjuge já cadastrado...
                      </p>
                    ) : null}

                    {!spouseSuggestionsLoading && spouseSuggestions.length > 0 ? (
                      <div className="rounded-lg border border-teal-200 bg-teal-50/80 p-3 space-y-2">
                        <p className="text-[11px] font-bold uppercase tracking-wide text-teal-800">
                          Cônjuge já cadastrado
                        </p>
                        {spouseSuggestions.slice(0, 4).map((suggestion) => (
                          <div
                            key={suggestion.key}
                            className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 text-sm text-slate-800"
                          >
                            <div className="min-w-0">
                              <div className="font-semibold truncate">{suggestion.name}</div>
                              <div className="text-xs text-slate-600 font-mono">
                                CPF: {suggestion.cpfMasked}
                                {suggestion.lastUsedLabel
                                  ? ` · Última utilização: ${suggestion.lastUsedLabel}`
                                  : ''}
                              </div>
                            </div>
                            <button
                              type="button"
                              onClick={() => applySpouseSuggestion(suggestion)}
                              disabled={submitting || prefillLoading}
                              className="shrink-0 px-3 py-1.5 rounded-md text-xs font-bold bg-teal-600 text-white hover:bg-teal-500 disabled:opacity-50"
                            >
                              Usar estes dados
                            </button>
                          </div>
                        ))}
                        <p className="text-[10px] text-teal-900/70">
                          Não preenche automaticamente — confirme com o botão acima.
                          {isEditMode
                            ? ' Na edição, a venda mantém o snapshot próprio até você escolher reutilizar.'
                            : ''}
                        </p>
                      </div>
                    ) : null}

                    {spouseReuseFromPrior ? (
                      <p className="text-[11px] text-slate-500">
                        Dados carregados de cadastro anterior — você pode editar livremente.
                      </p>
                    ) : null}

                    <div>
                      <label className="block text-xs font-semibold text-gray-700 mb-1">Nome</label>
                      <input
                        type="text"
                        value={formData.sale_spouse_name}
                        onChange={(e) => setSpouseField({ sale_spouse_name: e.target.value })}
                        className={GIS_INPUT}
                      />
                    </div>
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                      <div>
                        <label className="block text-xs font-semibold text-gray-700 mb-1">Nacionalidade</label>
                        <input
                          type="text"
                          value={formData.sale_spouse_nationality}
                          onChange={(e) => setSpouseField({ sale_spouse_nationality: e.target.value })}
                          className={GIS_INPUT}
                        />
                      </div>
                      <div>
                        <label className="block text-xs font-semibold text-gray-700 mb-1">Estado Civil</label>
                        <select
                          value={formData.sale_spouse_marital_status}
                          onChange={(e) => setSpouseField({ sale_spouse_marital_status: e.target.value })}
                          className={GIS_INPUT}
                        >
                          <option value="">Selecione...</option>
                          <option value="Solteiro(a)">Solteiro(a)</option>
                          <option value="Casado(a)">Casado(a)</option>
                          <option value="Divorciado(a)">Divorciado(a)</option>
                          <option value="Viúvo(a)">Viúvo(a)</option>
                          <option value="União Estável">União Estável</option>
                        </select>
                      </div>
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-gray-700 mb-1">Profissão</label>
                      <input
                        type="text"
                        value={formData.sale_spouse_profession}
                        onChange={(e) => setSpouseField({ sale_spouse_profession: e.target.value })}
                        className={GIS_INPUT}
                      />
                    </div>
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                      <div>
                        <label className="block text-xs font-semibold text-gray-700 mb-1">RG</label>
                        <input
                          type="text"
                          value={formData.sale_spouse_rg}
                          onChange={(e) => setSpouseField({ sale_spouse_rg: e.target.value })}
                          className={GIS_INPUT}
                        />
                      </div>
                      <div>
                        <label className="block text-xs font-semibold text-gray-700 mb-1">Órgão Emissor</label>
                        <input
                          type="text"
                          value={formData.sale_spouse_rg_issuer}
                          onChange={(e) => setSpouseField({ sale_spouse_rg_issuer: e.target.value })}
                          className={GIS_INPUT}
                        />
                      </div>
                    </div>
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                      <div>
                        <label className="block text-xs font-semibold text-gray-700 mb-1">CPF</label>
                        <input
                          type="text"
                          inputMode="numeric"
                          autoComplete="off"
                          value={formData.sale_spouse_cpf}
                          onChange={(e) => handleSpouseCpfChange(e.target.value)}
                          className={documentFieldInputClass(GIS_INPUT, spouseCpfValidation.tone)}
                          placeholder="000.000.000-00"
                        />
                        <DocumentFieldFeedback
                          message={spouseCpfValidation.message}
                          tone={spouseCpfValidation.tone}
                        />
                      </div>
                      <div>
                        <label className="block text-xs font-semibold text-gray-700 mb-1">Telefone</label>
                        <input
                          type="tel"
                          value={formData.sale_spouse_phone}
                          onChange={(e) => setSpouseField({ sale_spouse_phone: e.target.value })}
                          className={GIS_INPUT}
                        />
                      </div>
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-gray-700 mb-1">E-mail</label>
                      <input
                        type="email"
                        value={formData.sale_spouse_email}
                        onChange={(e) => setSpouseField({ sale_spouse_email: e.target.value })}
                        className={GIS_INPUT}
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-gray-700 mb-1">Endereço</label>
                      <input
                        type="text"
                        value={formData.sale_spouse_address}
                        onChange={(e) => setSpouseField({ sale_spouse_address: e.target.value })}
                        className={GIS_INPUT}
                      />
                    </div>

                    <label className="flex items-start gap-2 text-xs text-slate-700 cursor-pointer">
                      <input
                        type="checkbox"
                        className="mt-0.5 rounded border-gray-300"
                        checked={Boolean(formData.update_spouse_registry)}
                        onChange={(e) =>
                          setField({ update_spouse_registry: e.target.checked })
                        }
                        disabled={submitting || prefillLoading}
                      />
                      <span>
                        Atualizar cadastro do cônjuge para compras futuras
                        <span className="block text-[10px] text-slate-500 mt-0.5">
                          Não altera contratos ou vendas já geradas — só o cadastro reutilizável.
                        </span>
                      </span>
                    </label>
                  </div>
                )}
              </div>
            )}
            </div>

            {actionName === 'Reservado' && (
              <div className={isReservationWorkspaceDesktop ? "sv-reservation-workspace-col-data sv-sale-workspace-col-sale sv-sale-workspace-card sv-sale-workspace-card--muted sv-sale-workspace-card--sale" : "space-y-4 bg-amber-50 p-4 rounded-lg border border-amber-100"}>
                <h4 className={isReservationWorkspaceDesktop ? "sv-sale-workspace-card-title" : "text-sm font-bold text-gray-900 border-b pb-1"}>
                  {isReservationWorkspaceDesktop ? "Dados da reserva" : "SINAL DA RESERVA"}
                </h4>
                {isReservationWorkspaceDesktop ? (
                  <div className="mb-3 pb-3 border-b border-slate-200">
                    <p className="text-[10px] font-semibold uppercase tracking-wide text-gray-500">
                      Valor do lote
                    </p>
                    <p className="text-lg font-bold text-emerald-800 tabular-nums">
                      {formatCurrencyBRL(price)}
                    </p>
                  </div>
                ) : null}
                <div className={`grid grid-cols-1 ${isReservationWorkspaceDesktop ? "gap-2" : "md:grid-cols-2 gap-4"}`}>
                  <div>
                    <label className="block text-xs font-semibold text-gray-700 mb-1">Valor do sinal (R$)</label>
                    <CurrencyInput
                      value={formData.signal_amount || ''}
                      onChange={(next) => setField({ signal_amount: next })}
                      className={GIS_INPUT}
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-gray-700 mb-1">Data do sinal</label>
                    <input
                      type="date"
                      value={formData.signal_date || ''}
                      onChange={(e) => setField({ signal_date: e.target.value })}
                      className={GIS_INPUT_DATE}
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-gray-700 mb-1">Forma de pagamento</label>
                    <input
                      type="text"
                      value={formData.signal_payment_method || ''}
                      onChange={(e) => setField({ signal_payment_method: e.target.value })}
                      className={GIS_INPUT}
                    />
                  </div>
                  <div className={isReservationWorkspaceDesktop ? undefined : "md:col-span-2"}>
                    <label className="block text-xs font-semibold text-gray-700 mb-1">Observações</label>
                    <input
                      type="text"
                      value={formData.signal_notes || ''}
                      onChange={(e) => setField({ signal_notes: e.target.value })}
                      className={GIS_INPUT}
                    />
                  </div>
                </div>
              </div>
            )}

            {(actionName === 'Vendido' || isEditMode) && (
              <div className={isSaleFormWorkspaceDesktop ? "sv-sale-workspace-col-sale sv-sale-workspace-card sv-sale-workspace-card--muted sv-sale-workspace-card--sale" : "space-y-4 bg-gray-50 p-4 rounded-lg border border-gray-100"}>
                <h4 className={isSaleFormWorkspaceDesktop ? "sv-sale-workspace-card-title" : "text-sm font-bold text-gray-900 border-b pb-1"}>
                  {isSaleFormWorkspaceDesktop ? "Dados da venda" : "DADOS DA VENDA"}
                </h4>
                {(formData.reservation_signal_paid || 0) > 0 && (
                  <p className="text-xs text-emerald-800 bg-emerald-50 border border-emerald-200 rounded px-2 py-1.5">
                    Sinal da reserva: {formatCurrencyBRL(Number(formData.reservation_signal_paid) || 0)} — será
                    descontado da entrada na venda.
                  </p>
                )}
                <div className={`grid grid-cols-1 md:grid-cols-2 ${isSaleFormWorkspaceDesktop ? "gap-2 sv-sale-workspace-sale-grid" : "gap-4"}`}>
                  <div>
                    <label className="block text-xs font-semibold text-gray-700 mb-1">Valor do Lote *</label>
                    <CurrencyInput
                      readOnly
                      value={String(price)}
                      onChange={() => {}}
                      className={`${GIS_INPUT_READONLY} font-medium`}
                    />
                  </div>
                  <div className={isSaleFormWorkspaceDesktop ? "sv-sale-ws-span-all" : undefined}>
                    <label className="block text-xs font-semibold text-gray-700 mb-1">Forma de Pagamento *</label>
                    <select
                      value={paymentType}
                      onChange={(e) => {
                        const nextType = e.target.value;
                        const nextMode = resolveSalePaymentMode({
                          payment_type: nextType,
                        });
                        setField({
                          payment_type: nextType,
                          installments_count: nextMode.isInstallment ? '' : '1',
                          first_installment_due_date: '',
                          use_balloon_installments: nextMode.isInstallment
                            ? formData.use_balloon_installments
                            : false,
                          balloon_config: nextMode.isInstallment
                            ? formData.balloon_config
                            : null,
                          installment_correction_type: shouldForceFixedInstallmentCorrection(
                            contractModel,
                          )
                            ? DEFAULT_INSTALLMENT_CORRECTION_TYPE
                            : formData.installment_correction_type ||
                              resolveProjectInstallmentCorrectionType({
                                contractModel,
                              }),
                        });
                      }}
                      className={GIS_INPUT}
                    >
                      {salePaymentModeSelectOptions().map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
                {isStandardSaleForm && (
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <div>
                      <label className="block text-xs font-semibold text-gray-700 mb-1">
                        Valor do Desconto (R$)
                      </label>
                      <CurrencyInput
                        value={formData.discount_value}
                        onChange={(next) => setField({ discount_value: next })}
                        className={GIS_INPUT}
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-gray-700 mb-1">Valor Final *</label>
                      <CurrencyInput
                        readOnly
                        value={String(finalValue)}
                        onChange={() => {}}
                        className={`${GIS_INPUT_READONLY} font-bold text-green-700`}
                      />
                    </div>
                  </div>
                )}
                {paymentMode.isImmediateCash && (
                  <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                    {!isStandardSaleForm ? (
                      <div>
                        <label className="block text-xs font-semibold text-gray-700 mb-1">Desconto (R$)</label>
                        <CurrencyInput
                          value={formData.discount_value}
                          onChange={(next) => setField({ discount_value: next })}
                          className={GIS_INPUT}
                        />
                      </div>
                    ) : null}
                    {!isStandardSaleForm ? (
                      <div>
                        <label className="block text-xs font-semibold text-gray-700 mb-1">Valor Final *</label>
                        <CurrencyInput
                          readOnly
                          value={String(finalValue)}
                          onChange={() => {}}
                          className={`${GIS_INPUT_READONLY} font-bold text-green-700`}
                        />
                      </div>
                    ) : null}
                    <div className={isStandardSaleForm ? 'md:col-span-3' : ''}>
                      <label className="block text-xs font-semibold text-gray-700 mb-1">Data de Vencimento *</label>
                      <input
                        type="date"
                        required
                        value={formData.down_payment_due_date}
                        onChange={(e) => setField({ down_payment_due_date: e.target.value })}
                        className={GIS_INPUT_DATE}
                      />
                    </div>
                  </div>
                )}
                {paymentMode.isSingleFuture && (
                  <div className="space-y-3">
                    <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                      {!isStandardSaleForm ? (
                        <div>
                          <label className="block text-xs font-semibold text-gray-700 mb-1">Desconto (R$)</label>
                          <CurrencyInput
                            value={formData.discount_value}
                            onChange={(next) => setField({ discount_value: next })}
                            className={GIS_INPUT}
                          />
                        </div>
                      ) : null}
                      {!isStandardSaleForm ? (
                        <div>
                          <label className="block text-xs font-semibold text-gray-700 mb-1">Valor Final *</label>
                          <CurrencyInput
                            readOnly
                            value={String(finalValue)}
                            onChange={() => {}}
                            className={`${GIS_INPUT_READONLY} font-bold text-green-700`}
                          />
                        </div>
                      ) : null}
                      <div className={isStandardSaleForm ? 'md:col-span-3' : ''}>
                        <label className="block text-xs font-semibold text-gray-700 mb-1">
                          Data de vencimento *
                        </label>
                        <input
                          type="date"
                          required
                          value={formData.down_payment_due_date}
                          onChange={(e) =>
                            setField({ down_payment_due_date: e.target.value })
                          }
                          className={GIS_INPUT_DATE}
                        />
                      </div>
                    </div>
                    <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-950">
                      <p className="font-semibold">Pagamento único com vencimento futuro</p>
                      <p className="mt-1">
                        Valor único: {formatCurrencyBRL(finalValue)}
                        {formData.down_payment_due_date
                          ? ` · Vencimento: ${formatContractDueDateBr(formData.down_payment_due_date)}`
                          : ' · Informe a data de vencimento'}
                      </p>
                      <p className="mt-1 text-[11px] text-amber-800">
                        A quitação ocorre somente após a confirmação do pagamento — não na assinatura.
                      </p>
                    </div>
                  </div>
                )}
                {paymentMode.isInstallment && (
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    {isRecantoSinal ? (
                      <>
                        <div>
                          <label className="block text-xs font-semibold text-gray-700 mb-1">
                            {isEstrelaSinalForm
                              ? 'Valor do Sinal / Entrada (Arras)'
                              : 'Valor do sinal contratado (R$)'}
                          </label>
                          <CurrencyInput
                            value={formData.signal_contract_value || downPaymentStr}
                            onChange={(next) =>
                              setField({
                                signal_contract_value: next,
                                down_payment: next,
                              })
                            }
                            placeholder="3.500,00"
                            className={GIS_INPUT}
                          />
                          <p className="mt-1 text-[11px] text-gray-500 leading-snug">
                            Não abate o valor do lote nem o saldo parcelado.
                          </p>
                        </div>
                        <div>
                          <label className="block text-xs font-semibold text-gray-700 mb-1">
                            {isEstrelaSinalForm
                              ? 'Valor pago no ato do Sinal / Entrada'
                              : 'Valor pago no ato do sinal (R$)'}
                          </label>
                          <CurrencyInput
                            value={formData.signal_paid_at_sale || ''}
                            onChange={(next) => setField({ signal_paid_at_sale: next })}
                            placeholder="800,00"
                            className={GIS_INPUT}
                          />
                          {isEditMode ? (
                            <p className="mt-1 text-[11px] text-slate-600 leading-snug">
                              Salvar grava este valor no cronograma e mantém a parcela em aberto. A baixa financeira continua no Financeiro, com autorização do Administrador Principal.
                            </p>
                          ) : null}
                        </div>
                        <div>
                          <label className="block text-xs font-semibold text-gray-700 mb-1">
                            {isEstrelaSinalForm
                              ? 'Restante do Sinal / Entrada'
                              : 'Restante do sinal'}
                          </label>
                          <CurrencyInput
                            readOnly
                            value={String(recantoSignalPlan?.remainingValue ?? 0)}
                            onChange={() => {}}
                            className={`${GIS_INPUT_READONLY} font-semibold text-amber-800`}
                          />
                        </div>
                        <div>
                          <label className="block text-xs font-semibold text-gray-700 mb-1">
                            {isEstrelaSinalForm
                              ? 'Vencimento do Sinal / Entrada'
                              : 'Venc. do sinal (pago no ato)'}
                          </label>
                          <input
                            type="date"
                            required={signalContractValue > 0 || signalPaidAtSale > 0}
                            value={formData.down_payment_due_date}
                            onChange={(e) =>
                              setField({ down_payment_due_date: e.target.value })
                            }
                            className={GIS_INPUT_DATE}
                          />
                        </div>
                        {separateSignalPreview.offered ? (
                          <label className="md:col-span-2 flex items-start gap-2 text-sm text-gray-800">
                            <input
                              type="checkbox"
                              className="mt-0.5"
                              checked={separateSignalSelected}
                              disabled={submitting || prefillLoading}
                              onChange={(e) => {
                                setSeparateSignalSelected(e.target.checked);
                                if (e.target.checked && !separateLotStartMode) {
                                  setSeparateLotStartMode('SPECIFIC_DATE');
                                }
                              }}
                            />
                            <span>Parcelar sinal separadamente das parcelas do lote.</span>
                          </label>
                        ) : null}
                        {separateSignalPreview.active ? (
                          <SeparateSignalSchedulePanel
                            preview={separateSignalPreview}
                            remainingValue={recantoSignalPlan?.remainingValue ?? 0}
                            fullyPaid={signalContractValue > 0 && (recantoSignalPlan?.remainingValue ?? 0) === 0}
                            installmentCount={separateSignalInstallmentCount}
                            firstDueDate={separateSignalFirstDueDate}
                            lotStartMode={separateLotStartMode || 'SPECIFIC_DATE'}
                            holdCharges={holdLotChargesUntilSignalSettled}
                            disabled={submitting || prefillLoading}
                            onInstallmentCountChange={setSeparateSignalInstallmentCount}
                            onFirstDueDateChange={setSeparateSignalFirstDueDate}
                            onLotStartModeChange={setSeparateLotStartMode}
                            onHoldChargesChange={setHoldLotChargesUntilSignalSettled}
                          />
                        ) : legacySignalRows.length > 0 ? (
                          <div className="md:col-span-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-sm text-slate-800">
                            <p className="font-semibold">Saldo do sinal em parcelas separadas do lote</p>
                            <ul className="mt-2 space-y-2">
                              {legacySignalRows.map((row) => {
                                const paid = Boolean(row.paid_at) || ['pago', 'paid'].includes(String(row.status || '').toLowerCase());
                                return (
                                  <li key={row.id} className="grid grid-cols-[1fr_auto] items-center gap-2">
                                    <span>
                                      Parcela {row.installment_number == null || String(row.installment_number).trim().toLowerCase() === 'null' ? '—' : row.installment_number} · {formatCurrencyBRL(Number(row.amount) || 0)} · {paid ? 'paga' : 'em aberto'}
                                    </span>
                                    <input
                                      type="date"
                                      className={GIS_INPUT_DATE}
                                      value={legacySignalDueDates[row.id] || ''}
                                      disabled={paid || submitting || prefillLoading}
                                      onChange={(event) => setLegacySignalDueDates((current) => ({
                                        ...current,
                                        [row.id]: event.target.value,
                                      }))}
                                    />
                                  </li>
                                );
                              })}
                            </ul>
                            <p className="mt-1 text-[11px] text-slate-600">
                              Salvar grava vencimentos e valores das parcelas em aberto sem cobrança. Parcelas pagas ou com cobrança bancária permanecem. O contrato só muda por regeneração separada.
                            </p>
                          </div>
                        ) : (recantoSignalPlan?.remainingValue ?? 0) > 0 && legacySignalRows.length === 0 ? (
                          <>
                            <div className="md:col-span-2">
                              <label className="block text-xs font-semibold text-gray-700 mb-1">
                                {isEstrelaSinalForm
                                  ? 'Forma de cobrança do restante do Sinal / Entrada'
                                  : 'Forma de cobrança do restante do sinal'}
                              </label>
                              <select
                                value={
                                  formData.signal_remaining_payment_mode ||
                                  'FIRST_INSTALLMENTS'
                                }
                                onChange={(e) =>
                                  setField({
                                    signal_remaining_payment_mode: e.target
                                      .value as SignalRemainingPaymentMode,
                                  })
                                }
                                className={GIS_INPUT}
                              >
                                <option value="FIRST_INSTALLMENTS">
                                  Acrescentar nas primeiras parcelas
                                </option>
                                <option value="ALL_INSTALLMENTS">
                                  Diluir em todas as parcelas
                                </option>
                              </select>
                            </div>
                            {(formData.signal_remaining_payment_mode ||
                              'FIRST_INSTALLMENTS') === 'FIRST_INSTALLMENTS' ? (
                              <div>
                                <label className="block text-xs font-semibold text-gray-700 mb-1">
                                  Qtd. de parcelas do restante do sinal
                                </label>
                                <input
                                  type="number"
                                  min={1}
                                  max={installmentsCount || undefined}
                                  value={formData.signal_remaining_installments || ''}
                                  onChange={(e) =>
                                    setField({
                                      signal_remaining_installments: e.target.value,
                                    })
                                  }
                                  placeholder="Ex: 15"
                                  className={GIS_INPUT}
                                />
                              </div>
                            ) : null}
                            <div>
                              <label className="block text-xs font-semibold text-gray-700 mb-1">
                                Acréscimo por parcela (sinal)
                              </label>
                              <CurrencyInput
                                readOnly
                                value={String(
                                  recantoSignalPlan?.remainingInstallmentValue ?? 0,
                                )}
                                onChange={() => {}}
                                className={`${GIS_INPUT_READONLY} font-semibold text-amber-800`}
                              />
                            </div>
                          </>
                        ) : (
                          <div className="md:col-span-2">
                            <p className="text-[11px] text-emerald-800 bg-emerald-50 border border-emerald-200 rounded px-2 py-1.5">
                              Sinal pago integralmente no ato — nenhum acréscimo nas parcelas.
                            </p>
                          </div>
                        )}
                      </>
                    ) : (
                      <>
                        <div>
                          <label className="block text-xs font-semibold text-gray-700 mb-1">
                            Valor da Entrada (R$)
                          </label>
                          <CurrencyInput
                            value={downPaymentStr}
                            onChange={(next) => setField({ down_payment: next })}
                            className={GIS_INPUT}
                          />
                        </div>
                        <div>
                          <label className="block text-xs font-semibold text-gray-700 mb-1">
                            Venc. Entrada
                          </label>
                          <input
                            type="date"
                            required={downPayment > 0}
                            value={formData.down_payment_due_date}
                            onChange={(e) =>
                              setField({ down_payment_due_date: e.target.value })
                            }
                            className={GIS_INPUT_DATE}
                          />
                        </div>
                      </>
                    )}
                    {isRecantoSinal ? (
                      <div className="md:col-span-2">
                        <label className="block text-xs font-semibold text-gray-700 mb-1">
                          Forma de definir o parcelamento
                        </label>
                        <select
                          value={installmentDefinitionMode}
                          disabled={submitting || prefillLoading}
                          onChange={(e) => {
                            const mode = normalizeRecantoInstallmentDefinitionMode(
                              e.target.value,
                            );
                            setField({
                              installment_definition_mode: mode,
                              ...(mode === 'FIXED_AMOUNT'
                                ? {
                                    use_balloon_installments: false,
                                    generate_residual_installment: true,
                                  }
                                : {}),
                            });
                          }}
                          className={GIS_INPUT}
                        >
                          <option value="BY_COUNT">Calcular valor pela quantidade</option>
                          <option value="FIXED_AMOUNT">Fixar valor da parcela</option>
                        </select>
                      </div>
                    ) : null}
                    <InstallmentsCountCombobox
                      value={installmentsCountStr}
                      onChange={(nextValue) => setField({ installments_count: nextValue })}
                      disabled={submitting || prefillLoading}
                      inputClassName={GIS_INPUT}
                      required
                    />
                    <div>
                      <label className="block text-xs font-semibold text-gray-700 mb-1">
                        {isRecantoSinal && installmentDefinitionMode === 'FIXED_AMOUNT'
                          ? 'Valor fixo da parcela'
                          : 'Valor da Parcela'}
                      </label>
                      {isRecantoSinal && installmentDefinitionMode === 'FIXED_AMOUNT' ? (
                        <CurrencyInput
                          value={formData.regular_installment_amount || ''}
                          onChange={(next) =>
                            setField({
                              regular_installment_amount: next,
                              generate_residual_installment: true,
                            })
                          }
                          placeholder="0,00"
                          className={`${GIS_INPUT} font-semibold text-blue-800`}
                          disabled={submitting || prefillLoading}
                        />
                      ) : (
                        <CurrencyInput
                          readOnly
                          value={installmentsCount > 0 ? String(installmentValue) : ''}
                          onChange={() => {}}
                          placeholder="—"
                          className={`${GIS_INPUT_READONLY} font-semibold text-blue-800`}
                        />
                      )}
                      {isRecantoSinal &&
                      installmentDefinitionMode === 'BY_COUNT' &&
                      recantoLotPlan?.ok ? (
                        <p className="mt-1 text-[11px] text-slate-600 leading-snug">
                          {buildRecantoLotParcelamentoClauseText(recantoLotPlan)}
                        </p>
                      ) : null}
                      {isRecantoSinal &&
                      installmentDefinitionMode === 'FIXED_AMOUNT' &&
                      recantoLotPlan ? (
                        <div className="mt-2 rounded-md border border-slate-200 bg-slate-50 px-2.5 py-2 text-[11px] text-slate-700 leading-snug space-y-1">
                          <p className="font-semibold text-slate-800">Prévia do parcelamento</p>
                          <p>{recantoPreviewLines?.regularLine}</p>
                          <p>
                            Subtotal regular:{' '}
                            {formatCurrencyBRL(recantoLotPlan.regularSubtotal)}
                          </p>
                          {recantoLotPlan.hasResidual ? (
                            <p>{recantoPreviewLines?.residualLine}</p>
                          ) : null}
                          <p>{recantoPreviewLines?.totalLine}</p>
                          <p>{recantoPreviewLines?.dueDatesLine}</p>
                          {recantoInstallmentPreview && recantoSignalPlan?.hasRemaining && !separateSignalPreview.active && legacySignalRows.length === 0 ? (
                            <>
                              <p className="pt-1 font-semibold text-amber-900">
                                Com complemento do sinal
                              </p>
                              <p>
                                {(recantoSignalPlan.remainingInstallments || 0) > 0
                                  ? `Parcelas 1 a ${recantoSignalPlan.remainingInstallments}: `
                                  : 'Saldo do sinal sem quantidade confirmada: '}
                                {formatCurrencyBRL(
                                  recantoInstallmentPreview[0]?.amount ?? 0,
                                )}
                              </p>
                              {(recantoSignalPlan.remainingInstallments || 0) > 0 &&
                              (recantoSignalPlan.remainingInstallments || 0) <
                              recantoLotPlan.regularCount ? (
                                <p>
                                  Parcelas {(recantoSignalPlan.remainingInstallments || 0) + 1} a{' '}
                                  {recantoLotPlan.regularCount}:{' '}
                                  {formatCurrencyBRL(recantoLotPlan.regularAmount)}
                                </p>
                              ) : null}
                              {recantoLotPlan.hasResidual ? (
                                <p>
                                  Parcela final de ajuste:{' '}
                                  {formatCurrencyBRL(recantoLotPlan.residualAmount)}
                                </p>
                              ) : null}
                            </>
                          ) : null}
                          {recantoLotPlan.alerts.map((a) => (
                            <p key={a} className="text-amber-800">
                              {a}
                            </p>
                          ))}
                          {recantoLotPlan.errors.map((err) => (
                            <p key={err} className="text-red-700">
                              {err}
                            </p>
                          ))}
                        </div>
                      ) : null}
                      {isRecantoSinal &&
                      installmentDefinitionMode === 'FIXED_AMOUNT' &&
                      recantoLotPlan &&
                      recantoLotPlan.residualAmount > 0 ? (
                        <label className="mt-2 flex items-start gap-2 text-[11px] text-slate-700">
                          <input
                            type="checkbox"
                            className="mt-0.5"
                            checked={generateResidualInstallment}
                            disabled={submitting || prefillLoading}
                            onChange={(e) =>
                              setField({
                                generate_residual_installment: e.target.checked,
                              })
                            }
                          />
                          <span>
                            Gerar parcela final com o saldo residual (
                            {formatCurrencyBRL(
                              Math.max(
                                0,
                                finalValue - recantoLotPlan.regularSubtotal,
                              ),
                            )}
                            )
                          </span>
                        </label>
                      ) : null}
                      {isRecantoSinal &&
                      !separateSignalPreview.active &&
                      installmentDefinitionMode === 'BY_COUNT' &&
                      recantoInstallmentPreview &&
                      recantoSignalPlan?.hasRemaining ? (
                        <p className="mt-1 text-[11px] text-amber-800 leading-snug">
                          {recantoSignalPlan.paymentMode === 'ALL_INSTALLMENTS'
                            ? `Todas as parcelas: ${formatCurrencyBRL(
                                recantoInstallmentPreview[0]?.amount ?? installmentValue,
                              )} (base ${installmentValueFmt} + sinal ${formatCurrencyBRL(
                                recantoSignalPlan.remainingInstallmentValue,
                              )})`
                            : (recantoSignalPlan.remainingInstallments || 0) > 0
                              ? `Parcelas 1–${recantoSignalPlan.remainingInstallments}: ${formatCurrencyBRL(
                                recantoInstallmentPreview[0]?.amount ?? installmentValue,
                              )} · Demais: ${installmentValueFmt}`
                              : 'Saldo do sinal em aberto, sem quantidade confirmada de parcelas.'}
                        </p>
                      ) : null}
                    </div>
                    {showsInstallmentCorrectionSelector ? (
                      <div>
                        <label className="block text-xs font-semibold text-gray-700 mb-1">
                          Correção das Parcelas / Índice de Correção Anual
                        </label>
                        <select
                          value={
                            lfEstrelaRequiresHardcodedIgpm(contractModel)
                              ? 'IGPM'
                              : normalizeInstallmentCorrectionType(
                                  formData.installment_correction_type,
                                )
                          }
                          onChange={(e) => {
                            const next = parseInstallmentCorrectionType(e.target.value);
                            if (
                              !next ||
                              !isInstallmentCorrectionOptionEnabled(contractModel, next)
                            ) {
                              return;
                            }
                            setField({ installment_correction_type: next });
                          }}
                          className={GIS_INPUT}
                        >
                          {INSTALLMENT_CORRECTION_OPTIONS.map((option) => {
                            const enabled = isInstallmentCorrectionOptionEnabled(
                              contractModel,
                              option.value,
                            );
                            return (
                              <option
                                key={option.value}
                                value={option.value}
                                disabled={!enabled}
                              >
                                {enabled
                                  ? option.label
                                  : `${option.label} (indisponível neste modelo)`}
                              </option>
                            );
                          })}
                        </select>
                        {lfEstrelaRequiresHardcodedIgpm(contractModel) ? (
                          <p className="mt-1 text-[11px] text-slate-600 leading-snug">
                            {LF_ESTRELA_CORRECTION_SELECTOR_HINT}
                          </p>
                        ) : null}
                      </div>
                    ) : null}
                    <div>
                      {separateLotCalculated ? (
                        <>
                          <label className="block text-xs font-semibold text-gray-700 mb-1">
                            Início calculado das parcelas do lote
                          </label>
                          <input
                            type="date"
                            readOnly
                            value={separateSignalPreview.schedule?.lotFirstDueDate || ''}
                            className={GIS_INPUT_READONLY}
                          />
                          <p className="mt-1 text-[11px] text-slate-600 leading-snug">
                            Este início segue o modo selecionado e é o vencimento que a simulação,
                            os recebíveis e o contrato utilizam. Para escolher outra data, use
                            &quot;Em data específica&quot;.
                          </p>
                          {separateLotConflict ? (
                            <div className="mt-2 rounded-md border border-slate-200 bg-slate-50 px-2 py-1.5 text-[11px] text-slate-700">
                              <p>{separateLotConflict}</p>
                            </div>
                          ) : null}
                        </>
                      ) : (
                        <>
                          <label className="block text-xs font-semibold text-gray-700 mb-1">
                            {separateSignalPreview.active && separateLotStartMode === 'SPECIFIC_DATE'
                              ? 'Data específica de início do lote *'
                              : 'Vencimento 1ª Parcela *'}
                          </label>
                          <input
                            type="date"
                            required
                            value={formData.first_installment_due_date}
                            onChange={(e) => setField({ first_installment_due_date: e.target.value })}
                            className={GIS_INPUT_DATE}
                          />
                        </>
                      )}
                    </div>
                    <div className="md:col-span-2">
                      {isRecantoSinal && installmentDefinitionMode === 'FIXED_AMOUNT' ? (
                        <p className="text-[11px] text-slate-600">
                          Parcelas balão ficam indisponíveis no modo de valor fixo.
                        </p>
                      ) : (
                      <SaleBalloonInstallmentsPanel
                        enabled={Boolean(formData.use_balloon_installments)}
                        locked={Boolean(formData.balloon_locked)}
                        installmentsCount={installmentsCount}
                        contractValue={finalValue}
                        entryAmount={isRecantoSinal ? 0 : downPayment}
                        principal={installmentPrincipal}
                        config={formData.balloon_config}
                        disabled={submitting || prefillLoading}
                        onEnabledChange={(next) =>
                          setField({
                            use_balloon_installments: next,
                            balloon_config:
                              formData.balloon_config || emptyBalloonFormConfig(),
                          })
                        }
                        onConfigChange={(nextConfig) =>
                          setField({ balloon_config: nextConfig })
                        }
                      />
                      )}
                    </div>
                  </div>
                )}
                <div className={`grid grid-cols-1 md:grid-cols-2 gap-4 mt-4 pt-4 border-t border-gray-200 ${isSaleFormWorkspaceDesktop ? "sv-sale-workspace-sale-grid" : ""}`}>
                  <div className={isSaleFormWorkspaceDesktop ? "sv-sale-ws-span-all" : undefined}>
                    <label className="block text-xs font-semibold text-gray-700 mb-1">
                      Conta recebedora / Conta financeira
                    </label>
                    <select
                      value={formData.financial_account_id}
                      onChange={(e) => setField({ financial_account_id: e.target.value })}
                      disabled={!canEditFinancialAccount || financialAccountsLoading || financialAccountsUnavailable}
                      className={canEditFinancialAccount ? GIS_INPUT : GIS_INPUT_READONLY}
                    >
                      <option value="">
                        {financialAccountsLoading
                          ? 'Carregando contas...'
                          : financialAccountsUnavailable
                            ? 'Módulo financeiro não disponível'
                            : financialAccounts.length === 0
                              ? 'Nenhuma conta financeira ativa cadastrada'
                              : 'Selecione a conta'}
                      </option>
                      {financialAccounts.map((account) => (
                        <option key={account.id} value={account.id}>
                          {formatFinancialAccountLabel(account)}
                          {account.isDefault ? ' · Padrão' : ''}
                        </option>
                      ))}
                    </select>
                    {!canEditFinancialAccount ? (
                      <p className="mt-1 text-[11px] text-gray-500">
                        Apenas administradores podem alterar a conta recebedora.
                      </p>
                    ) : null}
                  </div>
                  <div className={isSaleFormWorkspaceDesktop ? "sv-sale-ws-span-all" : undefined}>
                    <label className="block text-xs font-semibold text-gray-700 mb-1">Corretor</label>
                    <select
                      value={formData.broker_id}
                      onChange={(e) => {
                        const brokerId = e.target.value;
                        if (formData.use_broker_default_commission || !formData.broker_id) {
                          applyBrokerDefaultCommission(brokerId);
                        } else {
                          setField({ broker_id: brokerId });
                        }
                      }}
                      className={GIS_INPUT}
                    >
                      <option value="">Nenhum / não informado</option>
                      {brokers.map((b) => (
                        <option key={b.id} value={b.id}>
                          {b.name}
                        </option>
                      ))}
                    </select>
                  </div>
                  {formData.broker_id ? (
                    <div className="md:col-span-2 space-y-3 rounded-lg border border-slate-200 bg-slate-50 p-3">
                      <label className="flex items-center gap-2 text-sm text-gray-800">
                        <input
                          type="checkbox"
                          checked={formData.use_broker_default_commission}
                          onChange={(e) => {
                            const checked = e.target.checked;
                            if (checked) {
                              applyBrokerDefaultCommission(formData.broker_id);
                              setField({ use_broker_default_commission: true });
                            } else {
                              setField({ use_broker_default_commission: false });
                            }
                          }}
                        />
                        Usar comissão padrão do corretor
                      </label>
                      {!formData.use_broker_default_commission ? (
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                          <div>
                            <label className="block text-xs font-semibold text-gray-700 mb-1">
                              Modelo desta venda
                            </label>
                            <select
                              value={formData.sale_commission_mode}
                              onChange={(e) =>
                                setField({
                                  sale_commission_mode: normalizeBrokerCommissionMode(
                                    e.target.value,
                                  ),
                                })
                              }
                              className={GIS_INPUT}
                            >
                              <option value="PERCENT">Percentual sobre a venda</option>
                              <option value="FIXED">Valor fixo por venda</option>
                              <option value="NONE">Sem comissão</option>
                            </select>
                          </div>
                          {formData.sale_commission_mode === 'PERCENT' ? (
                            <div>
                              <label className="block text-xs font-semibold text-gray-700 mb-1">
                                Percentual (%)
                              </label>
                              <input
                                type="number"
                                min={0}
                                max={100}
                                step={0.01}
                                value={formData.sale_commission_percent}
                                onChange={(e) =>
                                  setField({
                                    sale_commission_percent: Number(e.target.value) || 0,
                                  })
                                }
                                className={GIS_INPUT}
                              />
                            </div>
                          ) : null}
                          {formData.sale_commission_mode === 'FIXED' ? (
                            <div>
                              <label className="block text-xs font-semibold text-gray-700 mb-1">
                                Valor fixo
                              </label>
                              <CurrencyInput
                                value={formData.sale_commission_fixed_amount}
                                onChange={(v) =>
                                  setField({ sale_commission_fixed_amount: v })
                                }
                                className={GIS_INPUT}
                              />
                            </div>
                          ) : null}
                        </div>
                      ) : null}
                      {commissionPreview ? (
                        <div className="text-xs text-gray-700 space-y-0.5">
                          <p>
                            <span className="font-semibold">Corretor:</span>{' '}
                            {commissionPreview.brokerName}
                          </p>
                          <p>
                            <span className="font-semibold">Modelo:</span>{' '}
                            {commissionPreview.modelLabel}
                          </p>
                          <p>
                            <span className="font-semibold">Comissão desta venda:</span>{' '}
                            {commissionPreview.amountLabel}
                          </p>
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                  <div className="md:col-span-2">
                    <label className="block text-xs font-semibold text-gray-700 mb-1">Observações</label>
                    <textarea
                      rows={2}
                      value={formData.notes}
                      onChange={(e) => setField({ notes: e.target.value })}
                      className={`${GIS_INPUT} resize-none`}
                      placeholder="Observações da venda"
                    />
                  </div>
                </div>
              </div>
            )}
          </form>
          </>
          )}
        </div>

        <div className={`sv-modal-footer sticky bottom-0 z-20 border-t border-gray-100 flex flex-col-reverse sm:flex-row gap-3 bg-white ${isWorkspaceDesktop ? "px-5 py-3 justify-end" : "p-4"}`}>
          <button
            type="button"
            onClick={onClose}
            className={`${isWorkspaceDesktop ? "w-full sm:w-auto sm:min-w-[140px] px-5 py-2.5" : "w-full sm:w-1/2 px-4 py-3"} bg-gray-100 text-gray-700 font-semibold rounded-lg text-sm`}
          >
            {activeTab === 'documentos' || activeTab === 'cobrancas' ? 'Fechar' : 'Cancelar'}
          </button>
          {activeTab === 'dados' ? (
          <button
            type="submit"
            form="customer-lot-form"
            disabled={submitting || prefillLoading || separateSignalPreview.confirmBlocked}
            title={separateSignalPreview.confirmBlockMessage || undefined}
            className={`${isWorkspaceDesktop ? "w-full sm:w-auto sm:min-w-[180px] px-5 py-2.5 font-bold shadow-sm" : "w-full sm:w-1/2 px-4 py-3 font-semibold"} text-white rounded-lg text-sm flex items-center justify-center gap-2 ${
              actionName === 'Reservado' ? 'bg-yellow-500 hover:bg-yellow-600' : 'bg-green-600 hover:bg-green-700'
            } disabled:opacity-50`}
          >
            {submitting ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : isSaleEditWorkspaceDesktop ? (
              'Salvar alterações'
            ) : isEditMode ? (
              'Salvar'
            ) : actionName === 'Vendido' ? (
              'Confirmar Venda'
            ) : (
              'Confirmar Reserva'
            )}
          </button>
          ) : (
            <button
              type="button"
              onClick={() => setActiveTab('dados')}
              className="w-full sm:w-1/2 px-4 py-3 bg-emerald-700 text-white font-semibold rounded-lg text-sm"
            >
              Voltar aos dados
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

function SeparateSignalSchedulePanel({
  preview,
  remainingValue,
  fullyPaid,
  installmentCount,
  firstDueDate,
  lotStartMode,
  holdCharges,
  disabled,
  onInstallmentCountChange,
  onFirstDueDateChange,
  onLotStartModeChange,
  onHoldChargesChange,
}: {
  preview: RecantoSeparateSignalPreview;
  remainingValue: number;
  fullyPaid: boolean;
  installmentCount: string;
  firstDueDate: string;
  lotStartMode: RecantoLotStartMode | '';
  holdCharges: boolean;
  disabled: boolean;
  onInstallmentCountChange: (value: string) => void;
  onFirstDueDateChange: (value: string) => void;
  onLotStartModeChange: (value: RecantoLotStartMode | '') => void;
  onHoldChargesChange: (value: boolean) => void;
}) {
  const schedule = preview.schedule;
  const signalInstallments = schedule?.brokerageLines.filter((line) => line.kind === 'INSTALLMENT') ?? [];
  const paidAtAct = schedule?.brokerageLines.find((line) => line.kind === 'INITIAL_PAYMENT') ?? null;
  const signalAmounts = signalInstallments.map((line) => line.amountCents);
  const lotAmounts = schedule?.lotLines.map((line) => line.amountCents) ?? [];
  const money = (cents: number) => formatCurrencyBRL(cents / 100);

  return (
    <div className="md:col-span-2 rounded-lg border border-slate-200 bg-slate-50 p-3 space-y-3">
      <p className="text-xs font-semibold text-slate-800">Parcelamento separado do sinal</p>
      {remainingValue > 0 ? (
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
          <div>
            <label className="block text-xs font-semibold text-gray-700 mb-1">
              Quantidade de parcelas do sinal
            </label>
            <input
              type="number"
              min={1}
              value={installmentCount}
              disabled={disabled}
              onChange={(e) => onInstallmentCountChange(e.target.value)}
              className={GIS_INPUT}
              placeholder="Ex: 5"
            />
          </div>
          <div>
            <label className="block text-xs font-semibold text-gray-700 mb-1">
              Primeiro vencimento do sinal
            </label>
            <input
              type="date"
              value={firstDueDate}
              disabled={disabled}
              onChange={(e) => onFirstDueDateChange(e.target.value)}
              className={GIS_INPUT_DATE}
            />
          </div>
          <div>
            <label className="block text-xs font-semibold text-gray-700 mb-1">
              Valor de cada parcela do sinal
            </label>
            <input
              readOnly
              value={signalAmounts.length ? describeCentsInstallments(signalAmounts) : '—'}
              className={GIS_INPUT_READONLY}
            />
          </div>
        </div>
      ) : fullyPaid ? (
        <p className="text-[11px] text-emerald-800 bg-emerald-50 border border-emerald-200 rounded px-2 py-1.5">
          Sinal pago integralmente no ato. Não há parcelas futuras do sinal.
        </p>
      ) : null}
      <div>
        <label className="block text-xs font-semibold text-gray-700 mb-1">
          Início das parcelas do lote
        </label>
        <select
          value={lotStartMode}
          disabled={disabled}
          onChange={(e) => onLotStartModeChange(e.target.value as RecantoLotStartMode | '')}
          className={GIS_INPUT}
        >
          {lotStartMode === '' ? (
            <option value="">Não registrado na venda</option>
          ) : null}
          <option value="AFTER_BROKERAGE">Após o cronograma do sinal</option>
          <option value="SIMULTANEOUS">Simultaneamente ao sinal</option>
          <option value="SPECIFIC_DATE">Em data específica</option>
        </select>
        {lotStartMode === 'SPECIFIC_DATE' ? (
          <p className="mt-1 text-[11px] text-slate-600">
            A data específica é o campo Data específica de início do lote.
          </p>
        ) : schedule ? (
          <p className="mt-1 text-[11px] text-slate-600">
            Início calculado: {formatContractDueDateBr(schedule.lotFirstDueDate)}
          </p>
        ) : null}
      </div>
      <label className="flex items-start gap-2 text-[11px] text-slate-700">
        <input
          type="checkbox"
          className="mt-0.5"
          checked={holdCharges}
          disabled={disabled}
          onChange={(e) => onHoldChargesChange(e.target.checked)}
        />
        <span>Reter a emissão dos boletos do lote até a quitação do sinal.</span>
      </label>
      <p className="text-[11px] text-slate-500">
        Configuração visual. Nesta fase os boletos não são retidos nem emitidos.
      </p>
      <div className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] text-amber-950 space-y-2">
        <p className="font-semibold">
          {preview.confirmBlocked
            ? RECANTO_SEPARATE_SIGNAL_SIMULATION_LABEL
            : RECANTO_SEPARATE_SIGNAL_PERSIST_WARNING}
        </p>
        {preview.error ? <p className="text-red-700">{preview.error}</p> : null}
        {schedule ? (
          <>
            <div>
              <p className="font-semibold">SINAL</p>
              {paidAtAct ? (
                <p>
                  Pagamento no ato: {money(paidAtAct.amountCents)} · {formatContractDueDateBr(paidAtAct.dueDate)}
                </p>
              ) : (
                <p>Pagamento no ato: não informado.</p>
              )}
              <p>Parcelas futuras: {describeCentsInstallments(signalAmounts)}</p>
              {signalInstallments.slice(0, 12).map((line) => (
                <p key={`sinal-${line.sequence}`}>
                  Parcela {line.sequence}: {money(line.amountCents)} · {formatContractDueDateBr(line.dueDate)}
                </p>
              ))}
            </div>
            <div>
              <p className="font-semibold">LOTE</p>
              <p>Parcelas sobre o preço do lote: {describeCentsInstallments(lotAmounts)}</p>
              <p>
                Início: {formatContractDueDateBr(schedule.lotFirstDueDate)}
                {schedule.lotLines.length > 1
                  ? ` · Última: ${formatContractDueDateBr(schedule.lotLines[schedule.lotLines.length - 1].dueDate)}`
                  : ''}
              </p>
            </div>
            <div>
              <p className="font-semibold">TOTAL DA OPERAÇÃO</p>
              <p>Preço do lote: {money(schedule.lotPriceCents)}</p>
              <p>Sinal contratado: {money(schedule.brokerageTotalCents)}</p>
              <p>Total financeiro: {money(schedule.financialTotalCents)}</p>
            </div>
          </>
        ) : null}
        {preview.confirmBlockMessage ? (
          <p className="font-semibold">{preview.confirmBlockMessage}</p>
        ) : null}
      </div>
    </div>
  );
}
