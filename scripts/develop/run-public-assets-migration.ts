/**
 * Executa no DEVELOP o mesmo procedimento da rota /api/admin/public-assets/migrate.
 * Uso: node --env-file=.env.local node_modules/tsx/dist/cli.mjs scripts/develop/run-public-assets-migration.ts [--execute]
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createClient } from '@supabase/supabase-js';
import {
  DEVELOP_PROJECT_REF,
  PRODUCTION_PROJECT_REF,
  RETIRED_DEVELOP_PROJECT_REF,
  resolveSupabaseProjectRef,
} from '../../lib/homolog/env';
import { migrateCompanyVisualAssets } from '../../lib/storage/publicAssetsMigration';

const url = String(process.env.NEXT_PUBLIC_SUPABASE_URL || '').trim();
const serviceKey = String(process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
const ref = resolveSupabaseProjectRef(url);
if (ref === PRODUCTION_PROJECT_REF || ref === RETIRED_DEVELOP_PROJECT_REF || ref !== DEVELOP_PROJECT_REF) {
  throw new Error(`ABORT: alvo não é DEVELOP (${ref || 'null'}).`);
}
if (!serviceKey) throw new Error('ABORT: service role do Develop ausente.');

async function main() {
  const execute = process.argv.includes('--execute');
  const admin = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
  const result = await migrateCompanyVisualAssets(admin, {
    runId: randomUUID(),
    actor: 'homolog-develop',
    dryRun: !execute,
    projectUrl: url,
  });
  const out = {
    runId: result.runId,
    dryRun: result.dryRun,
    summary: result.summary,
    copias: result.copies.map((c) => ({ path: c.path, outcome: c.outcome, sha256: c.sha256 ?? null, size: c.size ?? null })),
    referencias: result.references,
  };
  const outDir = path.join(__dirname, '..', '..', 'auditoria-publicacao-integridade-2026-12-23');
  fs.writeFileSync(
    path.join(outDir, `develop-migracao-imagens-${execute ? 'exec' : 'simulacao'}-${Date.now()}.json`),
    JSON.stringify(out, null, 2),
  );
  console.log(JSON.stringify({ dryRun: out.dryRun, summary: out.summary }));
}

main().catch((err) => {
  console.error('ERRO', err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
