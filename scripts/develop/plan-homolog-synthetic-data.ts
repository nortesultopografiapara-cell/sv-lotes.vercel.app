/**
 * Plano da massa sintética. O modo padrão só imprime.
 * A escrita não está autorizada e é recusada fora do Develop e das duas empresas.
 *
 * npx tsx scripts/develop/plan-homolog-synthetic-data.ts
 */
import { DEVELOP_PROJECT_REF, resolveSupabaseProjectRef } from '../../lib/homolog/env';

const COMPANY_A = 'a1a1a1a1-a1a1-41a1-81a1-a1a1a1a1a1a1';
const COMPANY_B = 'b2b2b2b2-b2b2-42b2-82b2-b2b2b2b2b2b2';
const ALLOWED = new Set([COMPANY_A, COMPANY_B]);

const plan = {
  mode: 'dry-run',
  projectRef: DEVELOP_PROJECT_REF,
  companies: [COMPANY_A, COMPANY_B],
  writeAuthorized: false,
  sets: [
    {
      companyId: COMPANY_A,
      brokerUserId: 'c3000005-0000-4000-8000-000000000005',
      expected: { received: 20000, open: 80000, overdue: 40000, cash: 20000, lots: 3 },
    },
    {
      companyId: COMPANY_B,
      brokerUserId: null,
      expected: { received: 15000, open: 70000, overdue: 35000, cash: 15000, lots: 3 },
    },
  ],
};

function refuse(message: string): never {
  console.error(message);
  process.exit(1);
}

const write = process.argv.includes('--write');
if (write) {
  if (process.env.HOMOLOG_SYNTHETIC_WRITE !== 'authorized') {
    refuse('escrita recusada: falta autorização explícita');
  }
  const ref = resolveSupabaseProjectRef(process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL || '');
  if (ref !== DEVELOP_PROJECT_REF) refuse('escrita recusada: o projeto não é o Develop');
  const requested = (process.env.HOMOLOG_SYNTHETIC_COMPANIES || `${COMPANY_A},${COMPANY_B}`).split(',');
  if (requested.some((id) => !ALLOWED.has(id.trim()))) {
    refuse('escrita recusada: empresa fora das duas empresas de homologação');
  }
  refuse('escrita não executada: a massa sintética ainda não foi autorizada');
}

console.log(JSON.stringify(plan, null, 2));
