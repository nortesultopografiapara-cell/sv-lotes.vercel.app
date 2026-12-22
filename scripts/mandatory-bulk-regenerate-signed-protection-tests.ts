/**
 * Regeneração em massa (/api/regenerate): contratos assinados nunca são regravados.
 * Banco simulado em memória — não acessa Supabase.
 * npx tsx scripts/mandatory-bulk-regenerate-signed-protection-tests.ts
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { SupabaseClient, User } from '@supabase/supabase-js';
import { refreshAllContractGeneratedHtml } from '../lib/bulkContractHtmlRefresh';
import { classifyBulkRegenerateContract } from '../lib/bulkContractRegenerateGuard';
import { executeBulkRegenerate } from '../lib/bulkContractRegenerateHandler';
import { assertSuperAdmin } from '../lib/apiSuperAdmin';
import { isOwnerBlockedMapWriteRoute } from '../lib/ownerWriteGuard';

type Row = Record<string, any>;
type UpdateHook = (db: FakeDb, matchedIds: string[], patch: Row) => void;

class FakeDb {
  tables: Record<string, Row[]>;
  writes: Array<{ table: string; ids: string[]; patch: Row }> = [];
  failSelect = new Set<string>();
  beforeUpdate: UpdateHook | null = null;
  onSelect: ((db: FakeDb, table: string) => void) | null = null;

  constructor(tables: Record<string, Row[]>) {
    this.tables = tables;
  }

  client(): SupabaseClient {
    return { from: (table: string) => new FakeQuery(this, table) } as unknown as SupabaseClient;
  }

  row(table: string, id: string): Row {
    const found = (this.tables[table] || []).find((r) => r.id === id);
    assert.ok(found, `${table} ${id}`);
    return found;
  }
}

class FakeQuery {
  private op: 'select' | 'update' = 'select';
  private patch: Row = {};
  private returning = false;
  private filters: Array<(row: Row) => boolean> = [];
  private singleRow = false;

  constructor(private db: FakeDb, private table: string) {}

  select(_cols?: string) {
    if (this.op === 'update') this.returning = true;
    return this;
  }
  update(patch: Row) {
    this.op = 'update';
    this.patch = patch;
    return this;
  }
  eq(col: string, value: unknown) {
    this.filters.push((r) => r[col] === value);
    return this;
  }
  neq(col: string, value: unknown) {
    this.filters.push((r) => r[col] !== value);
    return this;
  }
  is(col: string, value: null) {
    this.filters.push((r) => (r[col] ?? null) === value);
    return this;
  }
  in(col: string, values: unknown[]) {
    this.filters.push((r) => values.includes(r[col]));
    return this;
  }
  like(col: string, pattern: string) {
    const re = new RegExp(`^${pattern.split('%').map((p) => p.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')).join('.*')}$`);
    this.filters.push((r) => re.test(String(r[col] ?? '')));
    return this;
  }
  or(expr: string) {
    const parts = expr.split(',').map((p) => p.split('.eq.'));
    this.filters.push((r) => parts.some(([col, value]) => String(r[col] ?? '') === value));
    return this;
  }
  order() {
    return this;
  }
  maybeSingle() {
    this.singleRow = true;
    return this;
  }
  single() {
    this.singleRow = true;
    return this;
  }
  then(resolve: (value: { data: any; error: any }) => void, reject?: (e: unknown) => void) {
    try {
      resolve(this.run());
    } catch (e) {
      reject?.(e);
    }
  }

  private matched(): Row[] {
    return (this.db.tables[this.table] || []).filter((r) => this.filters.every((f) => f(r)));
  }

  private run(): { data: any; error: any } {
    if (this.op === 'select') {
      this.db.onSelect?.(this.db, this.table);
      if (this.db.failSelect.has(this.table)) return { data: null, error: { message: 'timeout' } };
      const rows = this.matched().map((r) => structuredClone(r));
      return { data: this.singleRow ? rows[0] ?? null : rows, error: null };
    }
    const preview = this.matched().map((r) => String(r.id));
    this.db.beforeUpdate?.(this.db, preview, this.patch);
    const rows = this.matched();
    for (const r of rows) Object.assign(r, structuredClone(this.patch));
    this.db.writes.push({ table: this.table, ids: rows.map((r) => String(r.id)), patch: this.patch });
    return { data: this.returning ? rows.map((r) => ({ id: r.id })) : null, error: null };
  }
}

const A = 'company-a';
const B = 'company-b';

function contract(id: string, tenant: string, extra: Row = {}): Row {
  return {
    id,
    tenant_id: tenant,
    company_id: tenant,
    sale_id: `sale-${id}`,
    customer_id: `cust-${id}`,
    contract_number: `00000000${id.slice(-1)}/2026`,
    status: 'ativo',
    signature_status: null,
    pdf_signed_url: null,
    signed_at: null,
    is_current: true,
    generated_html: `<p>original ${id}</p>`,
    project_name_snapshot: 'Projeto',
    project_city_snapshot: 'Cidade',
    project_uf_snapshot: 'PA',
    forum_city_snapshot: 'Cidade',
    created_at: '2026-01-01T00:00:00Z',
    ...extra,
  };
}

function baseTables(contracts: Row[], extra: Partial<Record<string, Row[]>> = {}): Record<string, Row[]> {
  return {
    contracts,
    companies: [
      { id: A, name: 'EMPRESA A' },
      { id: B, name: 'EMPRESA B' },
    ],
    projects: [],
    finance_receipts: [],
    contract_signatures: [],
    contract_signature_parties: [],
    sale_contract_revisions: [],
    users: [
      { id: 'sa', role: 'SUPER_ADMIN' },
      { id: 'owner', role: 'OWNER' },
      { id: 'admin', role: 'ADMIN' },
    ],
    ...extra,
  };
}

const fakeHtml = ((input: any) =>
  `<html>${input.tenant?.name || '-'}|${input.contractSnapshot.id}|${input.contractSnapshot.contract_number}</html>`) as any;

function run(db: FakeDb) {
  return refreshAllContractGeneratedHtml(db.client(), { generateHtml: fakeHtml });
}

function contractWrites(db: FakeDb, id: string) {
  return db.writes.filter((w) => w.table === 'contracts' && w.ids.includes(id));
}

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

test('regeneração em massa de contratos não assinados continua funcionando', async () => {
  const db = new FakeDb(baseTables([contract('c1', A), contract('c2', A, { contract_number: 'CTR-1700000000' })]));
  const res = await run(db);
  assert.equal(res.analyzedCount, 2);
  assert.equal(res.regeneratedCount, 2);
  assert.equal(res.skippedSignedCount, 0);
  assert.equal(res.errorCount, 0);
  assert.equal(db.row('contracts', 'c1').generated_html, '<html>EMPRESA A|c1|000000001/2026</html>');
  assert.match(db.row('contracts', 'c2').contract_number, /^\d{9}\/\d{4}$/, 'número legado corrigido');
});

test('contrato com status assinado é ignorado mesmo pelo SUPER_ADMIN', async () => {
  const db = new FakeDb(baseTables([contract('c1', A, { status: 'assinado' }), contract('c2', A)]));
  const res = await executeBulkRegenerate(new Request('http://localhost/api/regenerate', { method: 'POST' }), 'POST', {
    getRequestAuthUser: async () => ({ user: { id: 'sa' } as User, configError: null }),
    createAdminSupabase: () => ({ client: db.client(), configError: null }),
    assertSuperAdmin,
    refreshAllContractGeneratedHtml: (admin) => refreshAllContractGeneratedHtml(admin, { generateHtml: fakeHtml }),
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.analyzedCount, 2);
  assert.equal(res.body.regeneratedCount, 1);
  assert.equal(res.body.skippedSignedCount, 1);
  assert.equal(res.body.errorCount, 0);
  assert.equal(db.row('contracts', 'c1').generated_html, '<p>original c1</p>');
  assert.equal(contractWrites(db, 'c1').length, 0, 'nenhuma gravação no assinado');
});

test('contrato com assinatura SIGNED (espelho ou processo) é ignorado', async () => {
  const db = new FakeDb(baseTables(
    [
      contract('c1', A, { signature_status: 'SIGNED' }),
      contract('c2', A, { signature_status: 'PENDING' }),
      contract('c3', A, { signature_status: 'COMPLETED' }),
    ],
    { contract_signatures: [{ id: 's2', contract_id: 'c2', signature_status: 'SIGNED' }] },
  ));
  const res = await run(db);
  assert.equal(res.regeneratedCount, 0);
  assert.equal(res.skippedSignedCount, 3);
  assert.equal(res.skippedByReason.signed, 3);
  for (const id of ['c1', 'c2', 'c3']) assert.equal(contractWrites(db, id).length, 0, id);
});

test('contrato com PDF assinado ou data de assinatura é ignorado', async () => {
  const db = new FakeDb(baseTables([
    contract('c1', A, { pdf_signed_url: 'https://storage/signed.pdf' }),
    contract('c2', A, { signed_at: '2026-07-01T10:00:00Z', status: 'cancelado', signature_status: 'CLIENT_SIGNED' }),
  ]));
  const res = await run(db);
  assert.equal(res.skippedSignedCount, 2);
  assert.equal(db.row('contracts', 'c1').pdf_signed_url, 'https://storage/signed.pdf');
  assert.equal(db.writes.length, 0);
});

test('assinatura parcial, participante assinado e assinatura em andamento são preservados', async () => {
  const db = new FakeDb(baseTables(
    [
      contract('c1', A, { signature_status: 'PENDING' }),
      contract('c2', A, { signature_status: 'CLIENT_SIGNED' }),
      contract('c3', A, { signature_status: 'VIEWED' }),
    ],
    { contract_signature_parties: [{ id: 'p1', contract_id: 'c1', status: 'SIGNED', signed_at: '2026-12-01T00:00:00Z' }] },
  ));
  const res = await run(db);
  assert.equal(res.regeneratedCount, 0);
  assert.equal(res.skippedByReason.partially_signed, 2);
  assert.equal(res.skippedByReason.signature_in_progress, 1);
  assert.equal(res.skippedSignedCount, 2);
  assert.equal(res.skippedProtectedCount, 1);
  assert.equal(db.writes.length, 0);
});

test('lote misto: só os não assinados são regenerados e os totais fecham', async () => {
  const db = new FakeDb(baseTables([
    contract('c1', A),
    contract('c2', A, { status: 'assinado', signature_status: 'SIGNED' }),
    contract('c3', A),
    contract('c4', A, { pdf_signed_url: 'x.pdf' }),
    contract('c5', A, { is_current: false, status: 'superseded' }),
    contract('c6', A, { status: 'cancelado' }),
  ]));
  const res = await run(db);
  assert.equal(res.analyzedCount, 6);
  assert.equal(res.regeneratedCount, 2);
  assert.equal(res.skippedSignedCount, 2);
  assert.equal(res.skippedProtectedCount, 2);
  assert.equal(res.skippedByReason.historical_version, 1);
  assert.equal(res.skippedByReason.cancelled, 1);
  assert.equal(res.errorCount, 0);
  assert.equal(
    res.analyzedCount,
    res.regeneratedCount + res.skippedSignedCount + res.skippedProtectedCount + res.errorCount,
  );
  assert.deepEqual(
    [...new Set(db.writes.flatMap((w) => w.ids))].sort(),
    ['c1', 'c3'],
  );
});

test('assinatura concorrente: espelho muda no instante da gravação e o UPDATE não grava', async () => {
  const db = new FakeDb(baseTables([contract('c1', A)]));
  db.beforeUpdate = (d, ids) => {
    if (ids.includes('c1')) d.row('contracts', 'c1').signature_status = 'SIGNED';
  };
  const res = await run(db);
  assert.equal(res.regeneratedCount, 0);
  assert.equal(res.skippedSignedCount, 1);
  assert.equal(res.concurrentSignatureCount, 1);
  assert.equal(db.row('contracts', 'c1').generated_html, '<p>original c1</p>');
  assert.equal(db.row('contracts', 'c1').contract_number, '000000001/2026');
});

test('assinatura concorrente: contrato assinado durante a geração do HTML não chega a ser gravado', async () => {
  const db = new FakeDb(baseTables([contract('c1', A)]));
  db.onSelect = (d, table) => {
    if (table === 'companies') d.row('contracts', 'c1').status = 'assinado';
  };
  const res = await run(db);
  assert.equal(res.skippedSignedCount, 1);
  assert.equal(res.concurrentSignatureCount, 1);
  assert.equal(contractWrites(db, 'c1').length, 0);
});

test('assinatura concorrente: assinatura surge na gravação e o contrato vai para conferência manual, sem nova escrita', async () => {
  const db = new FakeDb(baseTables([contract('c1', A)]));
  db.beforeUpdate = (d, ids) => {
    if (ids.includes('c1') && d.tables.contract_signatures.length === 0) {
      d.tables.contract_signatures.push({ id: 's1', contract_id: 'c1', signature_status: 'CLIENT_SIGNED' });
    }
  };
  const res = await run(db);
  assert.equal(res.regeneratedCount, 0);
  assert.equal(res.concurrentSignatureCount, 1);
  assert.equal(res.errorCount, 1);
  assert.deepEqual(res.errors, [{ contractId: 'c1', message: 'CONCURRENT_SIGNATURE_REVIEW_REQUIRED' }]);
  assert.equal(contractWrites(db, 'c1').length, 1, 'nenhuma segunda gravação em contrato que passou a ter assinatura');
});

test('processo apenas aberto depois da gravação (sem assinatura) mantém a regeneração válida', async () => {
  const db = new FakeDb(baseTables([contract('c1', A)]));
  db.beforeUpdate = (d, ids) => {
    if (ids.includes('c1') && d.tables.contract_signatures.length === 0) {
      d.tables.contract_signatures.push({ id: 's1', contract_id: 'c1', signature_status: 'PENDING' });
    }
  };
  const res = await run(db);
  assert.equal(res.regeneratedCount, 1);
  assert.equal(res.errorCount, 0);
});

test('HTML, PDF, hashes e assinaturas de contratos assinados permanecem idênticos', async () => {
  const tables = baseTables(
    [
      contract('c1', A, { status: 'assinado', signature_status: 'SIGNED', signed_at: '2026-06-20T12:00:00Z', contract_number: 'CTR-antigo' }),
      contract('c2', B, { signature_status: 'SIGNED' }),
      contract('c3', A),
    ],
    {
      contract_signatures: [
        { id: 's1', contract_id: 'c1', signature_status: 'SIGNED', signature_hash: 'a'.repeat(64) },
        { id: 's2', contract_id: 'c2', signature_status: 'SIGNED', signature_hash: 'b'.repeat(64) },
      ],
      contract_signature_parties: [
        { id: 'p1', contract_id: 'c1', status: 'SIGNED', signed_at: '2026-06-20T12:00:00Z', signature_hash: 'c'.repeat(64) },
      ],
    },
  );
  const before = structuredClone({
    c1: tables.contracts[0],
    c2: tables.contracts[1],
    sig: tables.contract_signatures,
    parties: tables.contract_signature_parties,
  });
  const db = new FakeDb(tables);
  const res = await run(db);
  assert.equal(res.regeneratedCount, 1);
  assert.deepEqual(db.row('contracts', 'c1'), before.c1, 'contrato assinado byte a byte, inclusive número legado');
  assert.deepEqual(db.row('contracts', 'c2'), before.c2);
  assert.deepEqual(db.tables.contract_signatures, before.sig);
  assert.deepEqual(db.tables.contract_signature_parties, before.parties);
  assert.ok(db.writes.every((w) => w.table === 'contracts'), 'só grava em contracts');
});

test('revisão formal de vencimentos pendente: contrato de origem e nova versão intactos', async () => {
  const tables = baseTables(
    [
      contract('src', A, { status: 'assinado', signature_status: 'SIGNED' }),
      contract('new', A, { is_current: false, status: 'ativo' }),
      contract('nv2', A, { is_current: null }),
    ],
    {
      sale_contract_revisions: [
        { id: 'r1', source_contract_id: 'src', new_contract_id: 'new', status: 'AWAITING_SIGNATURE', new_html_hash: 'd'.repeat(64), source_html_hash: 'e'.repeat(64) },
        { id: 'r2', source_contract_id: 'src', new_contract_id: 'nv2', status: 'GENERATED' },
      ],
    },
  );
  const revisionsBefore = structuredClone(tables.sale_contract_revisions);
  const db = new FakeDb(tables);
  const res = await run(db);
  assert.equal(res.regeneratedCount, 0);
  assert.equal(res.skippedByReason.signed, 1);
  assert.equal(res.skippedByReason.contract_revision, 2);
  assert.equal(db.writes.length, 0);
  assert.deepEqual(db.tables.sale_contract_revisions, revisionsBefore);
});

test('isolamento entre empresas: cada HTML usa a própria empresa e o UPDATE filtra a empresa', async () => {
  const db = new FakeDb(baseTables([
    contract('a1', A, { contract_number: null }),
    contract('b1', B, { contract_number: null }),
    contract('a9', A, { contract_number: '000000007/2026', status: 'assinado' }),
  ]));
  const res = await run(db);
  assert.equal(res.regeneratedCount, 2);
  assert.ok(db.row('contracts', 'a1').generated_html.startsWith('<html>EMPRESA A|a1|'));
  assert.ok(db.row('contracts', 'b1').generated_html.startsWith('<html>EMPRESA B|b1|'));
  const year = new Date().getFullYear();
  const a9Year = '2026';
  assert.equal(
    db.row('contracts', 'a1').contract_number,
    String(year) === a9Year ? `000000008/${year}` : `000000001/${year}`,
    'sequência só da empresa A',
  );
  assert.equal(db.row('contracts', 'b1').contract_number, `000000001/${year}`, 'empresa B não herda a sequência de A');
  for (const w of db.writes) {
    const tenant = db.row('contracts', w.ids[0]).tenant_id;
    assert.ok(w.ids.every((id) => db.row('contracts', id).tenant_id === tenant), 'sem gravação cruzada');
  }
});

test('falha ao ler assinaturas interrompe o lote antes de qualquer gravação', async () => {
  const db = new FakeDb(baseTables([contract('c1', A), contract('c2', A)]));
  db.failSelect.add('contract_signatures');
  await assert.rejects(run(db), /BULK_REGENERATE_SIGNALS_FAILED/);
  assert.equal(db.writes.length, 0);
});

test('tabelas opcionais ausentes (participantes, revisões) não liberam contrato assinado', async () => {
  const db = new FakeDb(baseTables([contract('c1', A, { signature_status: 'SIGNED' }), contract('c2', A)]));
  delete (db.tables as Record<string, Row[] | undefined>).contract_signature_parties;
  const client = db.client();
  const original = client.from.bind(client);
  (client as any).from = (table: string) => {
    if (table === 'contract_signature_parties' || table === 'sale_contract_revisions') {
      return {
        select: () => ({ in: async () => ({ data: null, error: { message: 'relation "x" does not exist' } }) }),
      };
    }
    return original(table);
  };
  const res = await refreshAllContractGeneratedHtml(client, { generateHtml: fakeHtml });
  assert.equal(res.regeneratedCount, 1);
  assert.equal(res.skippedSignedCount, 1);
});

test('perfil OWNER e ADMIN não executam a regeneração em massa', async () => {
  for (const userId of ['owner', 'admin']) {
    const db = new FakeDb(baseTables([contract('c1', A)]));
    let refreshCalls = 0;
    const res = await executeBulkRegenerate(new Request('http://localhost/api/regenerate', { method: 'POST' }), 'POST', {
      getRequestAuthUser: async () => ({ user: { id: userId } as User, configError: null }),
      createAdminSupabase: () => ({ client: db.client(), configError: null }),
      assertSuperAdmin,
      refreshAllContractGeneratedHtml: async (admin) => {
        refreshCalls += 1;
        return refreshAllContractGeneratedHtml(admin, { generateHtml: fakeHtml });
      },
    });
    assert.equal(res.status, 403, userId);
    assert.equal(refreshCalls, 0, userId);
    assert.equal(db.writes.length, 0, userId);
  }
  assert.equal(isOwnerBlockedMapWriteRoute('/api/regenerate', 'POST'), true);
});

test('classificação reutiliza as regras oficiais de contrato assinado', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'bulkContractRegenerateGuard.ts'), 'utf8');
  assert.ok(src.includes('contractReplacementBlocked'));
  assert.ok(src.includes('isContractSignedForCadastralGuard'));
  assert.ok(src.includes('isSaleContractFullySigned'));
  assert.ok(src.includes('resolveCanonicalSaleSignatureStatus'));
  assert.equal(classifyBulkRegenerateContract({ status: 'Assinado' }).eligible, false);
  assert.equal(classifyBulkRegenerateContract({ status: 'ativo', signature_status: 'signed' }).eligible, false);
  assert.equal(classifyBulkRegenerateContract({ status: 'ativo', signature_status: 'EXPIRED' }).eligible, true);
  assert.equal(
    classifyBulkRegenerateContract(
      { status: 'ativo', signature_status: 'PENDING' },
      { processStatuses: ['CANCELLED', 'SIGNED'], signedParties: 0, inContractRevision: false },
    ).eligible,
    false,
  );
});

test('rotas individuais e edição de venda não foram alteradas por esta correção', () => {
  const root = path.join(__dirname, '..');
  const regen = fs.readFileSync(path.join(root, 'app/api/contracts/[id]/regenerate/route.ts'), 'utf8');
  assert.ok(regen.includes('SIGNED_CONTRACT_PRESERVED'));
  const integrity = fs.readFileSync(path.join(root, 'lib/saleEditContractIntegrity.ts'), 'utf8');
  assert.ok(integrity.includes('Nunca por conta recebedora isolada'));
  const route = fs.readFileSync(path.join(root, 'app/api/regenerate/route.ts'), 'utf8');
  assert.ok(route.includes("executeBulkRegenerate(request, 'POST'"));
});

async function main() {
  let failed = 0;
  for (const [name, fn] of tests) {
    try {
      await fn();
      console.log(`  ok  ${name}`);
    } catch (err) {
      failed += 1;
      console.log(`  FALHA  ${name}\n        ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  console.log(`\n${tests.length - failed} ok, ${failed} falha(s)`);
  if (failed > 0) process.exit(1);
}

void main();
