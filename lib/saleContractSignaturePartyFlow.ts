/**
 * Fluxo de participantes na assinatura eletrônica de venda.
 * Integra parties com o processo contract_signatures (compatível com legado).
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { onlyDigits } from '@/lib/inputMasks';
import {
  buyerDocumentDigits,
  isBuyerLegalEntity,
  isValidCpfCheckDigits,
  readBuyerRepresentatives,
  readBuyerSignatureMode,
  representativesDesignatedToSign,
} from '@/lib/buyerLegalEntity';
import {
  resolveSaleContractModelFromContext,
} from '@/lib/contractModel';
import { CONTRACT_HTML_READ_COLUMNS, readStoredContractHtml } from '@/lib/contractHtmlGlobal';
import {
  assertContractVersionAcceptsSignature,
  assertSignatureContentUnchanged,
} from '@/lib/saleContractSignedDocument';
import { normalizeSellerFromCompany } from '@/lib/contractSeller';
import {
  ARAGUAIA_RR_NOT_SIGNATURE_PARTY_MESSAGE,
  ARAGUAIA_MISSING_LEGAL_REPRESENTATIVE_MESSAGE,
  assertAraguaiaEsignV2LegalRepresentativeReady,
  buildAraguaiaEsignVendorPartyInputs,
  buildAraguaiaIntervenientPartyInput,
  buildAraguaiaWitnessPartyInputs,
  findDisallowedAraguaiaRrSignatureParty,
  isAraguaiaSaleContractModel,
  isAraguaiaWitnessPartyRole,
  resolveAraguaiaVendorSignerEmail,
  shouldPersistAraguaiaIntervenientParty,
  shouldPersistAraguaiaWitnessParties,
  validateAraguaiaWitnessIdentity,
} from '@/lib/araguaiaContractEsign';
import { shouldEnableAraguaiaEsignV2 } from '@/lib/araguaiaEsignV2Gate';
import {
  MUNDO_NOVO_DANIEL_VENDOR_FORBIDDEN_MESSAGE,
  MUNDO_NOVO_ESIGN_DISABLED_MESSAGE,
  assertMundoNovoIntervenientReady,
  buildMundoNovoEsignVendorPartyInputs,
  buildMundoNovoIntervenientPartyInput,
  buildMundoNovoWitnessPartyInputs,
  findDisallowedMundoNovoDanielVendor,
  isMundoNovoSaleContractModel,
  shouldPersistMundoNovoIntervenientParty,
  shouldPersistMundoNovoWitnessParties,
} from '@/lib/mundoNovoContractEsign';
import { shouldEnableMundoNovoEsign } from '@/lib/mundoNovoEsignGate';
import {
  buildEstrelaDoSulEsignVendorPartyInputs,
  isEstrelaDoSulSaleContractModel,
  isEstrelaInternalCompanyVendorParty,
  toEstrelaDoSulVendorPartyCreateInputs,
} from '@/lib/estrelaDoSulContractEsign';
import { isTerminationSaleSignature } from '@/lib/saleContractSignatureDocumentType';
import { assertOriginalContractAllowsElectronicSignature } from '@/lib/termination-documents/signatureGate';
import {
  assertSpouseReadyForSignatureSend,
  hasRecantoSpouse,
  contractHtmlHasSpouseAnuenteSlot,
  contractHtmlLooksLikeRecanto,
  shouldCreateSpouseSignatureParty,
  SPOUSE_SIGNATURE_INCOMPLETE_MESSAGE,
} from '@/lib/saleContractSignaturePartyRules';
import {
  createPartiesForSignatureProcess,
  getPartyByPublicToken,
  listSignatureParties,
  markPartySigned,
  markPartyViewed,
  reissuePartyPublicLink,
  type CreatedPartyWithToken,
} from '@/lib/saleContractSignatureParties';
import {
  buyerProcessEvidenceFromLegalRepresentatives,
  canVendorSignFromParties,
  computeAggregateSaleSignatureStatus,
  toPartyStatusSnapshots,
} from '@/lib/saleContractSignaturePartyStatus';
import type { ContractSignaturePartyRow } from '@/lib/saleContractSignaturePartyTypes';
import { saleSignaturePartyRoleLabel } from '@/lib/saleContractSignaturePartyTypes';
import { maskSignatureTokenForLog } from '@/lib/saleContractSignaturePartyTokens';
import { pickCustomerPhoneForSignature } from '@/lib/saleContractPublicSignUi';
import {
  buildSignatureHashPayload,
  computeSignatureHash,
} from '@/lib/saasContractSignaturePdf';
import {
  isValidSignerEmail,
  normalizeSignerEmail,
} from '@/lib/saleContractEmailValidation';
import { logSignatureEvent, type SignatureEventType } from '@/lib/signatureEventService';
import { SaleContractSignatureError } from '@/lib/saleContractSignatureErrors';
import type { SaleSignatureStatus } from '@/lib/saleContractSignatureStatus';
import { canPublicSaleSign } from '@/lib/saleContractSignatureStatus';
import { isSignatureExpired } from '@/lib/saasContractSignatureService';
import { resolveIpGeoApprox, formatApproxLocation, parseUserAgent } from '@/lib/signatureEvidence';

/** Subconjunto do processo — evita import circular com saleContractSignatureService. */
export type SignatureProcessRow = {
  id: string;
  contract_id: string;
  tenant_id: string;
  signature_token: string;
  signature_status: SaleSignatureStatus | string;
  signed_at?: string | null;
  signer_name?: string | null;
  signer_document?: string | null;
  signer_email?: string | null;
  signer_phone?: string | null;
  viewed_at?: string | null;
  signature_hash?: string | null;
  ip_address?: string | null;
  user_agent?: string | null;
  [key: string]: unknown;
};

export type SendPartiesResult = {
  parties: ContractSignaturePartyRow[];
  spouseSignUrl: string | null;
  spouseRequired: boolean;
};

const SPOUSE_PARTY_NOT_CREATED_MESSAGE =
  'O contrato possui cônjuge anuente, mas o participante eletrônico do cônjuge não foi criado. Verifique os dados e tente novamente.';

const CUSTOMER_SIGNATURE_SELECTS = [
  'id, name, cpf_cnpj, phone, email',
  'id, name, cpf_cnpj, phone, email, contact_email',
  'id, name, cpf_cnpj, document, phone, email, contact_email',
];

/** Lê o cliente sem exigir a coluna legada `cpf`, ausente em `customers`. */
export async function loadCustomerForSignature(
  supabaseAdmin: SupabaseClient,
  customerId: string,
): Promise<Record<string, unknown> | null> {
  for (const columns of CUSTOMER_SIGNATURE_SELECTS) {
    const { data, error } = await supabaseAdmin
      .from('customers')
      .select(columns)
      .eq('id', customerId)
      .maybeSingle();
    if (!error && data) return data as Record<string, unknown>;
  }
  console.warn('[signature-parties] customer_load_failed', {
    customerId: customerId.slice(0, 8),
    stage: 'customer_select',
  });
  return null;
}

