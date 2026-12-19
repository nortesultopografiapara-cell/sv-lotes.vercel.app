/**
 * Emissão C6 por empresa, persistida em bank_integrations.metadata.
 * Nasce desligada. Salvar credencial não liga. Não há flag global.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import {
  C6_BOLEPIX_V2_COMMERCIAL_MODE,
  isC6BolepixV2ArchivedReceipt,
  isC6BolepixV2LiveReceipt,
} from '@/lib/banking/c6/c6BolepixV2OpenApi';

type IntegrationRow = {
  id: string;
  company_id: string;
  provider: string;
  client_id: string | null;
  status?: string | null;
  metadata: unknown;
};

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

export function readC6EmissionEnabled(metadata: unknown): boolean {
  const box = asRecord(asRecord(metadata)?.c6);
  return box?.emission_enabled === true;
}

export function readC6WebhookEnabled(metadata: unknown): boolean {
  const box = asRecord(asRecord(metadata)?.c6);
  return box?.webhook_enabled === true;
}

export function readC6SettlementEnabled(metadata: unknown): boolean {
  const box = asRecord(asRecord(metadata)?.c6);
  return box?.settlement_enabled === true;
}

export function readC6BolepixActivationRequested(metadata: unknown): boolean {
  const box = asRecord(asRecord(metadata)?.c6);
  return box?.bolepix_activation_requested === true;
}

/** Controles comerciais por empresa — não liberam emissão sozinhos. */
export function readC6CommercialReadyFlags(metadata: unknown): {
  emissionEnabled: boolean;
  webhookEnabled: boolean;
  settlementEnabled: boolean;
  activationRequested: boolean;
} {
  return {
    emissionEnabled: readC6EmissionEnabled(metadata),
    webhookEnabled: readC6WebhookEnabled(metadata),
    settlementEnabled: readC6SettlementEnabled(metadata),
    activationRequested: readC6BolepixActivationRequested(metadata),
  };
}

/** Recibos que o servidor aceita emitir agora. Comercial exige emission_enabled; homologação usa LiveReceipt. */
export async function filterC6BolepixAuthorizedReceipts(
  admin: SupabaseClient,
  companyId: string,
  receiptIds: string[],
): Promise<string[]> {
  const row = await loadOwnC6Integration(admin, companyId);
  if (!row || String(row.status || '').toUpperCase() === 'DISABLED') return [];
  if (C6_BOLEPIX_V2_COMMERCIAL_MODE === true) {
    if (!readC6EmissionEnabled(row.metadata)) return [];
    if (!(await hasOwnCredentials(admin, row.id))) return [];
    if (!(await hasOwnLinkedAccount(admin, companyId, row.id))) return [];
    return receiptIds.filter((receiptId) => !isC6BolepixV2ArchivedReceipt(companyId, receiptId));
  }
  if (!readC6BolepixActivationRequested(row.metadata)) return [];
  return receiptIds.filter((receiptId) => isC6BolepixV2LiveReceipt(companyId, row.id, receiptId));
}

function metadataWithActivationRequest(metadata: unknown, requested: boolean): Record<string, unknown> {
  const base = { ...(asRecord(metadata) || {}) };
  const c6 = { ...(asRecord(base.c6) || {}) };
  c6.bolepix_activation_requested = requested === true;
  if (requested) c6.bolepix_activation_requested_at = new Date().toISOString();
  base.c6 = c6;
  return base;
}

function metadataWithEmission(metadata: unknown, enabled: boolean): Record<string, unknown> {
  const base = { ...(asRecord(metadata) || {}) };
  const c6 = { ...(asRecord(base.c6) || {}) };
  c6.emission_enabled = enabled === true;
  // Ativar emissão não liga webhook/baixa automaticamente.
  if (enabled !== true) {
    c6.webhook_enabled = false;
    c6.settlement_enabled = false;
  }
  base.c6 = c6;
  return base;
}

