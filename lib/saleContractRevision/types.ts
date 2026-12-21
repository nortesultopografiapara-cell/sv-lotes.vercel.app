/**
 * Nova versão integral de contrato de venda já assinado (alteração de vencimentos).
 * O contrato assinado permanece vigente e intacto; o novo cronograma e a nova
 * versão só passam a valer depois que todas as partes assinam a nova versão e
 * a aplicação atômica confere o financeiro.
 */

export const CONTRACT_REVISION_PLAN_VERSION = 1;
export const CONTRACT_REVISION_REASON_MAX = 2000;
/** Distância máxima da nova primeira parcela em relação à data atual. */
export const CONTRACT_REVISION_MAX_MONTHS_AHEAD = 24;

export const CONTRACT_REVISION_STATUSES = [
  'PENDING',
  'GENERATED',
  'AWAITING_SIGNATURE',
  'SIGNED_PENDING_APPLY',
  'APPLIED',
  'APPLY_BLOCKED',
  'CANCELLED',
] as const;

export type ContractRevisionStatus = (typeof CONTRACT_REVISION_STATUSES)[number];

export const CONTRACT_REVISION_IN_FLIGHT_STATUSES: readonly ContractRevisionStatus[] = [
  'PENDING',
  'GENERATED',
  'AWAITING_SIGNATURE',
  'SIGNED_PENDING_APPLY',
  'APPLY_BLOCKED',
];

export function isContractRevisionInFlight(status?: string | null): boolean {
  return (CONTRACT_REVISION_IN_FLIGHT_STATUSES as readonly string[]).includes(
    String(status || '').trim().toUpperCase(),
  );
}

/** Cancelamento antes da formalização; depois dela só com justificativa (aplicação bloqueada). */
export function isContractRevisionCancellable(status?: string | null): boolean {
  const s = String(status || '').trim().toUpperCase();
  return s === 'PENDING' || s === 'GENERATED' || s === 'AWAITING_SIGNATURE' || s === 'APPLY_BLOCKED';
}

export const CONTRACT_REVISION_STATUS_LABELS: Record<ContractRevisionStatus, string> = {
  PENDING: 'Alteração salva — aguardando regeneração do contrato',
  GENERATED: 'Nova versão gerada — aguardando envio para assinatura',
  AWAITING_SIGNATURE: 'Nova versão aguardando assinaturas',
  SIGNED_PENDING_APPLY: 'Nova versão assinada — aplicando ao financeiro',
  APPLIED: 'Nova versão assinada e vigente',
  APPLY_BLOCKED: 'Nova versão assinada — aplicação bloqueada',
  CANCELLED: 'Alteração cancelada',
};

export function contractRevisionStatusLabel(status?: string | null): string {
  const key = String(status || '').trim().toUpperCase() as ContractRevisionStatus;
  return CONTRACT_REVISION_STATUS_LABELS[key] || '—';
}

export const CONTRACT_REVISION_FEATURE_FLAG = 'SALE_CONTRACT_REVISION_ENABLED';

export function isContractRevisionFeatureEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const raw = String(env[CONTRACT_REVISION_FEATURE_FLAG] || '').trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'on' || raw === 'yes';
}

export type ContractRevisionBlockCode =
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
  | 'signers_incomplete'
  | 'other_fields_changed'
  | 'feature_disabled';

