import { NextResponse } from 'next/server';
import { createServiceSupabase } from '@/lib/apiSuperAdmin';
import { isSaasBillingEmailConfigured } from '@/lib/saasBillingReminderEmail';
import { isSaasBillingWhatsAppConfigured } from '@/lib/saasBillingReminderWhatsApp';
import { getSaasPaymentGatewayStatus } from '@/lib/saasPaymentGateway';
import { formatApiErrorMessage } from '@/lib/formatApiErrorMessage';
import { requireMasterSuperAdminSession } from '@/lib/masterSaasSessionAuth';

export const runtime = 'nodejs';

/** Status leve das integrações Master — sem consultas pesadas ao banco. */
export async function GET(request: Request) {
  const { client: supabaseAdmin, error: configError } = createServiceSupabase();
  if (!supabaseAdmin) {
    return NextResponse.json(
      { error: formatApiErrorMessage(configError, 'Service role não configurada.') },
      { status: 500 },
    );
  }

  const session = await requireMasterSuperAdminSession(request, supabaseAdmin);
  if (!session.ok) {
    return session.response;
  }

  const webhookConfigured = !!String(process.env.ASAAS_WEBHOOK_TOKEN || '').trim();

  return NextResponse.json({
    gateway: getSaasPaymentGatewayStatus(),
    emailConfigured: isSaasBillingEmailConfigured(),
    whatsappConfigured: isSaasBillingWhatsAppConfigured(),
    webhookConfigured,
    smtpConfigured: isSaasBillingEmailConfigured(),
  });
}
