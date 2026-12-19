import { NextResponse } from 'next/server';
import { authorizeTenantBilling } from '@/lib/tenantBillingAuth';
import {
  clearC6BolepixActivationRequest,
  grantC6CompanyCommercialEmission,
  isC6EmissionActivated,
  readOwnC6PixConfigured,
  requestC6BolepixCompanyActivation,
  setC6CompanyEmissionEnabled,
} from '@/lib/banking/c6/c6EmissionAuthorization';
import {
  C6_BOLEPIX_V2_COMMERCIAL_MODE,
  describeC6BolepixPanel,
  c6BolepixV2HasNamedReceipt,
} from '@/lib/banking/c6/c6BolepixV2OpenApi';
import {
  assertC6ConfigResponseSafe,
  getCompanyC6BankConfig,
  redactC6ErrorMessage,
} from '@/lib/banking/c6/c6ConfigRepository';
import {
  readPrimaryAdminVerifyRequest,
  verifyPrimaryAdminPassword,
} from '@/lib/primaryAdminReauth';
import {
  createPrimaryAdminReauthDeps,
  persistPrimaryAdminVerifyAudit,
} from '@/lib/primaryAdminReauthServer';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Pedido ou liberação comercial da empresa da sessão.
 * body.mode:
 * - request (default): só registra pedido
 * - grant: liga emission/settlement/webhook (COMMERCIAL_MODE)
 * - revoke: desliga emissão comercial
 * Não emite boleto.
 */
export async function POST(request: Request) {
  const auth = await authorizeTenantBilling(request);
  if ('error' in auth) return auth.error;

  const body = await request.json().catch(() => null);
  const record =
    body && typeof body === 'object' && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : {};
  const enabled = record.enabled === true;
  const modeRaw = String(record.mode || '').trim().toLowerCase();
  const mode =
    modeRaw === 'grant' || modeRaw === 'revoke'
      ? modeRaw
      : enabled
        ? 'request'
        : 'revoke-request';

  const authEnvUrl = String(process.env.NEXT_PUBLIC_SUPABASE_URL || '').trim();
  const anonKey = String(process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || '').trim();
  if (!authEnvUrl || !anonKey) {
    return NextResponse.json({ error: 'Autenticação indisponível.' }, { status: 503 });
  }

  const { password } = readPrimaryAdminVerifyRequest(record);
  const verify = await verifyPrimaryAdminPassword(
    createPrimaryAdminReauthDeps(auth.admin, { url: authEnvUrl, anonKey }),
    { operatorUserId: auth.userId, password, companyId: auth.tenantId },
  );
  await persistPrimaryAdminVerifyAudit(auth.admin, verify);
  if (!verify.ok || verify.tenantId !== auth.tenantId) {
    return NextResponse.json({ error: 'Autorização não concedida.' }, { status: 403 });
  }

  try {
    if (mode === 'grant') {
      if (C6_BOLEPIX_V2_COMMERCIAL_MODE !== true) {
        return NextResponse.json(
          { error: 'Modo comercial C6 desligado no código compilado.' },
          { status: 403 },
        );
      }
      await grantC6CompanyCommercialEmission(auth.admin, auth.tenantId);
    } else if (mode === 'revoke') {
      await setC6CompanyEmissionEnabled(auth.admin, auth.tenantId, false);
      await clearC6BolepixActivationRequest(auth.admin, auth.tenantId);
    } else if (mode === 'revoke-request' || enabled !== true) {
      await clearC6BolepixActivationRequest(auth.admin, auth.tenantId);
    } else {
      await requestC6BolepixCompanyActivation(auth.admin, auth.tenantId);
    }

    const config = await getCompanyC6BankConfig(auth.admin, auth.tenantId);
    assertC6ConfigResponseSafe(config);
    const pixConfigured = await readOwnC6PixConfigured(auth.admin, auth.tenantId);
    const emissionActivated = await isC6EmissionActivated(auth.admin, auth.tenantId);
    const panel = describeC6BolepixPanel({
      companyId: auth.tenantId,
      integrationId: String(config.id || ''),
      integrationPresent: Boolean(config.id) && String(config.status || '').toUpperCase() !== 'DISABLED',
      credentialsPresent: Boolean(config.clientIdConfigured && config.hasClientSecret && config.hasCertificate),
      beneficiaryLinked: Boolean(config.financialAccountId),
      pixConfigured,
      activationRequested: config.bolepixActivationRequested === true,
      testParcelNamed: c6BolepixV2HasNamedReceipt(auth.tenantId, String(config.id || '')),
      emissionEnabled: emissionActivated,
    });
    return NextResponse.json({
      config,
      emissionEnabled: emissionActivated,
      postAllowed: panel.postAllowed,
      bolepix: panel,
      mode,
    });
  } catch (error) {
    const message = redactC6ErrorMessage(error, 'Não foi possível atualizar a emissão C6.');
    return NextResponse.json({ error: message }, { status: 422 });
  }
}
