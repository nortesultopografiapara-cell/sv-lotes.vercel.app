import { NextResponse } from 'next/server';
import { createAdminSupabase } from '@/lib/supabase/server';
import { lookupDocumentValidation } from '@/lib/documentValidation/service';
import {
  recordMemoryRateLimitHit,
  type MemoryRateLimitStore,
} from '@/lib/security/memoryRateLimit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const RATE_LIMIT = { windowMs: 60_000, max: 30 };
const rateLimitStore: MemoryRateLimitStore = new Map();

const HTTP_STATUS: Record<string, number> = {
  valid: 200,
  revoked: 200,
  cancelled: 200,
  not_found: 404,
  legacy_unverifiable: 404,
  invalid_format: 400,
  unavailable: 503,
};

function clientIp(request: Request): string {
  return (
    String(request.headers.get('x-forwarded-for') || '').split(',')[0].trim() ||
    String(request.headers.get('x-real-ip') || '').trim() ||
    'unknown'
  );
}

export async function GET(request: Request) {
  const headers = { 'Cache-Control': 'no-store' };

  const limit = recordMemoryRateLimitHit(rateLimitStore, `validar:${clientIp(request)}`, RATE_LIMIT);
  if (!limit.allowed) {
    return NextResponse.json(
      { status: 'rate_limited' },
      { status: 429, headers: { ...headers, 'Retry-After': '60' } },
    );
  }

  const code = new URL(request.url).searchParams.get('codigo');
  const { client } = createAdminSupabase();
  const result = await lookupDocumentValidation(client, code);
  return NextResponse.json(result, { status: HTTP_STATUS[result.status] ?? 503, headers });
}
