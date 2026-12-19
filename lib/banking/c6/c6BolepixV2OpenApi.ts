/**
 * Constantes lidas de docs/c6/bankslip-v2-api.yaml (Bolepix 1.2.0).
 * O POST real existe somente para a parcela nomeada abaixo.
 * CREATED não significa registro na rede nem pagamento.
 */

export const C6_BOLEPIX_V2_SPEC_VERSION = '1.2.0' as const;
export const C6_BOLEPIX_V2_SPEC_FILE = 'docs/c6/bankslip-v2-api.yaml' as const;

/**
 * Path oficial V2 sem barra final — alinhado ao HTTP 201 Sandbox (`e43c14ce`)
 * e ao OpenAPI (`/v2/bank_slips`). A forma com `/` permanece rejeitada no assert.
 */
export const C6_BOLEPIX_V2_URL = {
  SANDBOX: 'https://baas-api-sandbox.c6bank.info/v2/bank_slips',
  PRODUCTION: 'https://baas-api.c6bank.info/v2/bank_slips',
} as const;

/** Modalidade de homologação. Sem fallback automático entre as duas. */
export const C6_BOLEPIX_V2_HOMOLOG_MODALITIES = ['BANK_SLIP_ONLY', 'BOLEPIX_PIX'] as const;
export type C6BolepixV2HomologModality = (typeof C6_BOLEPIX_V2_HOMOLOG_MODALITIES)[number];

/**
 * Etapa atual autorizada: Bolepix V2 com Pix (EVP).
 * Sem fallback automático para BANK_SLIP_ONLY.
 */
export const C6_BOLEPIX_V2_HOMOLOG_MODALITY: C6BolepixV2HomologModality = 'BOLEPIX_PIX';

export function isC6BolepixV2HomologBankSlipOnly(): boolean {
  return C6_BOLEPIX_V2_HOMOLOG_MODALITY === 'BANK_SLIP_ONLY';
}

export function isC6BolepixV2HomologWithPix(): boolean {
  return C6_BOLEPIX_V2_HOMOLOG_MODALITY === 'BOLEPIX_PIX';
}

/** Schema billing_scheme: produção 15, sandbox 21. Carteira impressa 10 não entra aqui. */
export const C6_BOLEPIX_V2_BILLING_SCHEME = {
  SANDBOX: '21',
  PRODUCTION: '15',
} as const;

export const C6_BOLEPIX_V2_STATUSES = [
  'CREATED',
  'PAID',
  'CANCELED',
  'WAITING_CONFIRMATION',
] as const;

export const C6_BOLEPIX_V2_PAYMENT_TYPES = ['BANK_SLIP', 'PIX'] as const;
export const C6_BOLEPIX_V2_BILLING_TYPES = ['3', '4'] as const;
export const C6_BOLEPIX_V2_PIX_KEY_TYPE = 'EVP' as const;

export const C6_BOLEPIX_V2_REFERENCE_PATTERN = /^[A-Z0-9]{26}$/;

/**
 * Constante compilada no código. Não é variável da Vercel.
 * Sozinha não emite: a parcela também precisa estar na lista abaixo.
 */
export const C6_BOLEPIX_V2_LIVE_CALLS_ENABLED = true as const;
/** Permite gravar chave Pix EVP por empresa (sem expor o valor). */
export const C6_BOLEPIX_V2_CONFIG_WRITES_ENABLED = true as const;

/**
 * Modo comercial multiempresa.
 * false = mantém allowlist/homologação controlada.
 * true = emissão por empresa com emission_enabled (sem UUID no código),
 * preservando archived receipts, referências bloqueadas e allowlist de sweep.
 * Não liga emissão sozinho; lote e individual exigem emission_enabled da empresa.
 */
export const C6_BOLEPIX_V2_COMMERCIAL_MODE: boolean = true;