export async function loadSaleAndCompanyForSignature(
  supabaseAdmin: SupabaseClient,
  contractRow: Record<string, unknown>,
): Promise<{
  sale: Record<string, unknown> | null;
  company: Record<string, unknown> | null;
  project: Record<string, unknown> | null;
  contractModel: string;
  rawContractModel: string | null;
  customer: Record<string, unknown> | null;
  companyLoadError: string | null;
  saleLoadError: string | null;
}> {
  // Preferir company_id da venda/contrato (mesma regra da regeneração).
  const companyId = String(
    contractRow.company_id || contractRow.tenant_id || '',
  ).trim();
  const saleId = contractRow.sale_id ? String(contractRow.sale_id) : null;
  const customerId = contractRow.customer_id
    ? String(contractRow.customer_id)
    : null;

  let company: Record<string, unknown> | null = null;
  let companyLoadError: string | null = null;
  if (companyId) {
    // select('*') — select enxuto com colunas inexistentes (ex.: legal_representative_name)
    // falhava em silêncio e o modelo caía em PADRAO.
    const { data, error } = await supabaseAdmin
      .from('companies')
      .select('*')
      .eq('id', companyId)
      .maybeSingle();
    if (error) {
      companyLoadError = error.message.slice(0, 160);
      console.warn('[signature-parties] company_load_failed', {
        companyId: companyId.slice(0, 8),
        message: companyLoadError,
      });
    }
    company = (data as Record<string, unknown>) || null;
  }

  let sale: Record<string, unknown> | null = null;
  let saleLoadError: string | null = null;
  if (saleId) {
    // Colunas de cônjuge explícitas + project_id para resolver modelo ARAGUAIA.
    const spouseCols =
      'id, company_id, tenant_id, customer_id, project_id, contract_model, lf_contract_snapshot_json, has_spouse, sale_spouse_name, sale_spouse_cpf, sale_spouse_phone, sale_spouse_email, sale_spouse_nationality, sale_spouse_marital_status, sale_spouse_profession, sale_spouse_rg, sale_spouse_rg_issuer, sale_spouse_address, status';
    let { data, error } = await supabaseAdmin
      .from('sales')
      .select(spouseCols)
      .eq('id', saleId)
      .maybeSingle();
    if (error) {
      const retry = await supabaseAdmin
        .from('sales')
        .select('*')
        .eq('id', saleId)
        .maybeSingle();
      data = retry.data;
      error = retry.error;
    }
    if (error) {
      saleLoadError = error.message.slice(0, 160);
      console.warn('[signature-parties] sale_load_failed', {
        saleId: saleId.slice(0, 8),
        message: saleLoadError,
      });
    }
    sale = (data as Record<string, unknown>) || null;
    if (sale) {
      const snap = await supabaseAdmin
        .from('sales')
        .select(
          'buyer_person_type, buyer_signature_mode, buyer_representatives_json',
        )
        .eq('id', saleId)
        .maybeSingle();
      if (!snap.error && snap.data) {
        sale = { ...sale, ...(snap.data as Record<string, unknown>) };
      }
    }
  }

  let project: Record<string, unknown> | null = null;
  const projectId = String(
    contractRow.project_id || sale?.project_id || '',
  ).trim();
  if (projectId) {
    const withLf = await supabaseAdmin
      .from('projects')
      .select('id, name, contract_model, company_id, seller_parties_json, lf_contract_config_json')
      .eq('id', projectId)
      .maybeSingle();
    if (withLf.error && /lf_contract_config_json/i.test(withLf.error.message || '')) {
      const fallback = await supabaseAdmin
        .from('projects')
        .select('id, name, contract_model, company_id, seller_parties_json')
        .eq('id', projectId)
        .maybeSingle();
      project = (fallback.data as Record<string, unknown>) || null;
    } else {
      project = (withLf.data as Record<string, unknown>) || null;
    }
  }

  let customer: Record<string, unknown> | null = null;
  if (customerId) {
    customer = await loadCustomerForSignature(supabaseAdmin, customerId);
  }

  const resolved = resolveSaleContractModelFromContext({
    saleModel: sale?.contract_model,
    contractModel: contractRow.contract_model,
    projectModel: project?.contract_model,
    companyModel: company?.contract_model,
    projectName: project?.name,
  });
  const rawContractModel =
    resolved.source !== 'fallback'
      ? String(
          sale?.contract_model ||
            contractRow.contract_model ||
            project?.contract_model ||
            company?.contract_model ||
            resolved.model,
        )
      : company?.contract_model != null
        ? String(company.contract_model)
        : null;

  console.log('[signature-parties] contract_model_resolved', {
    model: resolved.model,
    source: resolved.source,
    projectName: String(project?.name || '').slice(0, 40),
  });

  return {
    sale,
    company,
    project,
    contractModel: resolved.model,
    rawContractModel,
    customer,
    companyLoadError,
    saleLoadError,
  };
}

/**
 * Modelo efetivo para criação de parties.
 * Heurística Recanto (HTML com cônjuge) NÃO pode sobrescrever ARAGUAIA/MUNDO_NOVO/MENESES/SV2.
 */
export function resolveEffectiveSaleContractModel(
  loadedModel: string,
  storedHtml: string,
): string {
  const key = String(loadedModel || '')
    .trim()
    .toUpperCase();
  if (key === 'ARAGUAIA' || key.includes('ARAGUAIA')) {
    return 'ARAGUAIA';
  }
  if (key === 'MUNDO_NOVO' || key.includes('MUNDO_NOVO')) {
    return 'MUNDO_NOVO';
  }
  if (key === 'MENESES') return 'MENESES';
  if (key === 'ESTRELA_DO_SUL' || key.includes('ESTRELA_DO_SUL')) {
    return 'ESTRELA_DO_SUL';
  }
  if (key === 'SV_LOTES_2' || key.includes('SV_LOTES_2')) return 'SV_LOTES_2';
  if (key === 'CUSTOM') return 'CUSTOM';

  const htmlLooksRecanto = contractHtmlLooksLikeRecanto(storedHtml);
  return key === 'RECANTO_PRIMAVERA' || htmlLooksRecanto
    ? 'RECANTO_PRIMAVERA'
    : loadedModel;
}

/**
 * Valida signatários ANTES de criar o processo em contract_signatures.
 * Falha aqui não gera token, link, evento LINK_CREATED nem registro PENDING.
 */
export async function assertSaleSignaturePartiesReadyBeforeSend(
  supabaseAdmin: SupabaseClient,
  contractRow: Record<string, unknown>,
): Promise<void> {
  const loaded = await loadSaleAndCompanyForSignature(
    supabaseAdmin,
    contractRow,
  );
  const storedHtml = readStoredContractHtml(contractRow) || '';
  const contractModel = resolveEffectiveSaleContractModel(
    loaded.contractModel,
    storedHtml,
  );
  const spouseCheck = assertSpouseReadyForSignatureSend({
    contractModel,
    sale: loaded.sale,
    contractHtml: storedHtml,
  });
  if (!spouseCheck.ok) {
    throw new SaleContractSignatureError(spouseCheck.message, 'validation');
  }

  if (
    shouldEnableAraguaiaEsignV2({
      companyId: loaded.company?.id ? String(loaded.company.id) : null,
      contractModel,
    })
  ) {
    const legalBlock = assertAraguaiaEsignV2LegalRepresentativeReady({
      company: loaded.company,
    });
    if (legalBlock) {
      throw new SaleContractSignatureError(legalBlock, 'validation');
    }
  }

  const mundoNovoCompanyId = String(
    loaded.company?.id ||
      contractRow.company_id ||
      contractRow.tenant_id ||
      '',
  );
  if (isMundoNovoSaleContractModel(contractModel)) {
    if (
      !shouldEnableMundoNovoEsign({
        companyId: mundoNovoCompanyId,
        contractModel,
      })
    ) {
      throw new SaleContractSignatureError(
        MUNDO_NOVO_ESIGN_DISABLED_MESSAGE,
        'validation',
      );
    }
    try {
      buildMundoNovoEsignVendorPartyInputs({ project: loaded.project });
      const legalBlock = assertMundoNovoIntervenientReady({
        company: loaded.company,
      });
      if (legalBlock) {
        throw new SaleContractSignatureError(legalBlock, 'validation');
      }
    } catch (err) {
      if (err instanceof SaleContractSignatureError) throw err;
      const message = err instanceof Error ? err.message : String(err);
      throw new SaleContractSignatureError(message, 'validation');
    }
  }
}

/**
 * Valida cônjuge (se aplicável) e cria parties após insert do processo.
 */
