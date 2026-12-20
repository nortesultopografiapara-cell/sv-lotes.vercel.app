import { NextResponse } from 'next/server';
import { createAdminSupabase } from '@/lib/supabase/server';
import { checkDocumentFile } from '@/lib/documentValidation/service';
import {
  recordMemoryRateLimitHit,
  type MemoryRateLimitStore,
} from '@/lib/security/memoryRateLimit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const RATE_LIMIT = { windowMs: 60_000, max: 30 };
const rateLimitStore: MemoryRateLimitStore = new Map();

const HTTP_STATUS: Record<string, number> = {
  identical: 200,
  different: 200,
  no_file_record: 200,
  not_found: 404,
  legacy_unverifiable: 404,
  invalid_format: 400,
  invalid_hash: 400,
  unavailable: 503,
};

function clientIp(request: Request): string {
  return (
    String(request.headers.get('x-forwarded-for') || '').split(',')[0].trim() ||
    String(request.headers.get('x-real-ip') || '').trim() ||
    'unknown'
  );
}

/** Recebe só o código e o SHA-256 calculado no navegador; o arquivo não é enviado. */
export async function POST(request: Request) {
  const headers = { 'Cache-Control': 'no-store' };

  const limit = recordMemoryRateLimitHit(rateLimitStore, `arquivo:${clientIp(request)}`, RATE_LIMIT);
  if (!limit.allowed) {
    return NextResponse.json(
      { status: 'rate_limited' },
      { status: 429, headers: { ...headers, 'Retry-After': '60' } },
    );
  }

  if (Number(request.headers.get('content-length') || 0) > 2048) {
    return NextResponse.json({ status: 'invalid_hash' }, { status: 413, headers });
  }

  const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
  const { client } = createAdminSupabase();
  const result = await checkDocumentFile(client, body.codigo, body.sha256);
  return NextResponse.json(result, { status: HTTP_STATUS[result.status] ?? 503, headers });
}