/**
 * A tentativa preparada permanece RESERVED.
 * O POST só volta quando o diagnóstico oficial do C6 autorizar a emissão.
 */
export const C6_BOLEPIX_PREPARED_EMISSION_HELD = true as const;
export const C6_BOLEPIX_PREPARED_HOLD_MESSAGE =
  'Nova tentativa preparada. Aguardando confirmação técnica do C6 Bank.' as const;

/** Única empresa e integração da homologação. Não libera as parcelas dessa integração. */
export const C6_BOLEPIX_V2_RELEASED_INTEGRATIONS: readonly {
  companyId: string;
  integrationId: string;
}[] = [
  {
    companyId: 'f26f2331-1885-4ac6-8d0e-4131cc8a8014',
    integrationId: 'b5cc1de3-172b-4926-a528-36cebc14db51',
  },
];

/** Parcelas com tentativa antiga — nunca liberar POST de novo. */
export const C6_BOLEPIX_V2_ARCHIVED_RECEIPTS: readonly {
  companyId: string;
  integrationId: string;
  receiptId: string;
  reason: string;
}[] = [
  {
    companyId: 'f26f2331-1885-4ac6-8d0e-4131cc8a8014',
    integrationId: 'b5cc1de3-172b-4926-a528-36cebc14db51',
    receiptId: '693281b1-4d61-4209-adcc-0b378968aed3',
    reason: 'HTTP 400 / refs 979ED9… e 20D87A… — hold permanente',
  },
];

/**
 * Recebível oficial de homologação C6 (BOLEPIX_PIX) — teste final webhook V2.
 * Venda: Mundo Novo QD05 LT91 · Severino · R$ 5,00 · Conta C6.
 * Sale `2b50477d-fd4b-4650-bb29-fcce5210e306` · contrato 000000018/2026.
 * Contrato 017 / receipt `567dd13c-…` permanece preservado e fora da allowlist.
 * O receipt BANK_SLIP_ONLY (`5b3c6f69-…` / 016) permanece fora da allowlist.
 */
export const C6_BOLEPIX_V2_HOMOLOG_RECEIPT_PLACEHOLDER =
  'aa35f316-d8bc-4efc-ba09-bebad1684782' as const;

/** Receipt pago do contrato 017 — só restauração de EMV, sem nova emissão/liquidação. */
export const C6_BOLEPIX_V2_HOMOLOG_017_RECEIPT_ID =
  '567dd13c-7b2a-4067-a238-8b08181c5752' as const;

/**
 * Bloqueia liquidação por consulta administrativa/GET.
 * Webhook (principal) e sweep (recuperação) continuam autorizados via settlementSource.
 */
export const C6_BOLEPIX_V2_BLOCK_QUERY_SETTLEMENT = true as const;

/** @deprecated Use C6_BOLEPIX_V2_BLOCK_QUERY_SETTLEMENT. Mantido para testes existentes. */
export const C6_BOLEPIX_V2_WEBHOOK_ONLY_SETTLEMENT = C6_BOLEPIX_V2_BLOCK_QUERY_SETTLEMENT;

/**
 * Sweep allowlist / cron de recuperação da S.V Topografia.
 * Restrito a C6_BOLEPIX_V2_SETTLEMENT_RELEASED_RECEIPTS (não é liberação global).
 */
export const C6_BOLEPIX_V2_ALLOWLIST_SWEEP_ENABLED = true as const;

/** Intervalo do cron de recuperação (minutos). */
export const C6_BOLEPIX_V2_SWEEP_INTERVAL_MINUTES = 5 as const;

/**
 * Pix EMV oficial do create HTTP 201 do contrato 017 (evidência de homologação).
 * Não é fabricado: veio da resposta C6 e foi perdido em sync GET sem o campo.
 * Usado só para restaurar o artifact local quando estiver vazio.
 */