export async function createSignaturePartiesAfterSend(
  supabaseAdmin: SupabaseClient,
  params: {
    signature: SignatureProcessRow;
    contractRow: Record<string, unknown>;
    buyerToken: string;
    expiresAt: string;
  },
): Promise<SendPartiesResult> {
  const loaded = await loadSaleAndCompanyForSignature(
    supabaseAdmin,
    params.contractRow,
  );
  const { sale, company, customer, rawContractModel, companyLoadError, saleLoadError, project } =
    loaded;

  const storedHtml = readStoredContractHtml(params.contractRow) || '';
  const htmlLooksRecanto = contractHtmlLooksLikeRecanto(storedHtml);
  const contractModel = resolveEffectiveSaleContractModel(
    loaded.contractModel,
    storedHtml,
  );

  const spouseNamePresent = Boolean(
    sale && String(sale.sale_spouse_name || '').trim(),
  );
  const spouseCpfPresent = Boolean(
    sale && String(sale.sale_spouse_cpf || '').trim(),
  );
  const spousePhonePresent = Boolean(
    sale && String(sale.sale_spouse_phone || '').trim(),
  );
  const spouseEmailPresent = Boolean(
    sale && String(sale.sale_spouse_email || '').trim(),
  );
  const hasSpouse = hasRecantoSpouse(sale);
  const htmlHasSpouseSlot = contractHtmlHasSpouseAnuenteSlot(storedHtml);

  const buyerIsLegalEntity = isBuyerLegalEntity({
    ...(customer || {}),
    person_type: sale?.buyer_person_type || customer?.person_type,
    cpf_cnpj: customer?.cpf_cnpj || customer?.cpf || customer?.document,
  });
  const designatedLegalRepresentatives = buyerIsLegalEntity
    ? representativesDesignatedToSign(
        readBuyerRepresentatives(sale, customer),
        readBuyerSignatureMode(sale, customer),
      )
    : [];
  if (buyerIsLegalEntity && designatedLegalRepresentatives.length === 0) {
    throw new SaleContractSignatureError(
      'Cadastre o representante legal autorizado a assinar antes de enviar o contrato.',
      'validation',
    );
  }

  const spouseRequired = buyerIsLegalEntity
    ? false
    : shouldCreateSpouseSignatureParty({
    contractModel,
    sale,
    contractHtml: storedHtml,
  });
  const spouseCheck = assertSpouseReadyForSignatureSend({
    contractModel,
    sale,
    contractHtml: storedHtml,
  });

  const partiesRequested = ['BUYER'];
  if (spouseRequired) partiesRequested.push('SPOUSE');
  // Contagem real de VENDOR preenchida após buildAraguaiaEsignVendorPartyInputs.

  console.log('[signature-parties] spouse_gate', {
    contractId: String(params.signature.contract_id || '').slice(0, 8),
    saleId: sale?.id ? String(sale.id).slice(0, 8) : null,
    companyId: company?.id ? String(company.id).slice(0, 8) : null,
    rawContractModel: rawContractModel
      ? String(rawContractModel).slice(0, 40)
      : null,
    normalizedContractModel: loaded.contractModel,
    effectiveContractModel: contractModel,
    isRecantoPrimavera: contractModel === 'RECANTO_PRIMAVERA',
    htmlLooksRecanto,
    saleSpouseNamePresent: spouseNamePresent,
    saleSpouseCpfPresent: spouseCpfPresent,
    saleSpousePhonePresent: spousePhonePresent,
    saleSpouseEmailPresent: spouseEmailPresent,
    hasRecantoSpouse: hasSpouse,
    htmlHasSpouseSlot,
    requiresSpouseSignature: spouseRequired,
    partiesRequested,
    companyLoadError: companyLoadError || null,
    saleLoadError: saleLoadError || null,
    spouseCheckOk: spouseCheck.ok,
    spouseSkipped: 'skipped' in spouseCheck,
  });

  if (!spouseCheck.ok) {
    throw new SaleContractSignatureError(spouseCheck.message, 'validation');
  }

  const spouseData =
    spouseRequired && spouseCheck.ok && !('skipped' in spouseCheck)
      ? spouseCheck
      : null;

  if (spouseRequired && !spouseData) {
    throw new SaleContractSignatureError(
      SPOUSE_SIGNATURE_INCOMPLETE_MESSAGE,
      'validation',
    );
  }

  const araguaiaEsign = isAraguaiaSaleContractModel(contractModel);
  const araguaiaEsignV2 = shouldEnableAraguaiaEsignV2({
    companyId: company?.id ? String(company.id) : null,
    contractModel,
  });
  const araguaiaVendorMode = araguaiaEsignV2 ? 'v2' : 'legacy';

  const mundoNovoCompanyId = String(
    params.contractRow.company_id ||
      params.contractRow.tenant_id ||
      company?.id ||
      params.signature.tenant_id ||
      '',
  );
  const mundoNovoEsign = isMundoNovoSaleContractModel(contractModel);
  const mundoNovoEsignEnabled = shouldEnableMundoNovoEsign({
    companyId: mundoNovoCompanyId,
    contractModel,
  });
  const estrelaEsign = isEstrelaDoSulSaleContractModel(contractModel);

  const seller = company
    ? normalizeSellerFromCompany(company)
    : { representative: '', representativeCpf: '', email: '', phone: '' };

  if (mundoNovoEsign && !mundoNovoEsignEnabled) {
    throw new SaleContractSignatureError(
      MUNDO_NOVO_ESIGN_DISABLED_MESSAGE,
      'validation',
    );
  }

  if (araguaiaEsignV2) {
    const legalBlock = assertAraguaiaEsignV2LegalRepresentativeReady({
      company,
    });
    if (legalBlock) {
      throw new SaleContractSignatureError(legalBlock, 'validation');
    }
  }

  const araguaiaVendors = araguaiaEsign
    ? buildAraguaiaEsignVendorPartyInputs({
        company,
        project: araguaiaEsignV2 ? null : project,
        companyId: company?.id ? String(company.id) : null,
        contractModel,
        mode: araguaiaVendorMode,
      })
    : null;

  let mundoNovoVendors: ReturnType<
    typeof buildMundoNovoEsignVendorPartyInputs
  > | null = null;
  if (mundoNovoEsign && mundoNovoEsignEnabled) {
    try {
      mundoNovoVendors = buildMundoNovoEsignVendorPartyInputs({ project });
      const legalBlock = assertMundoNovoIntervenientReady({ company });
      if (legalBlock) {
        throw new SaleContractSignatureError(legalBlock, 'validation');
      }
    } catch (err) {
      if (err instanceof SaleContractSignatureError) throw err;
      const message = err instanceof Error ? err.message : String(err);
      throw new SaleContractSignatureError(message, 'validation');
    }
  }

  const estrelaVendors = estrelaEsign
    ? buildEstrelaDoSulEsignVendorPartyInputs({ company, project, sale })
    : null;

  if (araguaiaEsign) {
    partiesRequested.length = 1; // BUYER
    if (spouseRequired) partiesRequested.push('SPOUSE');
    for (let i = 0; i < (araguaiaVendors?.length || 0); i++) {
      partiesRequested.push('VENDOR');
    }
  }

  if (mundoNovoEsign) {
    partiesRequested.length = 1; // BUYER — Mundo Novo nunca cria SPOUSE
    for (let i = 0; i < (mundoNovoVendors?.length || 0); i++) {
      partiesRequested.push('VENDOR');
    }
    partiesRequested.push('INTERVENIENT', 'WITNESS_1', 'WITNESS_2');
  }

  if (estrelaEsign) {
    partiesRequested.length = 1;
    if (spouseRequired) partiesRequested.push('SPOUSE');
    for (let i = 0; i < (estrelaVendors?.length || 0); i++) {
      partiesRequested.push('VENDOR');
    }
  }

  console.log('[signature-parties] araguaia_esign_gate', {
    contractId: String(params.signature.contract_id || '').slice(0, 8),
    araguaiaEsign,
    araguaiaEsignV2,
    effectiveContractModel: contractModel,
    loadedContractModel: loaded.contractModel,
    projectName: String(loaded.project?.name || '').slice(0, 40),
    vendorPayloadCount: araguaiaVendors?.length ?? 0,
    vendorPayload: araguaiaVendors?.map((v) => ({
      name: v.name,
      cpf: v.cpf,
      phone: v.phone,
      email: v.email,
    })),
  });

  console.log('[signature-parties] mundo_novo_esign_gate', {
    contractId: String(params.signature.contract_id || '').slice(0, 8),
    mundoNovoEsign,
    mundoNovoEsignEnabled,
    effectiveContractModel: contractModel,
    vendorPayloadCount: mundoNovoVendors?.length ?? 0,
    vendorPayload: mundoNovoVendors?.map((v) => ({
      name: v.name,
      cpf: v.cpf,
      phone: v.phone,
      email: v.email,
    })),
  });

  if (araguaiaEsign && (!araguaiaVendors || araguaiaVendors.length < 1)) {
    throw new SaleContractSignatureError(
      araguaiaEsignV2
        ? ARAGUAIA_MISSING_LEGAL_REPRESENTATIVE_MESSAGE
        : 'ARAGUAIA: configure o Representante Legal da empresa (Configurações) ou os promitentes do empreendimento.',
      'validation',
    );
  }

  const buyerName =
    String(customer?.name || '').trim() ||
    String(params.contractRow.signed_by_name || '').trim() ||
    null;
  const buyerCpf =
    buyerDocumentDigits(customer) ||
    onlyDigits(String(customer?.cpf_cnpj || customer?.document || customer?.cpf || ''));
  const buyerPhone =
    pickCustomerPhoneForSignature(customer) || null;
  const buyerEmail =
    String(customer?.email || customer?.contact_email || '').trim() || null;

  const companyId = String(
    params.contractRow.company_id ||
      params.contractRow.tenant_id ||
      company?.id ||
      params.signature.tenant_id,
  );

  try {
    const created = await createPartiesForSignatureProcess(supabaseAdmin, {
      companyId,
      contractSignatureId: params.signature.id,
      contractId: params.signature.contract_id,
      saleId: params.contractRow.sale_id
        ? String(params.contractRow.sale_id)
        : null,
      buyer: {
        name: buyerName,
        cpf: buyerCpf || null,
        phone: buyerPhone,
        email: buyerEmail,
        token: params.buyerToken,
        withPublicToken: buyerIsLegalEntity ? false : undefined,
      },
      legalRepresentatives: designatedLegalRepresentatives.map((rep, index) => ({
        name: rep.full_name,
        cpf: rep.cpf,
        phone: rep.phone || null,
        email: rep.email || null,
        existingToken: index === 0 ? params.buyerToken : null,
      })),
      spouse:
        mundoNovoEsign
          ? null
          : spouseData
        ? {
            name: spouseData.name,
            cpf: spouseData.cpf,
            phone: spouseData.phone || null,
            email: spouseData.email || null,
          }
        : null,
      vendor: araguaiaVendors || mundoNovoVendors || estrelaVendors
        ? null
        : {
            name:
              seller.representative !== 'Não informado'
                ? seller.representative
                : null,
            cpf: seller.representativeCpf || null,
            email: seller.email !== 'Não informado' ? seller.email : null,
          },
      vendors: araguaiaVendors
        ? araguaiaVendors.map((v) => ({
            name: v.name,
            cpf: v.cpf,
            phone: v.phone,
            email: v.email,
            withPublicToken: true,
          }))
        : mundoNovoVendors
        ? mundoNovoVendors.map((v) => ({
            name: v.name,
            cpf: v.cpf,
            phone: v.phone,
            email: v.email,
            withPublicToken: true,
          }))
        : estrelaVendors
        ? toEstrelaDoSulVendorPartyCreateInputs(estrelaVendors)
        : null,
      // Persistência remota: schema V2 + env + ARAGUAIA + allowlist company_id.
      intervenient:
        mundoNovoEsign &&
        shouldPersistMundoNovoIntervenientParty({
          companyId,
          contractModel,
        })
          ? (() => {
              const i = buildMundoNovoIntervenientPartyInput({ company });
              return {
                name: i.name,
                cnpj: i.cnpj,
                phone: i.phone,
                email: i.email,
                signatureData: i.signatureData,
              };
            })()
          : araguaiaEsign &&
              shouldPersistAraguaiaIntervenientParty({
                companyId,
                contractModel,
              })
            ? (() => {
                const i = buildAraguaiaIntervenientPartyInput({
                  company,
                  mode: araguaiaVendorMode,
                });
                return {
                  name: i.name,
                  cnpj: i.cnpj,
                  phone: i.phone,
                  email: i.email,
                  signatureData: i.signatureData,
                };
              })()
            : null,
      witnesses:
        mundoNovoEsign &&
        shouldPersistMundoNovoWitnessParties({
          companyId,
          contractModel,
        })
          ? buildMundoNovoWitnessPartyInputs().map((w) => ({
              role: w.role,
              name: w.name,
              cpf: w.cpf,
              phone: w.phone,
              email: w.email,
              withPublicToken: true,
            }))
          : araguaiaEsign &&
              shouldPersistAraguaiaWitnessParties({
                companyId,
                contractModel,
              })
            ? buildAraguaiaWitnessPartyInputs().map((w) => ({
                role: w.role,
                name: w.name,
                cpf: w.cpf,
                phone: w.phone,
                email: w.email,
                withPublicToken: true,
              }))
            : null,
      expiresAt: params.expiresAt,
    });

    // Confirmar no banco — nunca devolver sucesso bilateral se SPOUSE era obrigatório.
    const persisted = await listSignatureParties(
      supabaseAdmin,
      params.signature.id,
    );
    const createdRoles = persisted.map((p) => String(p.role).toUpperCase());
    if (spouseRequired && !createdRoles.includes('SPOUSE')) {
      throw new SaleContractSignatureError(
        SPOUSE_PARTY_NOT_CREATED_MESSAGE,
        'validation',
      );
    }
    if (araguaiaEsign) {
      const vendorParties = persisted.filter(
        (p) => String(p.role).toUpperCase() === 'VENDOR',
      );
      const vendorCount = vendorParties.length;
      const vendorCpfs = vendorParties
        .map((p) => onlyDigits(p.signer_cpf || ''))
        .filter(Boolean)
        .sort();
      const expectedCpfs = (araguaiaVendors || [])
        .map((v) => onlyDigits(v.cpf || ''))
        .filter(Boolean)
        .sort();
      console.log('[signature-parties] araguaia_vendors_persisted', {
        contractSignatureId: String(params.signature.id).slice(0, 8),
        vendorCount,
        vendorCpfs,
        expectedCpfs,
        names: vendorParties.map((p) => p.signer_name),
        partyIds: vendorParties.map((p) => p.id),
      });
      if (vendorCount !== expectedCpfs.length || vendorCount < 1) {
        throw new SaleContractSignatureError(
          `ARAGUAIA exige ${expectedCpfs.length} VENDOR persistido(s) (recebido ${vendorCount}). Reenvie após correção.`,
          'validation',
        );
      }
      const missingCpf = expectedCpfs.filter((cpf) => !vendorCpfs.includes(cpf));
      if (missingCpf.length > 0) {
        throw new SaleContractSignatureError(
          `ARAGUAIA: CPFs de VENDOR incompletos (faltando ${missingCpf.join(', ')}).`,
          'validation',
        );
      }
      // V1: R R nunca é party eletrônica.
      // V2 (gate ON + ARAGUAIA + allowlist): INTERVENIENT com nome R R é esperado.
      const disallowedRr = findDisallowedAraguaiaRrSignatureParty({
        parties: persisted,
        companyId,
        contractModel,
      });
      if (disallowedRr) {
        throw new SaleContractSignatureError(
          ARAGUAIA_RR_NOT_SIGNATURE_PARTY_MESSAGE,
          'validation',
        );
      }
    }
    if (mundoNovoEsign) {
      const vendorParties = persisted.filter(
        (p) => String(p.role).toUpperCase() === 'VENDOR',
      );
      const expectedCpfs = (mundoNovoVendors || [])
        .map((v) => onlyDigits(v.cpf || ''))
        .filter(Boolean)
        .sort();
      const vendorCpfs = vendorParties
        .map((p) => onlyDigits(p.signer_cpf || ''))
        .filter(Boolean)
        .sort();
      const createdRoles = persisted.map((p) => String(p.role).toUpperCase());
      console.log('[signature-parties] mundo_novo_vendors_persisted', {
        contractSignatureId: String(params.signature.id).slice(0, 8),
        vendorCount: vendorParties.length,
        vendorCpfs,
        expectedCpfs,
        names: vendorParties.map((p) => p.signer_name),
        roles: createdRoles,
      });
      if (vendorParties.length !== expectedCpfs.length || vendorParties.length < 2) {
        throw new SaleContractSignatureError(
          `Mundo Novo exige ${expectedCpfs.length || 2} VENDOR persistido(s) (recebido ${vendorParties.length}). Reenvie após correção.`,
          'validation',
        );
      }
      const missingCpf = expectedCpfs.filter((cpf) => !vendorCpfs.includes(cpf));
      if (missingCpf.length > 0) {
        throw new SaleContractSignatureError(
          `Mundo Novo: CPFs de VENDOR incompletos (faltando ${missingCpf.join(', ')}).`,
          'validation',
        );
      }
      const danielVendor = findDisallowedMundoNovoDanielVendor(persisted);
      if (danielVendor) {
        throw new SaleContractSignatureError(
          MUNDO_NOVO_DANIEL_VENDOR_FORBIDDEN_MESSAGE,
          'validation',
        );
      }
      if (createdRoles.includes('SPOUSE')) {
        throw new SaleContractSignatureError(
          'Mundo Novo não cria party SPOUSE nesta fase.',
          'validation',
        );
      }
      if (!createdRoles.includes('INTERVENIENT')) {
        throw new SaleContractSignatureError(
          'Mundo Novo exige a party INTERVENIENT (R R NEGÓCIOS & SERVIÇOS LTDA).',
          'validation',
        );
      }
      if (
        !createdRoles.includes('WITNESS_1') ||
        !createdRoles.includes('WITNESS_2')
      ) {
        throw new SaleContractSignatureError(
          'Mundo Novo exige WITNESS_1 e WITNESS_2 com link público.',
          'validation',
        );
      }
    }

    await logSignatureEvent(supabaseAdmin, {
      signatureToken: params.buyerToken,
      signatureSource: 'SALE',
      signatureRecordId: params.signature.id,
      eventType: 'BUYER_LINK_CREATED',
      personName: buyerName,
      eventDescription: 'Link individual do comprador criado.',
      metadata: {
        role: 'BUYER',
        tokenPreview: maskSignatureTokenForLog(params.buyerToken),
      },
    });

    if (created.spouseToken) {
      await logSignatureEvent(supabaseAdmin, {
        signatureToken: created.spouseToken,
        signatureSource: 'SALE',
        signatureRecordId: params.signature.id,
        eventType: 'SPOUSE_LINK_CREATED',
        personName: spouseData?.name,
        eventDescription: 'Link individual do cônjuge anuente criado.',
        metadata: {
          role: 'SPOUSE',
          tokenPreview: maskSignatureTokenForLog(created.spouseToken),
        },
      });
    }

    console.log('[signature-parties] parties_created', {
      contractId: String(params.signature.contract_id || '').slice(0, 8),
      roles: createdRoles,
      partyCount: persisted.length,
    });

    return {
      parties: persisted.length > 0 ? persisted : created.parties,
      spouseSignUrl: created.spouseSignUrl,
      spouseRequired,
    };
  } catch (err) {
    if (err instanceof SaleContractSignatureError) throw err;
    const message = err instanceof Error ? err.message : String(err);
    // Só cair no legado se a TABELA não existir. Nunca engolir falha de SPOUSE.
    if (
      /relation ["']?contract_signature_parties["']? does not exist/i.test(
        message,
      )
    ) {
      console.warn(
        '[signature-parties] tabela ausente — fluxo legado sem parties',
      );
      return { parties: [], spouseSignUrl: null, spouseRequired: false };
    }
    throw err;
  }
}

