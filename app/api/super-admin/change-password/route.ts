import { NextResponse } from 'next/server';
import { createServiceSupabase } from '@/lib/apiSuperAdmin';
import { verifyPasswordWithEphemeralAuth } from '@/lib/primaryAdminReauthServer';
import { authorizePlatformAdminRequest } from '@/lib/security/adminAuthorization';
import { getPasswordChangeTestDeps } from '@/lib/security/authRouteTestHooks';

const MIN_PASSWORD_LENGTH = 8;

export async function POST(req: Request) {
  let body: { currentPassword?: unknown; newPassword?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Requisição inválida.' }, { status: 400 });
  }

  const auth = await authorizePlatformAdminRequest(req);
  if (!auth.ok) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }

  const currentPassword = typeof body.currentPassword === 'string' ? body.currentPassword : '';
  const newPassword = typeof body.newPassword === 'string' ? body.newPassword : '';
  if (!currentPassword || !newPassword) {
    return NextResponse.json({ error: 'Informe a senha atual e a nova senha.' }, { status: 400 });
  }
  if (newPassword.length < MIN_PASSWORD_LENGTH) {
    return NextResponse.json({ error: 'A senha deve ter pelo menos 8 caracteres.' }, { status: 400 });
  }
  if (currentPassword === newPassword) {
    return NextResponse.json({ error: 'A nova senha deve ser diferente da senha atual.' }, { status: 400 });
  }

  const testDeps = getPasswordChangeTestDeps();
  const created = testDeps.serviceClient
    ? { client: testDeps.serviceClient, error: undefined }
    : createServiceSupabase();
  const client = created.client;
  const configError = created.error;
  if (!client) {
    return NextResponse.json({ error: configError || 'Serviço indisponível.' }, { status: 503 });
  }

  const { data: profile, error: profileError } = await client
    .from('users')
    .select('is_demo')
    .eq('id', auth.userId)
    .maybeSingle();
  if (profileError && !/is_demo/i.test(profileError.message || '')) {
    return NextResponse.json({ error: 'Não foi possível confirmar a autorização.' }, { status: 503 });
  }
  if (profile?.is_demo === true) {
    return NextResponse.json({ error: 'Usuário demonstração não pode alterar senha.' }, { status: 403 });
  }

  const { data: authUser, error: authUserError } = await client.auth.admin.getUserById(auth.userId);
  const email = authUser?.user?.email || '';
  if (authUserError || !email) {
    return NextResponse.json({ error: 'Não foi possível confirmar a sessão.' }, { status: 401 });
  }

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL || '';
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || '';
  if (!testDeps.verify && (!url || !anonKey)) {
    return NextResponse.json({ error: 'Serviço indisponível.' }, { status: 503 });
  }

  const verify = testDeps.verify || verifyPasswordWithEphemeralAuth;
  const verified = await verify({
    url,
    anonKey,
    email,
    password: currentPassword,
    serviceClient: client,
  });
  if (!verified.userId || verified.userId !== auth.userId) {
    return NextResponse.json({ error: 'Senha atual incorreta.' }, { status: 401 });
  }

  const { error: updateError } = await client.auth.admin.updateUserById(auth.userId, {
    password: newPassword,
  });
  if (updateError) {
    return NextResponse.json({ error: 'Não foi possível atualizar a senha.' }, { status: 500 });
  }

  const { error: auditError } = await client.from('audit_logs').insert({
    action: 'MASTER_PASSWORD_UPDATED',
    timestamp: new Date().toISOString(),
  });
  if (auditError) {
    console.warn('Auditoria da troca de senha não foi registrada.');
  }

  return NextResponse.json({ success: true, message: 'Senha atualizada com sucesso.' });
}
