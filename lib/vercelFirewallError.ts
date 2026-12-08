/** Detecta 403 do WAF Vercel (X-Vercel-Mitigated / corpo Forbidden). */

export function isVercelFirewallForbiddenPayload(error: unknown): boolean {
  if (typeof error === 'string') {
    const t = error.trim().toLowerCase();
    return t === 'forbidden' || t.includes('x-vercel-mitigated');
  }
  if (!error || typeof error !== 'object') return false;
  const obj = error as Record<string, unknown>;
  const message = String(obj.message || obj.error || '').trim().toLowerCase();
  const code = String(obj.code || obj.statusCode || '').trim();
  const id = String(obj.id || '').trim();
  if (message === 'forbidden' && (code === '403' || id.includes('::'))) return true;
  if (message === 'forbidden' && !obj.errors) return true;
  return false;
}

export function vercelFirewallForbiddenUserMessage(): string {
  return (
    'Bloqueado pelo firewall da Vercel (SEC06C) antes da aplicação. ' +
    'A rota /api/master não chegou ao Node.js nem ao Asaas.'
  );
}