export async function syncAggregateSignatureStatus(
  supabaseAdmin: SupabaseClient,
  signature: SignatureProcessRow,
  parties?: ContractSignaturePartyRow[],
): Promise<{
  aggregate: SaleSignatureStatus | null;
  signature: SignatureProcessRow;
  parties: ContractSignaturePartyRow[];
}> {
  const list =
    parties || (await listSignatureParties(supabaseAdmin, signature.id));
  const aggregate = computeAggregateSaleSignatureStatus(
    toPartyStatusSnapshots(list),
  );

  if (!aggregate) {
    return { aggregate: null, signature, parties: list };
  }

  const now = new Date().toISOString();
  const buyer = list.find((p) => p.role === 'BUYER');
  const vendors = list.filter(
    (p) => String(p.role).toUpperCase() === 'VENDOR',
  );
  const patch: Record<string, unknown> = {
    signature_status: aggregate,
    updated_at: now,
  };

  const legalEntityEvidence = buyerProcessEvidenceFromLegalRepresentatives(list);
  if (buyer?.signed_at && buyer.status === 'SIGNED') {
    patch.signer_name = buyer.signer_name;
    patch.signer_document = buyer.signer_cpf;
    patch.signer_email = buyer.signer_email;
    patch.signer_phone = buyer.signer_phone;
    patch.signed_at = buyer.signed_at;
    patch.signature_hash = buyer.signature_hash;
    patch.ip_address = buyer.ip_address;
    patch.user_agent = buyer.user_agent;
  } else if (legalEntityEvidence) {
    patch.signer_name = legalEntityEvidence.signerName;
    patch.signer_document = legalEntityEvidence.signerDocument;
    patch.signed_at = legalEntityEvidence.signedAt;
  }

  if (buyer?.viewed_at) {
    patch.viewed_at = buyer.viewed_at;
  }

  if (aggregate === 'SIGNED') {
    const lastVendor = [...vendors]
      .filter((p) => String(p.status).toUpperCase() === 'SIGNED')
      .sort((a, b) =>
        String(a.signed_at || '').localeCompare(String(b.signed_at || '')),
      )
      .at(-1);
    if (lastVendor) {
      patch.vendor_signer_name = lastVendor.signer_name;
      patch.vendor_signer_document = lastVendor.signer_cpf;
      patch.vendor_signer_email = lastVendor.signer_email;
      patch.vendor_signed_at = lastVendor.signed_at;
      patch.vendor_signature_hash = lastVendor.signature_hash;
      patch.vendor_ip_address = lastVendor.ip_address;
      patch.vendor_user_agent = lastVendor.user_agent;
      patch.certificate_status = 'VALIDADO';
    }
  }

  const { data } = await supabaseAdmin
    .from('contract_signatures')
    .update(patch)
    .eq('id', signature.id)
    .select('*')
    .single();

  const updated = (data as SignatureProcessRow) || {
    ...signature,
    ...patch,
  };

  if (isTerminationSaleSignature(signature) || isTerminationSaleSignature(updated)) {
    return { aggregate, signature: updated, parties: list };
  }

  // Espelho do processo no contrato. `contracts` não tem updated_at; o status contratual
  // (`assinado`) só muda na conclusão documental — nunca aqui, para não reativar versão
  // substituída/cancelada nem marcar assinado sem documento definitivo armazenado.
  const contractPatch: Record<string, unknown> = {
    signature_status: aggregate,
  };

  if (aggregate === 'CLIENT_SIGNED' || aggregate === 'SIGNED') {
    if (buyer?.signed_at) {
      contractPatch.signed_at = buyer.signed_at;
      contractPatch.signed_by_name = buyer.signer_name;
      contractPatch.signed_by_cpf = buyer.signer_cpf;
    } else if (legalEntityEvidence) {
      contractPatch.signed_at = legalEntityEvidence.signedAt;
      contractPatch.signed_by_name = legalEntityEvidence.signerName;
      contractPatch.signed_by_cpf = legalEntityEvidence.signerDocument;
    }
  }

  const { error: mirrorErr } = await supabaseAdmin
    .from('contracts')
    .update(contractPatch)
    .eq('id', signature.contract_id);
  if (mirrorErr) {
    console.error('[SALE_CONTRACT_SIGN] aggregate_mirror_failed', {
      contractId: String(signature.contract_id || '').slice(0, 8),
      aggregate,
      message: mirrorErr.message,
    });
  }

  return { aggregate, signature: updated, parties: list };
}

