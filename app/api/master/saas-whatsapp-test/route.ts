import { NextResponse } from 'next/server';
import { createServiceSupabase } from '@/lib/apiSuperAdmin';
import { sendSaasWhatsAppTest } from '@/lib/saasWhatsAppTest';
import { getZapiConfigStatus, isZapiConfigured } from '@/lib/whatsapp/zapiProvider';
import { requireMasterSuperAdminSession } from '@/lib/masterSaasSessionAuth';

export const runtime = 'nodejs';

export async function GET(request: Request) {
  const { client: supabaseAdmin, error: configError } = createServiceSupabase();
  if (!supabaseAdmin) {
    return NextResponse.json({ error: configError }, { status: 500 });
  }

  const session = await requireMasterSuperAdminSession(request, supabaseAdmin);
  if (!session.ok) {
    return session.response;
  }

  const config = getZapiConfigStatus();
  return NextResponse.json({
    whatsappConfigured: isZapiConfigured(),
    config,
  });
}

export async function POST(request: Request) {
  const { client: supabaseAdmin, error: configError } = createServiceSupabase();
  if (!supabaseAdmin) {
    return NextResponse.json({ error: configError }, { status: 500 });
  }

  try {
    const body = await request.json();
    const session = await requireMasterSuperAdminSession(request, supabaseAdmin, { body });
    if (!session.ok) {
      return session.response;
    }

    const phone = String(body.phone || '').trim();
    if (!phone) {
      return NextResponse.json({ error: 'Informe o número para teste.' }, { status: 400 });
    }

    if (!isZapiConfigured()) {
      return NextResponse.json({ error: 'Z-API não configurada.' }, { status: 503 });
    }

    const result = await sendSaasWhatsAppTest(supabaseAdmin, {
      phone,
      actorUserId: session.userId,
    });

    if (!result.ok) {
      return NextResponse.json(
        {
          error: result.error || 'Falha no envio.',
          debug: result.debug ?? null,
        },
        { status: 502 },
      );
    }

    return NextResponse.json({
      success: true,
      normalizedPhone: result.normalizedPhone,
      messageId: result.messageId ?? null,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Erro ao enviar teste WhatsApp';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