export const CONTRACT_REVISION_MESSAGES: Record<ContractRevisionBlockCode, string> = {
  contract_not_signed:
    'O contrato desta venda ainda não foi assinado. Os vencimentos são alterados diretamente pela edição da venda, seguida da regeneração do contrato.',
  contract_missing:
    'Não foi encontrado o contrato vigente desta venda. A nova versão não pode ser preparada.',
  contract_changed:
    'O contrato assinado deixou de ser o vigente. A alteração não pode prosseguir.',
  sale_closed:
    'A venda não está ativa (cancelada, distratada ou em desistência). Os vencimentos não podem ser alterados.',
  in_flight:
    'Já existe uma alteração de vencimentos pendente para esta venda, com nova versão do contrato em andamento. Conclua as assinaturas ou cancele a alteração antes de fazer outra.',
  balloon:
    'Vendas com parcelas balão ainda não podem ter vencimentos alterados em contrato assinado. Nenhuma alteração foi feita.',
  indexed:
    'Vendas com correção por índice (IPCA, IGP-M ou INCC) ainda não podem ter vencimentos alterados em contrato assinado. Nenhuma alteração foi feita.',
  no_installments:
    'Esta venda não tem parcelas do lote em aberto para reprogramar.',
  paid_installments:
    'Há parcela do lote paga ou parcialmente paga. Nesta versão, só é possível reprogramar cronogramas sem pagamentos nas parcelas do lote.',
  irregular_schedule:
    'O cronograma atual não é mensal e regular (dias ou intervalos diferentes entre parcelas). Nesta versão, cronogramas irregulares não são reprogramados.',
  irregular_amounts:
    'As parcelas do lote não têm valor fixo. Nesta versão, só são reprogramadas parcelas de valor fixo (com eventual parcela residual na última posição).',
  charges:
    'Existem cobranças bancárias emitidas, reservadas ou em processamento para esta venda. Cancele as cobranças pelo fluxo próprio antes de alterar os vencimentos.',
  inconclusive:
    'Não foi possível confirmar com segurança a situação financeira desta venda. Nenhuma alteração foi feita; revise as parcelas antes de tentar novamente.',
  invalid_date: 'Informe uma data válida para a nova primeira parcela.',
  same_date: 'A nova data da primeira parcela é igual à atual.',
  past_date: 'A nova data da primeira parcela não pode estar no passado.',
  too_far: `A nova data da primeira parcela não pode passar de ${CONTRACT_REVISION_MAX_MONTHS_AHEAD} meses a partir de hoje.`,
  signers_incomplete:
    'Não foi possível identificar todos os signatários do contrato assinado (nome e documento). Regularize os signatários antes de alterar os vencimentos.',
  other_fields_changed:
    'Com contrato assinado, esta edição altera somente o vencimento da 1ª parcela do lote. Valores, quantidade, entrada, sinal e dados cadastrais não entram nesta alteração. Nada foi salvo.',
  feature_disabled:
    'A alteração de vencimentos de contrato assinado ainda não está habilitada neste ambiente. Alterações já em andamento continuam podendo ser acompanhadas.',
};

export type ContractRevisionUpdate = {
  id: string;
  installment_number: number;
  amount: number;
  old_due_date: string;
  new_due_date: string;
};

export type ContractRevisionPreserved = {
  id: string;
  installment_number: number;
  amount: number;
  due_date: string | null;
  schedule_group: string | null;
  status: string;
  paid: boolean;
  kind: 'ENTRY' | 'SIGNAL' | 'OTHER';
};

export type ContractRevisionSigner = {
  role: string;
  name: string;
  document: string;
};

export type ContractRevisionPlan = {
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
  updates: ContractRevisionUpdate[];
  preserved: ContractRevisionPreserved[];
  signers: ContractRevisionSigner[];
  totals: {
    saleValue: number;
    entryAmount: number;
    entryPaid: boolean;
    preservedAmount: number;
    balanceDue: number;
  };
};

/** Resultado da comparação entre o contrato assinado e a nova versão. */
export type ContractRevisionComparison = {
  /** Linhas alteradas entre o contrato assinado e a nova versão. */
  changedLines: number;
  /** Todas as diferenças estão em datas de vencimento. */
  onlyDueDatesChanged: boolean;
  samples: Array<{ before: string; after: string }>;
  /**
   * ENGINE: o motor atual reproduziu o contrato assinado, só com as novas datas.
   * FROZEN_SOURCE: cadastro ou modelo mudaram após a assinatura; a nova versão é o
   * conteúdo do contrato assinado com somente os trechos de vencimento trocados.
   */
  basis?: 'ENGINE' | 'FROZEN_SOURCE';
  replacedSegments?: number;
  /** Diferenças do cadastro atual que NÃO foram incorporadas (amostras). */
  notIncorporated?: Array<{ before: string; after: string }>;
};