export type ResolvedPublicSignContext =
  | {
      mode: 'party';
      party: ContractSignaturePartyRow;
      signature: SignatureProcessRow;
      parties: ContractSignaturePartyRow[];
    }
  | {
      mode: 'legacy';
      signature: SignatureProcessRow;
      parties: ContractSignaturePartyRow[];
    };

export async function resolvePublicSignContext(
  supabaseAdmin: SupabaseClient,
  token: string,
  signature: SignatureProcessRow,
): Promise<ResolvedPublicSignContext> {
  const party = await getPartyByPublicToken(supabaseAdmin, token);
  const parties = await listSignatureParties(supabaseAdmin, signature.id);

  if (party && party.contract_signature_id === signature.id) {
    return { mode: 'party', party, signature, parties };
  }

  return { mode: 'legacy', signature, parties };
}

export async function markPartyOrLegacyViewed(
  supabaseAdmin: SupabaseClient,
  token: string,
  signature: SignatureProcessRow,
  meta: { ipAddress?: string | null; userAgent?: string | null },
): Promise<{
  signature: SignatureProcessRow;
  party: ContractSignaturePartyRow | null;
  role: string | null;
}> {
  const ctx = await resolvePublicSignContext(supabaseAdmin, token, signature);

  if (ctx.mode === 'party') {
    const party = await markPartyViewed(supabaseAdmin, ctx.party, meta);
    const synced = await syncAggregateSignatureStatus(
      supabaseAdmin,
      signature,
      ctx.parties.map((p) => (p.id === party.id ? party : p)),
    );

    const eventType: SignatureEventType =
      party.role === 'SPOUSE' ? 'SPOUSE_VIEWED' : 'BUYER_VIEWED';

    await logSignatureEvent(supabaseAdmin, {
      signatureToken: token,
      signatureSource: 'SALE',
      signatureRecordId: signature.id,
      eventType,
      personName: party.signer_name,
      ipAddress: meta.ipAddress || undefined,
      userAgent: meta.userAgent || undefined,
      eventDescription: `${saleSignaturePartyRoleLabel(party.role)} visualizou o contrato.`,
      metadata: {
        role: party.role,
        partyId: party.id,
        tokenPreview: maskSignatureTokenForLog(token),
      },
    });

    return {
      signature: synced.signature,
      party,
      role: party.role,
    };
  }

  return { signature, party: null, role: null };
}