export const C6_BOLEPIX_V2_HOMOLOG_017_OFFICIAL_PIX_EMV =
  '00020101021226990014br.gov.bcb.pix2577qrcode.c6pix.com/qrs1/v2/cobv/01XhwNFp6yE8BbsvvHvn3RhS8DmXEnMMFha0hK6qHeiL8i752040000530398654045.005802BR5922NORTE & SUL TOPOGRAFIA6011Parauapebas62070503***6304BF73' as const;

/**
 * Allowlist exclusiva do recebível de homologação.
 */
export const C6_BOLEPIX_V2_RELEASED_RECEIPTS: readonly {
  companyId: string;
  integrationId: string;
  receiptId: string;
}[] = [
  {
    companyId: 'f26f2331-1885-4ac6-8d0e-4131cc8a8014',
    integrationId: 'b5cc1de3-172b-4926-a528-36cebc14db51',
    receiptId: C6_BOLEPIX_V2_HOMOLOG_RECEIPT_PLACEHOLDER,
  },
];

export const C6_BOLEPIX_V2_BLOCKED_REFERENCES = [
  '979ED9478CCAFCE5B66C4B3FAD',
  '20D87A0A8846E31CB72FF4D9FB',
] as const;

/**
 * Allowlist temporária de liquidação financeira.
 * Enquanto não estiver vazia, somente estes receipts podem gravar caixa/baixa
 * (consulta, webhook e rotinas). Não libera a empresa inteira.
 * Contrato 018 / Bolepix L91 — homologação final webhook V2.
 */
export const C6_BOLEPIX_V2_SETTLEMENT_RELEASED_RECEIPTS: readonly {
  companyId: string;
  integrationId: string;
  receiptId: string;
}[] = [
  {
    companyId: 'f26f2331-1885-4ac6-8d0e-4131cc8a8014',
    integrationId: 'b5cc1de3-172b-4926-a528-36cebc14db51',
    receiptId: C6_BOLEPIX_V2_HOMOLOG_RECEIPT_PLACEHOLDER,
  },
];

/** true = allowlist ativa; false = liquidação depende só dos flags da empresa (modo comercial futuro). */
export function isC6BolepixV2SettlementAllowlistActive(): boolean {
  return C6_BOLEPIX_V2_SETTLEMENT_RELEASED_RECEIPTS.length > 0;
}

export function isC6BolepixV2SettlementReleasedReceipt(
  companyId: string,
  integrationId: string,
  receiptId: string,
): boolean {
  if (isC6BolepixV2ArchivedReceipt(companyId, receiptId)) return false;
  const company = String(companyId || '').trim();
  const integration = String(integrationId || '').trim();
  const receipt = String(receiptId || '').trim();
  if (!company || !integration || !receipt) return false;
  if (!isC6BolepixV2SettlementAllowlistActive()) return false;
  return C6_BOLEPIX_V2_SETTLEMENT_RELEASED_RECEIPTS.some(
    (item) =>
      item.companyId === company && item.integrationId === integration && item.receiptId === receipt,
  );
}

/**
 * Permissão de liquidação financeira.
 * Receipts da allowlist de homologação: sempre liberados.
 * Comercial: settlement_enabled da própria empresa, sem UUID no código.
 * Allowlist ativa sem match e sem comercial: bloqueado.
 */
export function isC6BolepixV2SettlementPermitted(
  companyId: string,
  integrationId: string,
  receiptId: string,
  companySettlementEnabled: boolean,
): boolean {
  if (isC6BolepixV2ArchivedReceipt(companyId, receiptId)) return false;
  if (isC6BolepixV2SettlementReleasedReceipt(companyId, integrationId, receiptId)) {
    return true;
  }
  if (C6_BOLEPIX_V2_COMMERCIAL_MODE === true && companySettlementEnabled === true) {
    return true;
  }
  if (isC6BolepixV2SettlementAllowlistActive()) {
    return false;
  }
  return companySettlementEnabled === true;
}