function metadataWithSettlement(metadata: unknown, enabled: boolean): Record<string, unknown> {
  const base = { ...(asRecord(metadata) || {}) };
  const c6 = { ...(asRecord(base.c6) || {}) };
  c6.settlement_enabled = enabled === true;
  if (enabled === true) {
    c6.settlement_enabled_at = new Date().toISOString();
  }
  base.c6 = c6;
  return base;
}

function metadataWithWebhook(metadata: unknown, enabled: boolean): Record<string, unknown> {
  const base = { ...(asRecord(metadata) || {}) };
  const c6 = { ...(asRecord(base.c6) || {}) };
  c6.webhook_enabled = enabled === true;
  if (enabled === true) {
    c6.webhook_enabled_at = new Date().toISOString();
  }
  base.c6 = c6;
  return base;
}

async function loadOwnC6Integration(
  admin: SupabaseClient,
  companyId: string,
): Promise<IntegrationRow | null> {
  const id = String(companyId || '').trim();
  if (!id) return null;
  const { data, error } = await admin
    .from('bank_integrations')
    .select('id, company_id, provider, client_id, status, metadata')
    .eq('company_id', id)
    .eq('provider', 'C6');
  if (error) throw new Error(error.message);
  const rows = (data || []) as IntegrationRow[];
  if (rows.length !== 1) return null;
  const row = rows[0];
  if (String(row.company_id) !== id || String(row.provider).toUpperCase() !== 'C6') return null;
  return row;
}

async function hasOwnCredentials(admin: SupabaseClient, integrationId: string): Promise<boolean> {
  const { data, error } = await admin
    .from('bank_credentials')
    .select('credential_type, integration_id')
    .eq('integration_id', integrationId);
  if (error) throw new Error(error.message);
  const types = new Set((data || []).map((row) => String(row.credential_type || '')));
  return types.has('oauth') && types.has('certificate');
}

async function hasOwnLinkedAccount(
  admin: SupabaseClient,
  companyId: string,
  integrationId: string,
): Promise<boolean> {
  const { data, error } = await admin
    .from('company_financial_accounts')
    .select('id, company_id, bank_integration_id, active')
    .eq('company_id', companyId)
    .eq('bank_integration_id', integrationId)
    .eq('active', true);
  if (error) throw new Error(error.message);
  const rows = data || [];
  return (
    rows.length === 1 &&
    String(rows[0].company_id) === companyId &&
    String(rows[0].bank_integration_id) === integrationId
  );
}

/** Emissão real só com flag, credencial e conta da mesma empresa. */
export async function isC6EmissionActivated(
  admin: SupabaseClient,
  companyId: string,
): Promise<boolean> {
  const row = await loadOwnC6Integration(admin, companyId);
  if (!row || !readC6EmissionEnabled(row.metadata)) return false;
  if (!String(row.client_id || '').trim()) return false;
  if (!(await hasOwnCredentials(admin, row.id))) return false;
  return hasOwnLinkedAccount(admin, companyId, row.id);
}

export async function setC6CompanyEmissionEnabled(
  admin: SupabaseClient,
  companyId: string,
  enabled: boolean,
): Promise<void> {
  const row = await loadOwnC6Integration(admin, companyId);
  if (!row) throw new Error('A empresa precisa de uma integração C6 própria.');
  if (enabled) {
    if (!String(row.client_id || '').trim()) {
      throw new Error('Informe o Client ID antes de ativar a emissão.');
    }
    if (!(await hasOwnCredentials(admin, row.id))) {
      throw new Error('Salve o Client Secret, o certificado e a chave antes de ativar a emissão.');
    }
    if (!(await hasOwnLinkedAccount(admin, companyId, row.id))) {
      throw new Error('Vincule uma conta financeira desta empresa antes de ativar a emissão.');
    }
  }
  const { data, error } = await admin
    .from('bank_integrations')
    .update({
      metadata: metadataWithEmission(row.metadata, enabled),
      updated_at: new Date().toISOString(),
    })
    .eq('id', row.id)
    .eq('company_id', companyId)
    .eq('provider', 'C6')
    .select('id');
  if (error || !data?.length) throw new Error('Não foi possível atualizar a emissão C6 desta empresa.');
  try {
    await admin.from('audit_logs').insert({
      tenant_id: companyId,
      company_id: companyId,
      module: 'FINANCE',
      action: enabled ? 'C6_EMISSION_ENABLED' : 'C6_EMISSION_DISABLED',
      reference_id: row.id,
      description: enabled
        ? 'Administrador ativou a emissão C6 desta empresa.'
        : 'Administrador desativou a emissão C6 desta empresa.',
    });
  } catch (auditError) {
    console.warn('[c6 emission] audit', auditError);
  }
}

