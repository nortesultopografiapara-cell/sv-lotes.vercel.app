/**
 * npx tsx scripts/mandatory-auth07b5-synthetic-writer-tests.ts
 * O modo de escrita é exercitado só com um banco em memória.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  applySyntheticMass,
  buildSyntheticMass,
  evaluateSyntheticWriteGate,
  SYNTHETIC_COMPANY_A,
  syntheticExpectedTotals,
  SYNTHETIC_COMPANIES,
  syntheticIds,
  type ExistingSyntheticRow,
  type SyntheticDb,
} from '../lib/homolog/syntheticMass';

let failed = 0;
function assert(name: string, ok: boolean) {
  console.log(`${ok ? 'PASSOU' : 'FALHOU'} — ${name}`);
  if (!ok) failed += 1;
}

const dry = evaluateSyntheticWriteGate({
  write: false,
  authorization: 'authorized',
  supabaseUrl: 'https://aezktedncttwpqeunjej.supabase.co',
  companyIds: [SYNTHETIC_COMPANY_A],
});
assert('sem --write o plano não abre escrita nem contra Production', dry.mode === 'dry-run');

const missing = evaluateSyntheticWriteGate({
  write: true,
  authorization: undefined,
  supabaseUrl: 'https://hoynysmynxncdlptuzub.supabase.co',
  companyIds: [SYNTHETIC_COMPANY_A],
});
assert('escrita sem autorização é recusada', missing.mode === 'refused');

const production = evaluateSyntheticWriteGate({
  write: true,
  authorization: 'authorized',
  supabaseUrl: 'https://aezktedncttwpqeunjej.supabase.co',
  companyIds: [SYNTHETIC_COMPANY_A],
});
assert('Production é recusada', production.mode === 'refused');

const retired = evaluateSyntheticWriteGate({
  write: true,
  authorization: 'authorized',
  supabaseUrl: 'https://zumwvcxgrpxggyxomzic.supabase.co',
  companyIds: [SYNTHETIC_COMPANY_A],
});
assert('projeto aposentado é recusado', retired.mode === 'refused');

const foreign = evaluateSyntheticWriteGate({
  write: true,
  authorization: 'authorized',
  supabaseUrl: 'https://hoynysmynxncdlptuzub.supabase.co',
  companyIds: ['empresa-real'],
});
assert('empresa fora da lista é recusada', foreign.mode === 'refused');

const allowed = evaluateSyntheticWriteGate({
  write: true,
  authorization: 'authorized',
  supabaseUrl: 'https://hoynysmynxncdlptuzub.supabase.co',
  companyIds: [SYNTHETIC_COMPANY_A, 'b2b2b2b2-b2b2-42b2-82b2-b2b2b2b2b2b2'],
});
assert('Develop com as duas empresas passa no portão', allowed.mode === 'write');

const plan = buildSyntheticMass();
const companyA = SYNTHETIC_COMPANIES[0];
const idsA = syntheticIds(companyA);
assert('ids reservados da empresa A permanecem os do plano', idsA.project === 'd4000001-0000-4000-8000-000000000001' && idsA.cash === 'd400000a-0000-4000-8000-00000000000a' && idsA.availableLot === 'd4000011-0000-4000-8000-000000000011');
const totalsA = syntheticExpectedTotals(companyA);
const receiptsA = plan.rows.filter((row) => row.table === 'finance_receipts' && row.companyId === companyA.companyId);
assert('parcelas da empresa A somam o valor vendido', receiptsA.reduce((sum, row) => sum + Number(row.row.amount), 0) === totalsA.sold);
assert('recebido, caixa e inadimplência da empresa A batem com o plano', totalsA.received === 20000 && totalsA.cash === 20000 && totalsA.overdue === 40000);
const contract = plan.rows.find((row) => row.id === idsA.contract);
assert('contrato não depende de needs_regenerar', contract != null && !('needs_regenerar' in (contract?.row || {})));
assert('quadra reservada não vira um lote extra', !plan.rows.some((row) => row.id === idsA.quadra));
assert('os três lotes usam a mesma quadra', plan.rows.filter((row) => row.table === 'blocks' && row.companyId === companyA.companyId).every((row) => row.row.block_name === '01'));
assert('empresa B não cria corretor', !plan.rows.some((row) => row.table === 'brokers' && row.companyId !== companyA.companyId));
assert(
  'não há campo de cobrança externa',
  plan.rows.every((row) => !('asaas_payment_id' in row.row) && !('pix_code' in row.row)),
);

function memoryDb(seed: ExistingSyntheticRow[] = []): SyntheticDb & { inserts: string[]; updates: string[] } {
  const rows = new Map(seed.map((row) => [row.id, row]));
  const inserts: string[] = [];
  const updates: string[] = [];
  return {
    inserts,
    updates,
    async findById(_table, id) {
      return rows.get(id) || null;
    },
    async insert(table, row) {
      const id = String(row.id);
      inserts.push(`${table}:${id}`);
      rows.set(id, {
        id,
        tenant_id: String(row.tenant_id || ''),
        company_id: String(row.company_id || ''),
        sale_id: row.sale_id ? String(row.sale_id) : null,
      });
      return null;
    },
    async linkSoldLot(id, companyId, patch) {
      const current = rows.get(id);
      if (!current || (current.tenant_id || current.company_id) !== companyId) return { message: 'fora da empresa' };
      updates.push(id);
      rows.set(id, { ...current, sale_id: patch.sale_id });
      return null;
    },
  };
}

async function main() {
const first = memoryDb();
const created = await applySyntheticMass(first, plan);
assert('primeira execução insere todas as linhas e liga os dois lotes', created.error === null && created.inserted === plan.rows.length && created.linked === 2);
const second = await applySyntheticMass(first, plan);
assert('segunda execução não reinsere nem sobrescreve', second.inserted === 0 && second.linked === 0 && first.inserts.length === plan.rows.length);

const occupied = memoryDb([{ id: idsA.project, tenant_id: 'empresa-real', company_id: 'empresa-real' }]);
const blocked = await applySyntheticMass(occupied, plan);
assert('id de outra empresa interrompe sem atualizar', blocked.error === 'id reservado pertence a outra empresa' && occupied.inserts.length === 0 && occupied.updates.length === 0);

const source = readFileSync(path.join(process.cwd(), 'scripts/develop/plan-homolog-synthetic-data.ts'), 'utf8');
assert('o executor não usa upsert', !source.includes('.upsert('));
assert('o cliente só é criado depois do portão de escrita', source.indexOf("gate.mode === 'dry-run'") < source.indexOf('createClient'));

if (failed > 0) {
  console.error(`${failed} teste(s) falharam`);
  process.exit(1);
}
console.log('synthetic writer: ok');
}

main();
