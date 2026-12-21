/**
 * Termo Aditivo de Alteração de Vencimentos — contrato de venda já assinado.
 * O contrato original permanece vigente e intacto; o novo cronograma só
 * passa a valer depois que todas as partes assinam o aditivo e a aplicação
 * atômica confere o financeiro.
 */

export const DUE_DATE_AMENDMENT_DOCUMENT_PREFIX = 'AV';
export const DUE_DATE_AMENDMENT_TITLE = 'Termo Aditivo de Alteração de Vencimentos';
export const DUE_DATE_AMENDMENT_SALE_DOCUMENT_TYPE = 'ADITIVO_VENCIMENTOS';
export const DUE_DATE_AMENDMENT_SIGNED_SALE_DOCUMENT_TYPE = 'ADITIVO_VENCIMENTOS_ASSINADO';
export const DUE_DATE_AMENDMENT_PLAN_VERSION = 1;
export const DUE_DATE_AMENDMENT_REASON_MIN = 10;
export const DUE_DATE_AMENDMENT_REASON_MAX = 2000;
/** Distância máxima da nova primeira parcela em relação à data atual. */
export const DUE_DATE_AMENDMENT_MAX_MONTHS_AHEAD = 24;

export const DUE_DATE_AMENDMENT_STATUSES = [
  'DRAFT',
  'GENERATED',
  'AWAITING_SIGNATURE',
  'SIGNED_PENDING_APPLY',
  'APPLIED',
  'APPLY_BLOCKED',
  'CANCELLED',
  'EXPIRED',
] as const;

export type DueDateAmendmentStatus = (typeof DUE_DATE_AMENDMENT_STATUSES)[number];

export const DUE_DATE_AMENDMENT_IN_FLIGHT_STATUSES: readonly DueDateAmendmentStatus[] = [
  'DRAFT',
  'GENERATED',
  'AWAITING_SIGNATURE',
  'SIGNED_PENDING_APPLY',
  'APPLY_BLOCKED',
];

export function isDueDateAmendmentInFlight(status?: string | null): boolean {
  return (DUE_DATE_AMENDMENT_IN_FLIGHT_STATUSES as readonly string[]).includes(
    String(status || '').trim().toUpperCase(),
  );
}

/** Cancelamento só antes da formalização (nenhuma assinatura completa do processo). */
export function isDueDateAmendmentCancellable(status?: string | null): boolean {
  const s = String(status || '').trim().toUpperCase();
  return s === 'DRAFT' || s === 'GENERATED' || s === 'AWAITING_SIGNATURE' || s === 'EXPIRED';
}

export const DUE_DATE_AMENDMENT_STATUS_LABELS: Record<DueDateAmendmentStatus, string> = {
  DRAFT: 'Rascunho',
  GENERATED: 'Gerado — aguardando envio',
  AWAITING_SIGNATURE: 'Aguardando assinaturas',
  SIGNED_PENDING_APPLY: 'Assinado — aplicando ao financeiro',
  APPLIED: 'Concluído — novo cronograma vigente',
  APPLY_BLOCKED: 'Assinado — aplicação bloqueada',
  CANCELLED: 'Cancelado',
  EXPIRED: 'Expirado',
};

export function dueDateAmendmentStatusLabel(status?: string | null): string {
  const key = String(status || '').trim().toUpperCase() as DueDateAmendmentStatus;
  return DUE_DATE_AMENDMENT_STATUS_LABELS[key] || '—';
}

export const DUE_DATE_AMENDMENT_FEATURE_FLAG = 'SALE_DUE_DATE_AMENDMENT_ENABLED';

export function isDueDateAmendmentFeatureEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const raw = String(env[DUE_DATE_AMENDMENT_FEATURE_FLAG] || '').trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'on' || raw === 'yes';
}

export const DUE_DATE_AMENDMENT_FEATURE_DISABLED_MESSAGE =
  'O aditivo de vencimentos ainda não está habilitado neste ambiente.';

export type DueDateAmendmentBlockCode =
  | 'contract_not_signed'
  | 'contract_missing'
  | 'contract_changed'
  | 'sale_closed'
  | 'in_flight'
  | 'balloon'
  | 'indexed'
  | 'no_installments'
  | 'paid_installments'
  | 'irregular_schedule'
  | 'irregular_amounts'
  | 'charges'
  | 'inconclusive'
  | 'invalid_date'
  | 'same_date'
  | 'past_date'
  | 'too_far'
  | 'reason_required'
  | 'signers_incomplete'
  | 'feature_disabled';