export function isC6BolepixV2Homolog017Receipt(receiptId: string): boolean {
  return String(receiptId || '').trim() === C6_BOLEPIX_V2_HOMOLOG_017_RECEIPT_ID;
}

export function isC6BolepixV2ArchivedReceipt(companyId: string, receiptId: string): boolean {
  const company = String(companyId || '').trim();
  const receipt = String(receiptId || '').trim();
  return C6_BOLEPIX_V2_ARCHIVED_RECEIPTS.some(
    (item) => item.companyId === company && item.receiptId === receipt,
  );
}

export function isC6BolepixV2BlockedReference(reference: string): boolean {
  const ref = String(reference || '').trim().toUpperCase();
  return (C6_BOLEPIX_V2_BLOCKED_REFERENCES as readonly string[]).includes(ref);
}

export function isC6BolepixV2LiveRelease(companyId: string, integrationId: string): boolean {
  const company = String(companyId || '').trim();
  const integration = String(integrationId || '').trim();
  const listed = C6_BOLEPIX_V2_RELEASED_INTEGRATIONS.some(
    (item) => item.companyId === company && item.integrationId === integration,
  );
  return C6_BOLEPIX_V2_LIVE_CALLS_ENABLED === true && listed;
}

export function isC6BolepixV2CompanyReleased(companyId: string): boolean {
  const company = String(companyId || '').trim();
  return (
    C6_BOLEPIX_V2_LIVE_CALLS_ENABLED === true &&
    C6_BOLEPIX_V2_RELEASED_INTEGRATIONS.some((item) => item.companyId === company)
  );
}

export function isC6BolepixV2ReceiptCandidate(companyId: string, receiptId: string): boolean {
  const company = String(companyId || '').trim();
  const receipt = String(receiptId || '').trim();
  if (isC6BolepixV2ArchivedReceipt(company, receipt)) return false;
  if (C6_BOLEPIX_V2_COMMERCIAL_MODE === true) {
    return C6_BOLEPIX_V2_LIVE_CALLS_ENABLED === true && Boolean(company) && Boolean(receipt);
  }
  return C6_BOLEPIX_V2_RELEASED_RECEIPTS.some(
    (item) => item.companyId === company && item.receiptId === receipt,
  );
}

/** POST real somente para a parcela, a empresa e a integração nomeadas. */
export function isC6BolepixV2LiveReceipt(
  companyId: string,
  integrationId: string,
  receiptId: string,
): boolean {
  if (isC6BolepixV2ArchivedReceipt(companyId, receiptId)) return false;
  // LiveReceipt permanece na allowlist de homologação (UUID).
  // Comercial multiempresa usa ReceiptCandidate + emission_enabled (async).
  if (!isC6BolepixV2LiveRelease(companyId, integrationId)) return false;
  const receipt = String(receiptId || '').trim();
  return C6_BOLEPIX_V2_RELEASED_RECEIPTS.some(
    (item) =>
      item.companyId === String(companyId || '').trim() &&
      item.integrationId === String(integrationId || '').trim() &&
      item.receiptId === receipt,
  );
}

export function c6BolepixV2HasNamedReceipt(companyId: string, integrationId: string): boolean {
  return C6_BOLEPIX_V2_RELEASED_RECEIPTS.some(
    (item) =>
      item.companyId === String(companyId || '').trim() &&
      item.integrationId === String(integrationId || '').trim(),
  );
}