export async function signPartyElectronically(
  supabaseAdmin: SupabaseClient,
  token: string,
  signature: SignatureProcessRow,
  input: {
    signerName: string;
    signerDocument: string;
    signerEmail: string;
    signerPhone?: string | null;
    ipAddress?: string | null;
    userAgent?: string | null;
  },
): Promise<{
  signature: SignatureProcessRow;
  party: ContractSignaturePartyRow;
  aggregate: SaleSignatureStatus | null;
  awaitingVendor: boolean;
  awaitingOtherBuyers: boolean;
}> {
  const party = await getPartyByPublicToken(supabaseAdmin, token);
  if (!party || party.contract_signature_id !== signature.id) {
    throw new SaleContractSignatureError('Link de assinatura inválido.');
  }

  const partyRoleKey = String(party.role).toUpperCase();
  const isWitness = isAraguaiaWitnessPartyRole(partyRoleKey);

  if (
    party.role !== 'BUYER' &&
    party.role !== 'SPOUSE' &&
    party.role !== 'VENDOR' &&
    party.role !== 'LEGAL_REPRESENTATIVE' &&
    !isWitness
  ) {
    throw new SaleContractSignatureError(
      'Este link não é válido para assinatura pública.',
    );
  }

  if (partyRoleKey === 'VENDOR') {
    const partiesForGuard = await listSignatureParties(
      supabaseAdmin,
      signature.id,
    );
    const { data: contractRow } = await supabaseAdmin
      .from('contracts')
      .select('contract_model, sale_contract_model, company_id, tenant_id')
      .eq('id', signature.contract_id)
      .maybeSingle();
    const tenantId = String(
      (contractRow as Record<string, unknown> | null)?.company_id ||
        (contractRow as Record<string, unknown> | null)?.tenant_id ||
        signature.tenant_id ||
        '',
    );
    let company: Record<string, unknown> | null = null;
    if (tenantId) {
      const { data: companyRow } = await supabaseAdmin
        .from('companies')
        .select('*')
        .eq('id', tenantId)
        .maybeSingle();
      company = (companyRow as Record<string, unknown>) || null;
    }
    const contractModel = String(
      (contractRow as Record<string, unknown> | null)?.sale_contract_model ||
        (contractRow as Record<string, unknown> | null)?.contract_model ||
        company?.contract_model ||
        '',
    );
    if (
      isEstrelaInternalCompanyVendorParty(party, partiesForGuard, {
        contractModel,
        company,
      })
    ) {
      throw new SaleContractSignatureError(
        'Este link não é válido para assinatura pública.',
      );
    }
  }

  const partyStatus = String(party.status).toUpperCase();
  if (partyStatus === 'SIGNED') {
    throw new SaleContractSignatureError(
      'Você já assinou este contrato com este link.',
    );
  }
  if (['CANCELLED', 'EXPIRED', 'ERROR'].includes(partyStatus)) {
    throw new SaleContractSignatureError(
      'O link de assinatura não está mais disponível.',
    );
  }
  if (!canPublicSaleSign(partyStatus === 'VIEWED' ? 'VIEWED' : 'PENDING')) {
    throw new SaleContractSignatureError(
      'O link de assinatura não está disponível para assinatura.',
    );
  }

  if (party.expires_at && isSignatureExpired(party.expires_at)) {
    await supabaseAdmin
      .from('contract_signature_parties')
      .update({
        status: 'EXPIRED',
        updated_at: new Date().toISOString(),
      })
      .eq('id', party.id);
    throw new SaleContractSignatureError('O link de assinatura expirou.');
  }

  let signerName = String(input.signerName || '').trim();
  let signerDocument = onlyDigits(input.signerDocument);
  let resolvedSignerEmail: string | null = null;
  let resolvedPhone: string | null = String(party.signer_phone || '').trim() || null;

  if (isWitness) {
    const validated = validateAraguaiaWitnessIdentity({
      name: input.signerName,
      cpf: input.signerDocument,
      phone: input.signerPhone,
      email: input.signerEmail,
    });
    if (!validated.ok) {
      throw new SaleContractSignatureError(validated.reason);
    }
    signerName = validated.value.name;
    signerDocument = validated.value.cpf;
    resolvedSignerEmail = validated.value.email;
    resolvedPhone = validated.value.phone;
  } else {
    const signerEmailRaw = normalizeSignerEmail(input.signerEmail);
    const hasEmail = isValidSignerEmail(signerEmailRaw);
    const partyPhone = String(party.signer_phone || '').trim();
    const lockedVendorEmail = resolveAraguaiaVendorSignerEmail({
      cpf: party.signer_cpf || signerDocument,
      submittedEmail: hasEmail ? signerEmailRaw : null,
    });
    resolvedSignerEmail =
      lockedVendorEmail !== undefined
        ? lockedVendorEmail
        : hasEmail
          ? signerEmailRaw
          : party.role === 'VENDOR'
            ? null
            : party.signer_email || null;
    const resolvedHasEmail = isValidSignerEmail(
      String(resolvedSignerEmail || ''),
    );

    if (
      party.role === 'LEGAL_REPRESENTATIVE' &&
      !isValidCpfCheckDigits(signerDocument)
    ) {
      throw new SaleContractSignatureError(
        'Informe o CPF válido do representante legal para assinar.',
      );
    }

    if (!signerName || signerDocument.length < 11) {
      throw new SaleContractSignatureError(
        'Informe nome completo e CPF válidos para assinar.',
      );
    }

    if (!resolvedHasEmail && !partyPhone) {
      throw new SaleContractSignatureError(
        'Informe um e-mail válido para assinar.',
      );
    }

    if (
      party.signer_cpf &&
      onlyDigits(party.signer_cpf) &&
      onlyDigits(party.signer_cpf) !== signerDocument
    ) {
      throw new SaleContractSignatureError(
        `O CPF informado não corresponde ao ${saleSignaturePartyRoleLabel(party.role).toLowerCase()} deste link.`,
      );
    }
  }

  const resolvedHasEmail = isValidSignerEmail(
    String(resolvedSignerEmail || ''),
  );

  const { data: contract, error: contractErr } = await supabaseAdmin
    .from('contracts')
    .select(['id', 'contract_number', 'status', 'tenant_id', 'company_id', ...CONTRACT_HTML_READ_COLUMNS].join(', '))
    .eq('id', signature.contract_id)
    .single();

  if (contractErr || !contract) {
    throw new SaleContractSignatureError('Contrato não encontrado.');
  }

  const contractRow = contract as unknown as Record<string, unknown>;
  const contractStatus = String(contractRow.status || '').toLowerCase();
  await assertOriginalContractAllowsElectronicSignature(
    supabaseAdmin,
    signature,
    contractStatus,
  );
  const signatureDocType = {
    signed_document_type:
      (signature as unknown as { signed_document_type?: string | null }).signed_document_type ?? null,
  };
  assertContractVersionAcceptsSignature(contractStatus, signatureDocType);
  const frozenDocument = isTerminationSaleSignature(signatureDocType)
    ? null
    : await assertSignatureContentUnchanged(supabaseAdmin, {
        signatureId: String(signature.id),
        currentHtml: readStoredContractHtml(contractRow),
      });

  const signedAt = new Date().toISOString();
  const hashPayload = buildSignatureHashPayload({
    contractId: String(contractRow.id),
    contractNumber: String(contractRow.contract_number || ''),
    signerName,
    signerDocument,
    signerEmail: resolvedHasEmail ? String(resolvedSignerEmail) : '',
    signedAt,
    ipAddress: input.ipAddress || '',
    party: 'CLIENT',
    documentSha256: frozenDocument?.html_sha256 || null,
  });
  const signatureHash = await computeSignatureHash(
    `${party.role}|${hashPayload}`,
  );

  const ua = parseUserAgent(input.userAgent);
  const geo = await resolveIpGeoApprox(input.ipAddress);
  const signedParty = await markPartySigned(supabaseAdmin, party.id, {
    signerName,
    signerCpf: signerDocument,
    signerEmail: resolvedHasEmail ? String(resolvedSignerEmail) : null,
    signerPhone: resolvedPhone,
    signatureHash,
    ipAddress: input.ipAddress,
    userAgent: input.userAgent,
    signedAt,
    signatureData: {
      role: party.role,
      partyId: party.id,
      browser: ua.browser,
      os: ua.os,
      device: ua.device,
      approx_location: formatApproxLocation(geo),
      ...(frozenDocument
        ? { document_id: frozenDocument.id, document_sha256: frozenDocument.html_sha256 }
        : {}),
    },
  });

  const parties = await listSignatureParties(supabaseAdmin, signature.id);
  const synced = await syncAggregateSignatureStatus(
    supabaseAdmin,
    signature,
    parties,
  );

  const eventType: SignatureEventType =
    party.role === 'SPOUSE'
      ? 'SPOUSE_SIGNED'
      : party.role === 'VENDOR'
        ? 'VENDOR_SIGNED'
        : isWitness
          ? 'CLIENT_SIGNED'
          : 'BUYER_SIGNED';

  await logSignatureEvent(supabaseAdmin, {
    signatureToken: token,
    signatureSource: 'SALE',
    signatureRecordId: signature.id,
    eventType,
    personName: signerName,
    personEmail: resolvedHasEmail ? String(resolvedSignerEmail) : undefined,
    personPhone: resolvedPhone || undefined,
    ipAddress: input.ipAddress || undefined,
    userAgent: input.userAgent || undefined,
    eventDescription: `Assinatura eletrônica do ${saleSignaturePartyRoleLabel(party.role).toLowerCase()}.`,
    occurredAt: signedAt,
    metadata: {
      role: party.role,
      partyId: party.id,
      aggregate: synced.aggregate,
      tokenPreview: maskSignatureTokenForLog(token),
    },
  });

  const aggregate = synced.aggregate;
  return {
    signature: synced.signature,
    party: signedParty,
    aggregate,
    awaitingVendor: aggregate === 'CLIENT_SIGNED',
    awaitingOtherBuyers: aggregate === 'PARTIALLY_SIGNED',
  };
}