export async function readOwnC6PixConfigured(
  admin: SupabaseClient,
  companyId: string,
): Promise<boolean> {
  const row = await loadOwnC6Integration(admin, companyId);
  if (!row) return false;
  return hasOwnPixKey(admin, companyId, row.id);
}

async function hasOwnPixKey(
  admin: SupabaseClient,
  companyId: string,
  integrationId: string,
): Promise<boolean> {
  const { data, error } = await admin
    .from('c6_bolepix_pix_keys')
    .select('key_fingerprint')
    .eq('company_id', companyId)
    .eq('integration_id', integrationId)
    .maybeSingle();
  if (error) throw new Error('Não foi possível verificar a chave Pix.');
  return /^[a-f0-9]{12}$/.test(String(data?.key_fingerprint || ''));
}

/**
 * Registra o pedido da empresa autenticada. Não liga emission_enabled e não abre o POST.
 */
export async function requestC6BolepixCompanyActivation(
  admin: SupabaseClient,
  companyId: string,
): Promise<void> {
  const row = await loadOwnC6Integration(admin, companyId);
  if (!row) throw new Error('A empresa precisa de uma integração C6 própria.');
  if (String(row.status || '').toUpperCase() === 'DISABLED') {
    throw new Error('A integração C6 está desativada.');
  }
  if (!String(row.client_id || '').trim()) throw new Error('Informe o Client ID.');
  if (!(await hasOwnCredentials(admin, row.id))) {
    throw new Error('Salve o Client Secret e o certificado.');
  }
  if (!(await hasOwnLinkedAccount(admin, companyId, row.id))) {
    throw new Error('Vincule uma conta financeira desta empresa antes de solicitar a ativação.');
  }
  if (!(await hasOwnPixKey(admin, companyId, row.id))) {
    throw new Error('Cadastre a chave Pix EVP antes de solicitar a ativação.');
  }
  const { data, error } = await admin
    .from('bank_integrations')
    .update({
      metadata: metadataWithActivationRequest(row.metadata, true),
      updated_at: new Date().toISOString(),
    })
    .eq('id', row.id)
    .eq('company_id', companyId)
    .eq('provider', 'C6')
    .select('id');
  if (error || !data?.length) throw new Error('Não foi possível registrar a solicitação desta empresa.');
  try {
    await admin.from('audit_logs').insert({
      tenant_id: companyId,
      company_id: companyId,
      module: 'FINANCE',
      action: 'C6_BOLEPIX_ACTIVATION_REQUESTED',
      reference_id: row.id,
      description:
        'Administrador registrou pedido de ativação C6 desta empresa. A emissão real permanece desligada até a autorização comercial.',
    });
  } catch (auditError) {
    console.warn('[c6 emission] audit', auditError);
  }
}

/**
 * Liberação comercial individual: emission + settlement + webhook da própria empresa.
 * Não usa UUID de recebível. Não afeta outras empresas.
 */