/** POST real só depois da parcela de teste e da liberação de uma integração. */
export function evaluateC6BolepixV2ControlledEmission(input: {
  companyId: string;
  integrationId: string;
  pixConfigured: boolean;
  beneficiaryLinked: boolean;
  integrationActive: boolean;
  credentialsPresent: boolean;
  migrationConfirmed: boolean;
  reservationReady: boolean;
  adminAuthorized: boolean;
  testParcelNamed: boolean;
}): { postAllowed: boolean; missing: string[] } {
  const missing: string[] = [];
  if (!isC6BolepixV2HomologBankSlipOnly() && !input.pixConfigured) {
    missing.push('EVP cadastrada');
  }
  if (!input.beneficiaryLinked) missing.push('conta beneficiária');
  if (!input.integrationActive) missing.push('integração ativa');
  if (!input.credentialsPresent) missing.push('credenciais válidas');
  if (!input.migrationConfirmed) missing.push('migration confirmada');
  if (!input.reservationReady) missing.push('reserva idempotente');
  if (!input.adminAuthorized) missing.push('permissão administrativa');
  if (C6_BOLEPIX_V2_COMMERCIAL_MODE === true) {
    // Comercial: sem UUID fixo; a emissão real ainda exige emission_enabled no banco.
    return { postAllowed: missing.length === 0, missing };
  }
  if (!input.testParcelNamed) missing.push('parcela de teste indicada');
  const released = isC6BolepixV2LiveRelease(input.companyId, input.integrationId);
  if (!released) missing.push('liberação individual da integração');
  return { postAllowed: missing.length === 0 && released, missing };
}

export type C6BolepixPanelPhase =
  | 'nao_configurado'
  | 'evp_configurada'
  | 'aguardando_autorizacao'
  | 'integracao_liberada'
  | 'emissao_operacional'
  | 'emissao_bloqueada_por_seguranca';

export function listC6BolepixActivationPending(input: {
  loading: boolean;
  persistBlocked: boolean;
  integrationPresent: boolean;
  integrationDisabled: boolean;
  clientIdConfigured: boolean;
  hasClientSecret: boolean;
  hasCertificate: boolean;
  beneficiaryLinked: boolean;
  pixConfigured: boolean;
  passwordProvided: boolean;
}): string[] {
  const pending: string[] = [];
  if (input.loading) pending.push('A configuração ainda está carregando.');
  if (input.persistBlocked) pending.push('O cadastro C6 está bloqueado neste ambiente.');
  if (!input.integrationPresent) pending.push('A integração C6 desta empresa não está disponível.');
  if (input.integrationDisabled) pending.push('A integração C6 está desativada.');
  if (!input.clientIdConfigured) pending.push('Informe o Client ID.');
  if (!input.hasClientSecret) pending.push('Salve o Client Secret.');
  if (!input.hasCertificate) pending.push('Salve o certificado.');
  if (!input.beneficiaryLinked) pending.push('Vincule a conta financeira C6 e salve a configuração.');
  if (!input.pixConfigured) pending.push('Cadastre a chave Pix EVP.');
  if (!input.passwordProvided) pending.push('Informe a senha do administrador principal.');
  return pending;
}