/**
 * Preenche nome, CNPJ e data do processo quando os representantes já assinaram
 * e a party BUYER permanece pendente. Não marca BUYER nem conclui o contrato.
 */
export async function ensureLegalEntityBuyerProcessEvidence(
  supabaseAdmin: SupabaseClient,
  signature: SignatureProcessRow,
  parties: ContractSignaturePartyRow[],
): Promise<SignatureProcessRow> {
  if (
    String(signature.signed_at || '').trim() &&
    String(signature.signer_name || '').trim()
  ) {
    return signature;
  }

  let evidence = buyerProcessEvidenceFromLegalRepresentatives(parties);
  if (!evidence) {
    const buyer = parties.find((p) => String(p.role).toUpperCase() === 'BUYER');
    const { data: contract } = await supabaseAdmin
      .from('contracts')
      .select('customer_id, signed_by_name')
      .eq('id', signature.contract_id)
      .maybeSingle();
    const customerId = String(contract?.customer_id || '').trim();
    const customer = customerId
      ? await loadCustomerForSignature(supabaseAdmin, customerId)
      : null;
    const fallbackDocument = buyerDocumentDigits(customer);
    const fallbackName =
      String(buyer?.signer_name || '').trim() ||
      String(customer?.name || '').trim() ||
      String(contract?.signed_by_name || '').trim();
    evidence = buyerProcessEvidenceFromLegalRepresentatives(parties, {
      signerName: fallbackName,
      signerDocument: fallbackDocument,
    });
    const reps = parties.filter(
      (p) => String(p.role).toUpperCase() === 'LEGAL_REPRESENTATIVE',
    );
    console.warn('[vendor-sign] buyer_evidence', {
      signatureId: String(signature.id || '').slice(0, 8),
      stage: evidence ? 'recovered_from_customer' : 'buyer_evidence_missing',
      role: 'LEGAL_REPRESENTATIVE',
      repCount: reps.length,
      repsSigned: reps.filter(
        (p) => String(p.status).toUpperCase() === 'SIGNED',
      ).length,
      buyerDocLength: onlyDigits(String(buyer?.signer_cpf || '')).length,
      customerDocLength: fallbackDocument.length,
      buyerNamePresent: Boolean(fallbackName),
    });
  }
  if (!evidence) return signature;

  const buyerParty = parties.find((p) => String(p.role).toUpperCase() === 'BUYER');
  if (
    buyerParty &&
    String(buyerParty.status || '').toUpperCase() !== 'SIGNED' &&
    onlyDigits(String(buyerParty.signer_cpf || '')).length !== 14
  ) {
    await supabaseAdmin
      .from('contract_signature_parties')
      .update({
        signer_name: buyerParty.signer_name || evidence.signerName,
        signer_cpf: evidence.signerDocument,
        updated_at: new Date().toISOString(),
      })
      .eq('id', buyerParty.id)
      .neq('status', 'SIGNED');
  }

  const now = new Date().toISOString();
  const patch = {
    signer_name: evidence.signerName,
    signer_document: evidence.signerDocument,
    signed_at: evidence.signedAt,
    updated_at: now,
  };
  const { data } = await supabaseAdmin
    .from('contract_signatures')
    .update(patch)
    .eq('id', signature.id)
    .select('*')
    .single();

  const { error: mirrorErr } = await supabaseAdmin
    .from('contracts')
    .update({
      signed_at: evidence.signedAt,
      signed_by_name: evidence.signerName,
      signed_by_cpf: evidence.signerDocument,
    })
    .eq('id', signature.contract_id);
  if (mirrorErr) {
    console.error('[SALE_CONTRACT_SIGN] legal_entity_mirror_failed', {
      contractId: String(signature.contract_id || '').slice(0, 8),
      message: mirrorErr.message,
    });
  }

  return (data as SignatureProcessRow) || { ...signature, ...patch };
}

export async function assertVendorCanSignWithParties(
  supabaseAdmin: SupabaseClient,
  signature: SignatureProcessRow,
): Promise<ContractSignaturePartyRow[]> {
  const parties = await listSignatureParties(supabaseAdmin, signature.id);
  if (parties.length === 0) {
    return [];
  }

  const gate = canVendorSignFromParties(toPartyStatusSnapshots(parties));
  if (gate.reason === 'legacy') {
    return [];
  }
  if (!gate.ok) {
    throw new SaleContractSignatureError(
      gate.reason || 'Aguardando assinaturas dos compradores.',
    );
  }
  return parties;
}