export async function grantC6CompanyCommercialEmission(
  admin: SupabaseClient,
  companyId: string,
): Promise<{ emissionEnabled: boolean; settlementEnabled: boolean; webhookEnabled: boolean }> {
  if (C6_BOLEPIX_V2_COMMERCIAL_MODE !== true) {
    throw new Error('Modo comercial C6 desligado no código compilado.');
  }
  await setC6CompanyEmissionEnabled(admin, companyId, true);
  await setC6CompanySettlementEnabled(admin, companyId, true);
  await setC6CompanyWebhookEnabled(admin, companyId, true);
  const row = await loadOwnC6Integration(admin, companyId);
  if (row && !readC6BolepixActivationRequested(row.metadata)) {
    await admin
      .from('bank_integrations')
      .update({
        metadata: metadataWithActivationRequest(row.metadata, true),
        updated_at: new Date().toISOString(),
      })
      .eq('id', row.id)
      .eq('company_id', companyId)
      .eq('provider', 'C6');
  }
  try {
    await admin.from('audit_logs').insert({
      tenant_id: companyId,
      company_id: companyId,
      module: 'FINANCE',
      action: 'C6_COMMERCIAL_EMISSION_GRANTED',
      reference_id: row?.id || null,
      description:
        'Administrador liberou emissão, conciliação e webhook C6 desta empresa no modo comercial.',
    });
  } catch (auditError) {
    console.warn('[c6 emission] audit', auditError);
  }
  return {
    emissionEnabled: true,
    settlementEnabled: true,
    webhookEnabled: true,
  };
}

export async function clearC6BolepixActivationRequest(
  admin: SupabaseClient,
  companyId: string,
): Promise<void> {
  const row = await loadOwnC6Integration(admin, companyId);
  if (!row) throw new Error('A empresa precisa de uma integração C6 própria.');
  const { data, error } = await admin
    .from('bank_integrations')
    .update({
      metadata: metadataWithActivationRequest(row.metadata, false),
      updated_at: new Date().toISOString(),
    })
    .eq('id', row.id)
    .eq('company_id', companyId)
    .eq('provider', 'C6')
    .select('id');
  if (error || !data?.length) throw new Error('Não foi possível atualizar a solicitação desta empresa.');
}

/** Baixa automática só com flag da própria empresa + credencial + conta. */
export async function isC6SettlementActivated(
  admin: SupabaseClient,
  companyId: string,
): Promise<boolean> {
  const row = await loadOwnC6Integration(admin, companyId);
  if (!row || !readC6SettlementEnabled(row.metadata)) return false;
  if (!String(row.client_id || '').trim()) return false;
  if (!(await hasOwnCredentials(admin, row.id))) return false;
  return hasOwnLinkedAccount(admin, companyId, row.id);
}

export async function setC6CompanySettlementEnabled(
  admin: SupabaseClient,
  companyId: string,
  enabled: boolean,
): Promise<void> {
  const row = await loadOwnC6Integration(admin, companyId);
  if (!row) throw new Error('A empresa precisa de uma integração C6 própria.');
  if (enabled) {
    if (!readC6EmissionEnabled(row.metadata)) {
      throw new Error('Ative a emissão desta empresa antes da baixa automática.');
    }
    if (!String(row.client_id || '').trim()) {
      throw new Error('Informe o Client ID antes de ativar a baixa automática.');
    }
    if (!(await hasOwnCredentials(admin, row.id))) {
      throw new Error('Salve as credenciais C6 antes de ativar a baixa automática.');
    }
    if (!(await hasOwnLinkedAccount(admin, companyId, row.id))) {
      throw new Error('Vincule a conta financeira C6 antes de ativar a baixa automática.');
    }
  }
  const { data, error } = await admin
    .from('bank_integrations')
    .update({
      metadata: metadataWithSettlement(row.metadata, enabled),
      updated_at: new Date().toISOString(),
    })
    .eq('id', row.id)
    .eq('company_id', companyId)
    .eq('provider', 'C6')
    .select('id');
  if (error || !data?.length) throw new Error('Não foi possível atualizar a baixa C6 desta empresa.');
  try {
    await admin.from('audit_logs').insert({
      tenant_id: companyId,
      company_id: companyId,
      module: 'FINANCE',
      action: enabled ? 'C6_SETTLEMENT_ENABLED' : 'C6_SETTLEMENT_DISABLED',
      reference_id: row.id,
      description: enabled
        ? 'Administrador ativou a baixa automática C6 desta empresa.'
        : 'Administrador desativou a baixa automática C6 desta empresa.',
    });
  } catch (auditError) {
    console.warn('[c6 settlement] audit', auditError);
  }
}