/** Situação do painel. Liberar a integração não libera todas as parcelas. */
export function describeC6BolepixPanel(input: {
  companyId: string;
  integrationId: string;
  integrationPresent: boolean;
  credentialsPresent: boolean;
  beneficiaryLinked: boolean;
  pixConfigured: boolean;
  activationRequested: boolean;
  testParcelNamed: boolean;
  /** true quando metadata.c6.emission_enabled + credenciais/conta da empresa. */
  emissionEnabled?: boolean;
}): { phase: C6BolepixPanelPhase; label: string; postAllowed: boolean; detail: string } {
  const ready =
    input.integrationPresent && input.credentialsPresent && input.beneficiaryLinked && input.pixConfigured;
  const released = isC6BolepixV2LiveRelease(input.companyId, input.integrationId);
  const commercialReady =
    C6_BOLEPIX_V2_COMMERCIAL_MODE === true && input.emissionEnabled === true && ready;
  const decision = evaluateC6BolepixV2ControlledEmission({
    companyId: input.companyId,
    integrationId: input.integrationId,
    pixConfigured: input.pixConfigured,
    beneficiaryLinked: input.beneficiaryLinked,
    integrationActive: input.integrationPresent,
    credentialsPresent: input.credentialsPresent,
    migrationConfirmed: true,
    reservationReady: true,
    adminAuthorized:
      C6_BOLEPIX_V2_COMMERCIAL_MODE === true ? commercialReady : input.activationRequested,
    testParcelNamed: input.testParcelNamed,
  });
  if (!ready) {
    return {
      phase: 'nao_configurado',
      label: 'Não configurado',
      postAllowed: false,
      detail: 'Emissão bloqueada por segurança.',
    };
  }
  if (commercialReady && decision.postAllowed) {
    return {
      phase: 'emissao_operacional',
      label: 'Emissão comercial autorizada',
      postAllowed: true,
      detail:
        'Emissão individual e em lote liberadas para esta empresa. Outras empresas permanecem desligadas.',
    };
  }
  if (decision.postAllowed && !C6_BOLEPIX_V2_COMMERCIAL_MODE) {
    return {
      phase: 'emissao_operacional',
      label: 'Emissão autorizada para homologação',
      postAllowed: true,
      detail: 'Somente a entrada autorizada pode ser emitida. As demais parcelas e o lote continuam bloqueados.',
    };
  }
  if (C6_BOLEPIX_V2_COMMERCIAL_MODE === true) {
    if (input.activationRequested) {
      return {
        phase: 'aguardando_autorizacao',
        label: 'Aguardando autorização comercial',
        postAllowed: false,
        detail:
          'Pedido registrado. A emissão individual e em lote liberam só após a autorização administrativa desta empresa.',
      };
    }
    return {
      phase: 'aguardando_autorizacao',
      label: 'Emissão desativada',
      postAllowed: false,
      detail:
        'Informe a senha do administrador principal e solicite a ativação. A emissão comercial depende da autorização desta empresa.',
    };
  }
  if (released && !input.testParcelNamed) {
    return {
      phase: 'integracao_liberada',
      label: 'Integração liberada',
      postAllowed: false,
      detail: 'A liberação não emite outras parcelas. Falta a parcela de teste indicada pelo administrador.',
    };
  }
  if (!released) {
    if (input.activationRequested) {
      return {
        phase: 'aguardando_autorizacao',
        label: 'Aguardando autorização',
        postAllowed: false,
        detail: 'Emissão bloqueada por segurança. O POST real continua desligado.',
      };
    }
    return {
      phase: 'evp_configurada',
      label: 'EVP configurada',
      postAllowed: false,
      detail: 'Emissão bloqueada por segurança.',
    };
  }
  if (released && input.testParcelNamed && !input.activationRequested) {
    return {
      phase: 'aguardando_autorizacao',
      label: 'Emissão desativada',
      postAllowed: false,
      detail:
        'Informe a senha do administrador principal e clique em Ativar emissão desta empresa. A autorização vale só para a entrada de homologação.',
    };
  }
  if (input.activationRequested) {
    return {
      phase: 'aguardando_autorizacao',
      label: 'Aguardando autorização',
      postAllowed: false,
      detail: 'Emissão bloqueada por segurança. O POST real continua desligado.',
    };
  }
  if (!C6_BOLEPIX_V2_LIVE_CALLS_ENABLED) {
    return {
      phase: 'evp_configurada',
      label: 'EVP configurada',
      postAllowed: false,
      detail: 'Emissão bloqueada por segurança.',
    };
  }
  return {
    phase: 'emissao_bloqueada_por_seguranca',
    label: 'Emissão bloqueada por segurança',
    postAllowed: false,
    detail: 'O POST real continua desligado.',
  };
}

export const C6_BOLEPIX_V2_STATUS_MEANING = {
  CREATED: 'Cobrança criada. O contrato não afirma registro na rede bancária.',
  PAID: 'Pagamento liquidado.',
  CANCELED: 'Cobrança cancelada.',
  WAITING_CONFIRMATION:
    'Pagamento confirmado, sem crédito na conta. Não gera baixa de caixa.',
} as const;
