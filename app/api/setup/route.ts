import { NextResponse } from 'next/server';
import { createServiceSupabase } from '@/lib/apiSuperAdmin';
import { authorizePlatformAdminRequest } from '@/lib/security/adminAuthorization';
import { getSetupClientForTests } from '@/lib/security/authRouteTestHooks';

export async function GET(request: Request) {
  const auth = await authorizePlatformAdminRequest(request);
  if (!auth.ok) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }

  const testClient = getSetupClientForTests();
  const created = testClient ? { client: testClient, error: undefined } : createServiceSupabase();
  const client = created.client;
  const error = created.error;
  if (!client) {
    return NextResponse.json({ error: error || 'Serviço indisponível.' }, { status: 503 });
  }

  const { error: queryError } = await client.from('companies').select('id').limit(1);
  if (queryError) {
    return NextResponse.json({ ok: false }, { status: 503 });
  }
  return NextResponse.json({ ok: true });
}
