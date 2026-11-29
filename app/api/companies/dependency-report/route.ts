import { NextResponse } from 'next/server';
import { authorizePlatformAdminRequest } from '@/lib/security/adminAuthorization';
import { createServiceSupabase } from '@/lib/apiSuperAdmin';

export async function GET(req: Request) {
  try {
    const { searchParams } = new URL(req.url);
    const companyId = searchParams.get('companyId');

    if (!companyId) return NextResponse.json({ error: 'Company ID is required' }, { status: 400 });

    const auth = await authorizePlatformAdminRequest(req, searchParams.get('userId'));
    if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });

    const { client: supabase, error: serviceError } = createServiceSupabase();
    if (!supabase) return NextResponse.json({ error: serviceError || 'Service role não configurada.' }, { status: 503 });

    const tables = ['users', 'projects', 'blocks', 'customers', 'brokers', 'sales', 'contracts', 'finance_receipts'];
    const report: Record<string, number> = {};

    for (const table of tables) {
       // Just attempt to count. If table doesn't exist, ignore (e.g. sales, brokers)
       const { count, error } = await supabase.from(table).select('id', { count: 'exact', head: true }).eq('tenant_id', companyId);
       if (!error) {
          report[table] = count || 0;
       } else {
          report[table] = 0;
       }
    }

    return NextResponse.json({ success: true, report });
  } catch (error: any) {
    console.error('API /companies/dependency-report Error:', error);
    return NextResponse.json({ error: error.message || 'Erro interno no servidor' }, { status: 500 });
  }
}
