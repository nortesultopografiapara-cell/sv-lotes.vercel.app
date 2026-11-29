/**
 * Massa sintética das duas empresas de homologação.
 * O padrão é dry-run. A escrita só abre no Develop, com autorização explícita.
 *
 * npx tsx scripts/develop/plan-homolog-synthetic-data.ts
 */
import {
  applySyntheticMass,
  buildSyntheticMass,
  evaluateSyntheticWriteGate,
  SYNTHETIC_COMPANY_A,
  SYNTHETIC_COMPANY_B,
  syntheticExpectedTotals,
  SYNTHETIC_COMPANIES,
  type SyntheticDb,
} from '../../lib/homolog/syntheticMass';

const write = process.argv.includes('--write');
const companyIds = (process.env.HOMOLOG_SYNTHETIC_COMPANIES || `${SYNTHETIC_COMPANY_A},${SYNTHETIC_COMPANY_B}`)
  .split(',')
  .map((id) => id.trim())
  .filter(Boolean);
const gate = evaluateSyntheticWriteGate({
  write,
  authorization: process.env.HOMOLOG_SYNTHETIC_WRITE,
  supabaseUrl: process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL,
  companyIds,
});

if (gate.mode === 'dry-run') {
  const plan = buildSyntheticMass();
  console.log(JSON.stringify({
    mode: 'dry-run',
    companies: SYNTHETIC_COMPANIES.map((spec) => ({
      companyId: spec.companyId,
      expected: syntheticExpectedTotals(spec),
    })),
    rows: plan.rows.length,
    links: plan.links.length,
  }, null, 2));
  process.exit(0);
}

if (gate.mode === 'refused') {
  console.error(gate.reason);
  process.exit(1);
}

if (gate.mode !== 'write') {
  console.error('escrita recusada');
  process.exit(1);
}

async function writeMass() {
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL || '';
  if (!serviceKey || !supabaseUrl) {
    console.error('escrita recusada: credencial do Develop ausente');
    process.exit(1);
  }

  const { createClient } = await import('@supabase/supabase-js');
  const client = createClient(supabaseUrl, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const allowed = new Set(gate.companyIds);
  const plan = buildSyntheticMass();
  const scoped = {
    rows: plan.rows.filter((row) => allowed.has(row.companyId)),
    links: plan.links.filter((link) => allowed.has(link.companyId)),
  };

  const db: SyntheticDb = {
    async findById(table, id) {
      const selected = await client.from(table).select('id, tenant_id, company_id, sale_id').eq('id', id).maybeSingle();
      const query = selected.error?.message?.includes('sale_id')
        ? await client.from(table).select('id, tenant_id, company_id').eq('id', id).maybeSingle()
        : selected;
      if (query.error) throw new Error(query.error.message);
      return query.data;
    },
    async insert(table, row) {
      const { error } = await client.from(table).insert(row);
      return error ? { message: error.message } : null;
    },
    async linkSoldLot(id, companyId, patch) {
      const { error } = await client
        .from('blocks')
        .update(patch)
        .eq('id', id)
        .eq('tenant_id', companyId);
      return error ? { message: error.message } : null;
    },
  };

  const result = await applySyntheticMass(db, scoped);
  console.log(JSON.stringify({ mode: 'write', projectRef: gate.projectRef, ...result }));
  if (result.error) process.exit(1);
}

void writeMass();
