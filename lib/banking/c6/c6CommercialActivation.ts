/**
 * Prontidão comercial individual por empresa/integração C6.
 * Não liga emissão. Não depende de UUID de recebível da S.V Topografia.
 * Com C6_BOLEPIX_V2_COMMERCIAL_MODE=false, a allowlist de homologação continua ativa.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import {
  C6_BOLEPIX_V2_COMMERCIAL_MODE,
  C6_BOLEPIX_V2_LIVE_CALLS_ENABLED,
} from '@/lib/banking/c6/c6BolepixV2OpenApi';
import {
  isC6EmissionActivated,
  readC6CommercialReadyFlags,
  readOwnC6PixConfigured,
} from '@/lib/banking/c6/c6EmissionAuthorization';
import { readC6WebhookPanel } from '@/lib/banking/c6/c6WebhookReceipt';

export type C6CompanyCommercialReadiness = {
  companyId: string;
  integrationId: string | null;
  commercialModeCompiled: boolean;
  liveCallsCompiled: boolean;
  emissionActivated: boolean;
  webhookRegisteredAtBank: boolean;
  webhookEnabledFlag: boolean;
  settlementEnabledFlag: boolean;
  activationRequested: boolean;
  pixConfigured: boolean;
  readyForIndividualActivationGate: boolean;
  blockers: string[];
  notes: string[];
};

export async function assessC6CompanyCommercialReadiness(
  admin: SupabaseClient,
  companyId: string,
): Promise<C6CompanyCommercialReadiness> {
  const company = String(companyId || '').trim();
  const blockers: string[] = [];
  const notes: string[] = [];

  const { data, error } = await admin
    .from('bank_integrations')
    .select('id, company_id, provider, client_id, status, metadata')
    .eq('company_id', company)
    .eq('provider', 'C6');
  if (error) throw new Error(error.message);
  const rows = (data || []).filter(
    (row) => String(row.company_id || '') === company && String(row.provider || '') === 'C6',
  );
  if (rows.length !== 1) {
    blockers.push('A empresa precisa de exatamente uma integração C6 própria.');
    return {
      companyId: company,
      integrationId: null,
      commercialModeCompiled: C6_BOLEPIX_V2_COMMERCIAL_MODE,
      liveCallsCompiled: C6_BOLEPIX_V2_LIVE_CALLS_ENABLED,
      emissionActivated: false,
      webhookRegisteredAtBank: false,
      webhookEnabledFlag: false,
      settlementEnabledFlag: false,
      activationRequested: false,
      pixConfigured: false,
      readyForIndividualActivationGate: false,
      blockers,
      notes,
    };
  }

  const row = rows[0];
  const flags = readC6CommercialReadyFlags(row.metadata);
  const emissionActivated = await isC6EmissionActivated(admin, company);
  const pixConfigured = await readOwnC6PixConfigured(admin, company);
  const webhook = await readC6WebhookPanel(admin, company);

  if (!C6_BOLEPIX_V2_LIVE_CALLS_ENABLED) {
    blockers.push('Chamadas reais C6 estão desligadas no código compilado.');
  }
  if (!C6_BOLEPIX_V2_COMMERCIAL_MODE) {
    notes.push(
      'Modo comercial compilado desligado: a emissão ainda depende da allowlist de homologação. Um único publish controlado de COMMERCIAL_MODE=true habilita ativação por empresa sem novo UUID no código.',
    );
  }
  if (!String(row.client_id || '').trim()) blockers.push('Client ID ausente.');
  if (!emissionActivated) {
    blockers.push('Emissão da empresa não está ativada (credenciais + conta + flag).');
  }
  if (!pixConfigured) blockers.push('Chave Pix EVP da empresa não configurada.');
  if (!webhook.registeredAtBank) {
    notes.push('Webhook ainda não confirmado no Banco C6 para esta integração.');
  }
  if (!flags.webhookEnabled) {
    notes.push('Flag webhook_enabled da integração está desligada.');
  }
  if (!flags.settlementEnabled) {
    notes.push('Flag settlement_enabled da integração está desligada.');
  }

  const readyForIndividualActivationGate =
    C6_BOLEPIX_V2_LIVE_CALLS_ENABLED === true &&
    Boolean(String(row.client_id || '').trim()) &&
    emissionActivated &&
    pixConfigured &&
    blockers.length === 0;

  return {
    companyId: company,
    integrationId: String(row.id),
    commercialModeCompiled: C6_BOLEPIX_V2_COMMERCIAL_MODE,
    liveCallsCompiled: C6_BOLEPIX_V2_LIVE_CALLS_ENABLED,
    emissionActivated,
    webhookRegisteredAtBank: webhook.registeredAtBank,
    webhookEnabledFlag: flags.webhookEnabled,
    settlementEnabledFlag: flags.settlementEnabled,
    activationRequested: flags.activationRequested,
    pixConfigured,
    readyForIndividualActivationGate,
    blockers,
    notes,
  };
}