export const DUE_DATE_AMENDMENT_MESSAGES: Record<DueDateAmendmentBlockCode, string> = {
  contract_not_signed:
    'O contrato desta venda ainda não foi assinado. Altere os vencimentos pela própria edição da venda; o aditivo é exclusivo para contratos assinados.',
  contract_missing:
    'Não foi encontrado o contrato vigente desta venda. O aditivo não pode ser gerado.',
  contract_changed:
    'O contrato original deixou de ser o vigente. O aditivo não pode prosseguir.',
  sale_closed:
    'A venda não está ativa (cancelada, distratada ou em desistência). O aditivo não pode ser gerado.',
  in_flight:
    'Já existe um aditivo de vencimentos em tramitação para esta venda. Conclua ou cancele o aditivo atual antes de solicitar outro.',
  balloon:
    'Vendas com parcelas balão ainda não podem ter vencimentos alterados por aditivo. Nenhuma alteração foi feita.',
  indexed:
    'Vendas com correção por índice (IPCA, IGP-M ou INCC) ainda não podem ter vencimentos alterados por aditivo. Nenhuma alteração foi feita.',
  no_installments:
    'Esta venda não tem parcelas do lote em aberto para reprogramar.',
  paid_installments:
    'Há parcela do lote paga ou parcialmente paga. Nesta versão, o aditivo só reprograma cronogramas sem pagamentos nas parcelas do lote.',
  irregular_schedule:
    'O cronograma atual não é mensal e regular (dias ou intervalos diferentes entre parcelas). Nesta versão, o aditivo não altera cronogramas irregulares.',
  irregular_amounts:
    'As parcelas do lote não têm valor fixo. Nesta versão, o aditivo só reprograma parcelas de valor fixo (com eventual parcela residual na última posição).',
  charges:
    'Existem cobranças bancárias emitidas, reservadas ou em processamento para esta venda. Cancele as cobranças pelo fluxo próprio antes de solicitar o aditivo.',
  inconclusive:
    'Não foi possível confirmar com segurança a situação financeira desta venda. Nenhuma alteração foi feita; revise as parcelas antes de solicitar o aditivo.',
  invalid_date: 'Informe uma data válida para a nova primeira parcela.',
  same_date: 'A nova data da primeira parcela é igual à atual.',
  past_date: 'A nova data da primeira parcela não pode estar no passado.',
  too_far: `A nova data da primeira parcela não pode passar de ${DUE_DATE_AMENDMENT_MAX_MONTHS_AHEAD} meses a partir de hoje.`,
  reason_required: `Informe a justificativa (mínimo de ${DUE_DATE_AMENDMENT_REASON_MIN} caracteres).`,
  signers_incomplete:
    'Não foi possível identificar todos os signatários do contrato original (nome e documento). Regularize os signatários antes de gerar o aditivo.',
  feature_disabled:
    'O aditivo de vencimentos não está habilitado neste ambiente. Aditivos já em tramitação continuam podendo ser acompanhados.',
};

export type DueDateAmendmentUpdate = {
  id: string;
  installment_number: number;
  amount: number;
  old_due_date: string;
  new_due_date: string;
};

export type DueDateAmendmentPreserved = {
  id: string;
  installment_number: number;
  amount: number;
  due_date: string | null;
  schedule_group: string | null;
  status: string;
  paid: boolean;
  kind: 'ENTRY' | 'SIGNAL' | 'OTHER';
};

export type DueDateAmendmentSigner = {
  role: string;
  name: string;
  document: string;
};

export type DueDateAmendmentPlan = {
  version: number;
  saleId: string;
  companyId: string;
  contractId: string;
  contractNumber: string;
  oldFirstDueDate: string;
  newFirstDueDate: string;
  oldLastDueDate: string;
  newLastDueDate: string;
  installmentsCount: number;
  installmentAmount: number;
  residualLastAmount: number | null;
  updates: DueDateAmendmentUpdate[];
  preserved: DueDateAmendmentPreserved[];
  signers: DueDateAmendmentSigner[];
  totals: {
    saleValue: number;
    entryAmount: number;
    entryPaid: boolean;
    preservedAmount: number;
    balanceDue: number;
  };
};
