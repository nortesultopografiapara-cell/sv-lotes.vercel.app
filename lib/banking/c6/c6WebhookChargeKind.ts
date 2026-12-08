/**
 * Classifica cobrança C6 local para o receptor de webhook.
 * V2 usa consulta Bolepix + listagem; V1 usa GET /v1/bank_slips/{id}.
 */

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

export function isC6BolepixV2BankCharge(charge: Record<string, unknown> | null | undefined): boolean {
  if (!charge) return false;
  const meta = asRecord(charge.metadata);
  if (String(meta?.api || '').toLowerCase() === 'v2') return true;
  if (String(meta?.documentKind || '').toLowerCase() === 'bolepix_v2') return true;
  return false;
}