export async function markVendorPartySigned(
  supabaseAdmin: SupabaseClient,
  parties: ContractSignaturePartyRow[],
  input: {
    vendorName: string;
    vendorDocument: string;
    vendorEmail: string;
    ipAddress?: string | null;
    userAgent?: string | null;
    signatureHash: string;
    signedAt: string;
    /** Quando há N VENDORs, assina a party específica. */
    partyId?: string | null;
  },
): Promise<ContractSignaturePartyRow | null> {
  const vendors = parties.filter(
    (p) => String(p.role).toUpperCase() === 'VENDOR',
  );
  if (vendors.length === 0) return null;

  const docDigits = onlyDigits(input.vendorDocument);
  let vendor =
    (input.partyId
      ? vendors.find((p) => p.id === input.partyId)
      : undefined) ||
    vendors.find(
      (p) =>
        onlyDigits(p.signer_cpf || '') === docDigits &&
        String(p.status).toUpperCase() !== 'SIGNED',
    ) ||
    vendors.find((p) => String(p.status).toUpperCase() !== 'SIGNED') ||
    vendors[0];

  if (!vendor) return null;

  const ua = parseUserAgent(input.userAgent);
  const geo = await resolveIpGeoApprox(input.ipAddress);

  const lockedVendorEmail = resolveAraguaiaVendorSignerEmail({
    cpf: vendor.signer_cpf || docDigits,
    submittedEmail: input.vendorEmail,
  });
  const vendorEmailToPersist =
    lockedVendorEmail !== undefined
      ? lockedVendorEmail
      : String(input.vendorEmail || '').trim() || null;

  return markPartySigned(supabaseAdmin, vendor.id, {
    signerName: input.vendorName,
    signerCpf: docDigits,
    signerEmail: vendorEmailToPersist,
    signerPhone: vendor.signer_phone,
    signatureHash: input.signatureHash,
    ipAddress: input.ipAddress,
    userAgent: input.userAgent,
    signedAt: input.signedAt,
    signatureData: {
      role: 'VENDOR',
      partyId: vendor.id,
      browser: ua.browser,
      os: ua.os,
      device: ua.device,
      approx_location: formatApproxLocation(geo),
    },
  });
}

/**
 * Assina somente a party INTERVENIENT (PJ). Não altera VENDOR Daniel.
 * Evento e signature_event_id distintos do VENDOR PF.
 */
export async function markIntervenientPartySigned(
  supabaseAdmin: SupabaseClient,
  parties: ContractSignaturePartyRow[],
  input: {
    companyName: string;
    companyCnpj: string;
    representativeName: string;
    representativeCpf: string;
    representativeEmail?: string | null;
    ipAddress?: string | null;
    userAgent?: string | null;
    signatureHash: string;
    signedAt: string;
    partyId?: string | null;
  },
): Promise<ContractSignaturePartyRow | null> {
  const intervenients = parties.filter(
    (p) => String(p.role).toUpperCase() === 'INTERVENIENT',
  );
  if (intervenients.length === 0) return null;

  const intervenient =
    (input.partyId
      ? intervenients.find((p) => p.id === input.partyId)
      : undefined) ||
    intervenients.find((p) => String(p.status).toUpperCase() !== 'SIGNED') ||
    intervenients[0];

  if (!intervenient) return null;
  if (String(intervenient.status).toUpperCase() === 'SIGNED') {
    return intervenient;
  }

  const ua = parseUserAgent(input.userAgent);
  const geo = await resolveIpGeoApprox(input.ipAddress);
  const existingData =
    intervenient.signature_data && typeof intervenient.signature_data === 'object'
      ? intervenient.signature_data
      : {};
  const cnpjDigits = onlyDigits(input.companyCnpj);
  const repCpfDigits = onlyDigits(input.representativeCpf);

  return markPartySigned(supabaseAdmin, intervenient.id, {
    signerName: input.companyName,
    signerCpf: cnpjDigits,
    signerEmail: input.representativeEmail || intervenient.signer_email,
    signerPhone: intervenient.signer_phone,
    signatureHash: input.signatureHash,
    ipAddress: input.ipAddress,
    userAgent: input.userAgent,
    signedAt: input.signedAt,
    signatureData: {
      ...existingData,
      role: 'INTERVENIENT',
      party_kind: 'LEGAL_ENTITY',
      partyId: intervenient.id,
      company_name: input.companyName,
      company_cnpj: cnpjDigits,
      representative_name: input.representativeName,
      representative_cpf: repCpfDigits,
      browser: ua.browser,
      os: ua.os,
      device: ua.device,
      approx_location: formatApproxLocation(geo),
    },
  });
}

export async function reissueExternalPartyLink(
  supabaseAdmin: SupabaseClient,
  params: {
    contractId: string;
    signatureId: string;
    partyId: string;
    actorUserId?: string | null;
  },
): Promise<CreatedPartyWithToken> {
  const parties = await listSignatureParties(supabaseAdmin, params.signatureId);
  const party = parties.find((p) => p.id === params.partyId);
  if (!party || party.contract_id !== params.contractId) {
    throw new SaleContractSignatureError('Participante não encontrado.');
  }

  const { data: reissueContract } = await supabaseAdmin
    .from('contracts')
    .select('contract_model, sale_contract_model, company_id, tenant_id')
    .eq('id', params.contractId)
    .maybeSingle();
  const reissueTenantId = String(
    (reissueContract as Record<string, unknown> | null)?.company_id ||
      (reissueContract as Record<string, unknown> | null)?.tenant_id ||
      '',
  );
  let reissueCompany: Record<string, unknown> | null = null;
  if (reissueTenantId) {
    const { data: companyRow } = await supabaseAdmin
      .from('companies')
      .select('*')
      .eq('id', reissueTenantId)
      .maybeSingle();
    reissueCompany = (companyRow as Record<string, unknown>) || null;
  }
  const reissueModel = String(
    (reissueContract as Record<string, unknown> | null)?.sale_contract_model ||
      (reissueContract as Record<string, unknown> | null)?.contract_model ||
      reissueCompany?.contract_model ||
      '',
  );
  if (
    isEstrelaInternalCompanyVendorParty(party, parties, {
      contractModel: reissueModel,
      company: reissueCompany,
    })
  ) {
    throw new SaleContractSignatureError(
      'A assinatura da vendedora é interna. Não é possível gerar link público.',
    );
  }

  const result = await reissuePartyPublicLink(supabaseAdmin, party);
  const previousExpiresAt = party.expires_at;

  if (result.token) {
    await logSignatureEvent(supabaseAdmin, {
      signatureToken: maskSignatureTokenForLog(result.token) || 'reissued',
      signatureSource: 'SALE',
      signatureRecordId: params.signatureId,
      eventType: 'PARTY_LINK_REISSUED',
      personName: party.signer_name,
      eventDescription: `Novo link gerado para ${saleSignaturePartyRoleLabel(party.role)}.`,
      metadata: {
        role: party.role,
        partyId: party.id,
        actorUserId: params.actorUserId || null,
        previousStatus: party.status,
        previousExpiresAt,
        expiresAt: result.party.expires_at,
        tokenPreview: maskSignatureTokenForLog(result.token),
      },
    });
  }

  // Espelha token do comprador no processo para portal/legado.
  // Não cria outro processo e não regrava o HTML.
  if (party.role === 'BUYER' && result.token && result.signUrl) {
    await supabaseAdmin
      .from('contract_signatures')
      .update({
        signature_token: result.token,
        signature_url: result.signUrl,
        updated_at: new Date().toISOString(),
      })
      .eq('id', params.signatureId);

    const { error: tokenMirrorErr } = await supabaseAdmin
      .from('contracts')
      .update({ signature_token: result.token })
      .eq('id', params.contractId);
    if (tokenMirrorErr) {
      console.error('[SALE_CONTRACT_SIGN] reissue_token_mirror_failed', {
        contractId: String(params.contractId || '').slice(0, 8),
        message: tokenMirrorErr.message,
      });
    }
  }

  const { data: processRow } = await supabaseAdmin
    .from('contract_signatures')
    .select('*')
    .eq('id', params.signatureId)
    .maybeSingle();
  if (
    String(
      (processRow as { signature_status?: string } | null)?.signature_status ||
        '',
    ).toUpperCase() === 'EXPIRED'
  ) {
    const refreshed = await listSignatureParties(supabaseAdmin, params.signatureId);
    await syncAggregateSignatureStatus(
      supabaseAdmin,
      processRow as SignatureProcessRow,
      refreshed,
    );
  }

  return result;
}