export async function setC6CompanyWebhookEnabled(
  admin: SupabaseClient,
  companyId: string,
  enabled: boolean,
): Promise<void> {
  const row = await loadOwnC6Integration(admin, companyId);
  if (!row) throw new Error('A empresa precisa de uma integração C6 própria.');
  if (enabled && !readC6EmissionEnabled(row.metadata)) {
    throw new Error('Ative a emissão desta empresa antes do webhook.');
  }
  const { data, error } = await admin
    .from('bank_integrations')
    .update({
      metadata: metadataWithWebhook(row.metadata, enabled),
      updated_at: new Date().toISOString(),
    })
    .eq('id', row.id)
    .eq('company_id', companyId)
    .eq('provider', 'C6')
    .select('id');
  if (error || !data?.length) throw new Error('Não foi possível atualizar o webhook C6 desta empresa.');
}

/**
 * Checklist comercial multiempresa (credenciais da própria empresa).
 * Não libera emissão global e não reutiliza credenciais da S.V Topografia.
 */
export async function evaluateC6CompanyCommercialActivation(
  admin: SupabaseClient,
  companyId: string,
): Promise<{
  companyId: string;
  integrationId: string | null;
  hasClientId: boolean;
  hasCredentials: boolean;
  hasLinkedAccount: boolean;
  hasPixKey: boolean;
  emissionEnabled: boolean;
  webhookEnabled: boolean;
  settlementEnabled: boolean;
  activationRequested: boolean;
  readyForControlledTest: boolean;
  blockingReasons: string[];
}> {
  const row = await loadOwnC6Integration(admin, companyId);
  const flags = readC6CommercialReadyFlags(row?.metadata);
  const hasClientId = Boolean(String(row?.client_id || '').trim());
  const hasCredentials = row ? await hasOwnCredentials(admin, row.id) : false;
  const hasLinkedAccount = row ? await hasOwnLinkedAccount(admin, companyId, row.id) : false;
  const hasPixKey = row ? await hasOwnPixKey(admin, companyId, row.id) : false;
  const blockingReasons: string[] = [];
  if (!row) blockingReasons.push('Cadastre a integração C6 na própria empresa.');
  if (!hasClientId) blockingReasons.push('Informe o Client ID da empresa.');
  if (!hasCredentials) blockingReasons.push('Salve Client Secret, certificado e chave privada da empresa.');
  if (!hasLinkedAccount) blockingReasons.push('Vincule a conta financeira C6 da empresa.');
  if (!hasPixKey) blockingReasons.push('Cadastre a chave Pix EVP da empresa.');
  if (!flags.emissionEnabled) blockingReasons.push('Autorize a emissão administrativa desta empresa.');
  return {
    companyId,
    integrationId: row?.id || null,
    hasClientId,
    hasCredentials,
    hasLinkedAccount,
    hasPixKey,
    emissionEnabled: flags.emissionEnabled,
    webhookEnabled: flags.webhookEnabled,
    settlementEnabled: flags.settlementEnabled,
    activationRequested: flags.activationRequested,
    readyForControlledTest:
      Boolean(row) &&
      hasClientId &&
      hasCredentials &&
      hasLinkedAccount &&
      hasPixKey &&
      flags.emissionEnabled,
    blockingReasons,
  };
}
