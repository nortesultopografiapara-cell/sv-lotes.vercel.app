/**
 * Homologação Develop da função apply_sale_edit_finance.
 * Projeto permitido: hoynysmynxncdlptuzub.
 * Não usa Production, não estorna pagamento e não chama o Asaas.
 * A venda sintética é desfeita com ROLLBACK.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { generateRecantoPrimaveraContract } from '../../lib/recantoPrimaveraContractTemplate';
import { buildLegacyRegularizedSignalContractSchedule } from '../../lib/recantoSeparateSignalContract';

const DEVELOP = 'hoynysmynxncdlptuzub';
const FORBIDDEN = ['aezktedncttwpqeunjej', 'zumwvcxgrpxggyxomzic'];
const MIGRATION = '20261217120000_apply_sale_edit_finance_idempotent_schedule_group.sql';
const MARK_OPEN = 'HOMOLOG-RECANTO-20261217-ABERTO';
const MARK_SIGNED = 'HOMOLOG-RECANTO-20261217-ASSINADO';
const ROOT = path.resolve(__dirname, '..', '..');
const OUT_DIR = path.join(ROOT, 'auditoria-recanto-krislayne-2026-12-17');

type Row = Record<string, unknown>;
type PgClient = {
  connect: () => Promise<void>;
  query: (sql: string, params?: unknown[]) => Promise<{ rows: Row[] }>;
  end: () => Promise<void>;
};

function safe(value: unknown): string {
  return String(value || '')
    .replace(/postgres(?:ql)?:\/\/\S+/gi, '[conexao]')
    .replace(/eyJ[A-Za-z0-9_-]{10,}/g, '[token]')
    .replace(/password=\S+/gi, 'password=[oculto]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 400);
}

function projectRefFromPostgresUrl(url: string): string | null {
  if (FORBIDDEN.some((ref) => url.includes(ref))) {
    const hit = FORBIDDEN.find((ref) => url.includes(ref));
    return hit || 'forbidden';
  }
  try {
    const parsed = new URL(url.replace(/^postgresql:/i, 'postgres:'));
    const host = parsed.hostname.toLowerCase();
    const direct = host.match(/^db\.([a-z0-9]+)\.supabase\.co$/i);
    if (direct) return direct[1];
    const user = decodeURIComponent(parsed.username || '');
    const pooled = user.match(/postgres\.([a-z0-9]+)/i);
    return pooled ? pooled[1] : null;
  } catch {
    return null;
  }
}

async function loadDevelopDatabaseUrl(): Promise<{ url: string; source: string }> {
  const authPath =
    process.env.VERCEL_AUTH_PATH ||
    'C:/Users/User/AppData/Roaming/xdg.data/com.vercel.cli/auth.json';
  if (!fs.existsSync(authPath)) throw new Error('vercel auth ausente');
  const auth = JSON.parse(fs.readFileSync(authPath, 'utf8')) as { token?: string };
  if (!auth.token) throw new Error('vercel auth ausente');
  const projectId = 'prj_qpba9orEU4kJNRHqMLVM1Khp3GIP';
  const teamId = 'team_7jp77YTKiW1qD1isL34N4SJK';
  const keys = ['DATABASE_URL', 'DIRECT_URL', 'SUPABASE_DB_URL', 'POSTGRES_URL', 'POSTGRES_URL_NON_POOLING', 'POSTGRES_PRISMA_URL'];
  const seen: string[] = [];
  for (const target of ['development', 'preview']) {
    const response = await fetch(
      `https://api.vercel.com/v9/projects/${projectId}/env?decrypt=true&target=${target}&teamId=${teamId}`,
      { headers: { Authorization: `Bearer ${auth.token}` } },
    );
    seen.push(`${target}:${response.status}`);
    if (!response.ok) continue;
    const data = (await response.json()) as { envs?: Array<{ key?: string; value?: string }> };
    for (const item of data.envs || []) {
      if (!item.key || !keys.includes(item.key) || !item.value || item.value === '[SENSITIVE]') continue;
      if (!/^postgres(ql)?:\/\//i.test(item.value)) continue;
      const ref = projectRefFromPostgresUrl(item.value);
      if (ref === DEVELOP) return { url: item.value, source: `${target}:${item.key}` };
      if (ref && FORBIDDEN.includes(ref)) {
        throw new Error(`conexao recusada: ${item.key} aponta para ${ref}`);
      }
    }
  }
  throw new Error(`sem database url do Develop (${seen.join(',')})`);
}

function splitMigration(sql: string): string[] {
  const end = sql.indexOf('\n$$;');
  if (end < 0) throw new Error('migration sem fechamento da função');
  const create = sql.slice(0, end + '\n$$;'.length).trim();
  if (!create.startsWith('--') || !create.includes('CREATE OR REPLACE FUNCTION public.apply_sale_edit_finance')) {
    throw new Error('migration fora do formato esperado');
  }
  if (/\bDROP\s+TABLE\b/i.test(sql) || /\bTRUNCATE\b/i.test(sql)) {
    throw new Error('migration contém DROP TABLE ou TRUNCATE');
  }
  const rest = sql
    .slice(end + '\n$$;'.length)
    .split(/;\s*(?:\r?\n|$)/)
    .map((part) => part.trim())
    .filter((part) => part && !part.startsWith('--'))
    .map((part) => `${part};`);
  return [create, ...rest];
}

async function columnMap(client: PgClient, table: string): Promise<Array<{ column_name: string; data_type: string; is_nullable: string; column_default: string | null }>> {
  const result = await client.query(
    `select column_name, data_type, is_nullable, column_default
     from information_schema.columns
     where table_schema = 'public' and table_name = $1
     order by ordinal_position`,
    [table],
  );
  return result.rows as Array<{ column_name: string; data_type: string; is_nullable: string; column_default: string | null }>;
}

async function insertDynamic(client: PgClient, table: string, values: Row): Promise<void> {
  const columns = await columnMap(client, table);
  const row: Row = { ...values };
  for (const column of columns) {
    if (row[column.column_name] !== undefined) continue;
    if (column.is_nullable === 'YES' || column.column_default) continue;
    const type = column.data_type;
    if (type === 'uuid') row[column.column_name] = values.tenant_id || values.company_id || values.id;
    else if (type.includes('timestamp')) row[column.column_name] = new Date().toISOString();
    else if (type === 'date') row[column.column_name] = '2027-01-10';
    else if (type === 'boolean') row[column.column_name] = false;
    else if (['integer', 'bigint', 'smallint', 'numeric', 'double precision', 'real'].includes(type)) row[column.column_name] = 0;
    else if (type === 'jsonb' || type === 'json') row[column.column_name] = {};
    else row[column.column_name] = 'homolog-recanto';
  }
  const names = columns.map((column) => column.column_name).filter((name) => row[name] !== undefined);
  const params = names.map((name) => row[name]);
  const sql = `insert into public.${table} (${names.map((name) => `"${name}"`).join(', ')})
    values (${names.map((_, index) => `$${index + 1}`).join(', ')})`;
  await client.query(sql, params);
}

async function cloneStructure(client: PgClient, table: string, whereSql: string, params: unknown[], overrides: Row): Promise<Row> {
  const sample = await client.query(`select * from public.${table} where ${whereSql} limit 1`, params);
  const source = sample.rows[0];
  if (!source) throw new Error(`sem linha modelo em ${table}`);
  const row: Row = { ...source, ...overrides };
  for (const key of ['sale_create_request_key', 'separate_signal_request_key']) {
    if (key in row && overrides[key] === undefined) row[key] = null;
  }
  await insertDynamic(client, table, row);
  return row;
}

function messageOf(error: unknown): string {
  return safe((error as { message?: string })?.message || error);
}

async function expectRaise(client: PgClient, sql: string, params: unknown[], needle: string): Promise<string> {
  const point = `sp_${Math.random().toString(16).slice(2)}`;
  await client.query(`SAVEPOINT ${point}`);
  try {
    await client.query(sql, params);
    await client.query(`ROLLBACK TO SAVEPOINT ${point}`);
    throw new Error(`a chamada deveria falhar com: ${needle}`);
  } catch (error) {
    const message = messageOf(error);
    if (message.startsWith('a chamada deveria falhar')) throw error;
    await client.query(`ROLLBACK TO SAVEPOINT ${point}`);
    if (!message.includes(needle)) throw new Error(`mensagem inesperada: ${message}`);
    return message;
  }
}

async function runIntegrated(client: PgClient): Promise<Row> {
  const admin = await client.query(
    `select id, tenant_id, role
     from public.users
     where lower(email) = 'admin-a@homolog-sv.example.invalid'
        or (
          upper(coalesce(role, '')) in ('ADMIN', 'ADMIN_EMPRESA', 'COMPANY_ADMIN')
          and lower(coalesce(status, 'active')) not in ('inactive', 'inativo', 'disabled', 'bloqueado')
        )
     order by case when lower(email) = 'admin-a@homolog-sv.example.invalid' then 0 else 1 end
     limit 1`,
  );
  const user = admin.rows[0];
  if (!user?.id || !user.tenant_id) throw new Error('administrador de teste ausente no Develop');
  await client.query(`select set_config('request.jwt.claim.sub', $1, true)`, [String(user.id)]);
  await client.query(`select set_config('request.jwt.claim.role', 'authenticated', true)`);
  await client.query(`select set_config('request.jwt.claims', $1, true)`, [
    JSON.stringify({ sub: String(user.id), role: 'authenticated' }),
  ]);
  const uid = await client.query(`select auth.uid() as uid`);
  if (String(uid.rows[0]?.uid || '') !== String(user.id)) {
    throw new Error('auth.uid nao assumiu o administrador da transação de teste');
  }

  const triggers = await client.query(
    `select p.proname
     from pg_trigger t
     join pg_class c on c.oid = t.tgrelid
     join pg_proc p on p.oid = t.tgfoid
     where c.relname in ('sales', 'finance_receipts', 'contracts', 'company_asaas_charges')
       and not t.tgisinternal
       and pg_get_functiondef(p.oid) ~* 'pg_net|http_request|net\\.http|supabase_functions'`,
  );
  if (triggers.rows.length) {
    throw new Error(`gatilho externo encontrado: ${triggers.rows.map((row) => row.proname).join(',')}`);
  }

  const saleId = crypto.randomUUID();
  const signedSaleId = crypto.randomUUID();
  const openContractId = crypto.randomUUID();
  const signedContractId = crypto.randomUUID();
  const sale = await cloneStructure(
    client,
    'sales',
    'tenant_id = $1',
    [user.tenant_id],
    {
      id: saleId,
      tenant_id: user.tenant_id,
      contract_id: null,
      signal_schedule_mode: null,
      installment_definition_mode: 'FIXED_AMOUNT',
      regular_installment_amount: 597,
      has_residual_installment: true,
      residual_installment_amount: 279.99,
      installments_count: 2,
      total_value: 1473.99,
      agreed_price: 1473.99,
      signal_contract_value: 3500,
      signal_paid_at_sale: 1500,
      signal_remaining_value: 2000,
      signal_remaining_installments: 0,
      sale_create_request_key: null,
      separate_signal_request_key: null,
    },
  );
  const companyId = sale.company_id || user.tenant_id;
  await cloneStructure(
    client,
    'sales',
    'id = $1',
    [saleId],
    {
      id: signedSaleId,
      contract_id: null,
      sale_create_request_key: null,
      separate_signal_request_key: null,
    },
  );

  const receipt = async (
    id: string,
    targetSale: string,
    number: number,
    amount: number,
    group: string | null,
    status: string,
    paidAt: string | null,
  ) => {
    await insertDynamic(client, 'finance_receipts', {
      id,
      tenant_id: user.tenant_id,
      company_id: companyId,
      sale_id: targetSale,
      installment_number: number,
      amount,
      due_date: '2027-01-10',
      status,
      paid_amount: paidAt ? amount : null,
      paid_at: paidAt,
      schedule_group: group,
    });
  };
  const paidAt = '2026-12-01T12:00:00.000Z';
  const signal0 = crypto.randomUUID();
  const signal1 = crypto.randomUUID();
  const lot1 = crypto.randomUUID();
  const residual = crypto.randomUUID();
  const foreignReceipt = crypto.randomUUID();
  const charged = crypto.randomUUID();
  await receipt(signal0, saleId, 0, 1500, 'SIGNAL', 'pago', paidAt);
  await receipt(signal1, saleId, 1, 666.67, 'SIGNAL', 'pago', paidAt);
  await receipt(lot1, saleId, 1, 597, 'LOT', 'pendente', null);
  await receipt(residual, saleId, 2, 279.99, null, 'pendente', null);
  await receipt(charged, saleId, 3, 597, 'LOT', 'pendente', null);
  await receipt(foreignReceipt, signedSaleId, 1, 597, 'LOT', 'pendente', null);

  await cloneStructure(client, 'contracts', 'tenant_id = $1', [user.tenant_id], {
    id: openContractId,
    tenant_id: user.tenant_id,
    company_id: companyId,
    sale_id: saleId,
    contract_number: MARK_OPEN,
    status: 'ativo',
    signature_status: null,
    pdf_signed_url: null,
    pdf_url: null,
    is_current: true,
    needs_regenerar: false,
    version: 1,
    regenerated_from: null,
  });
  await cloneStructure(client, 'contracts', 'id = $1', [openContractId], {
    id: signedContractId,
    sale_id: signedSaleId,
    contract_number: MARK_SIGNED,
    status: 'assinado',
    signature_status: 'SIGNED',
    pdf_signed_url: null,
    is_current: true,
    needs_regenerar: false,
    version: 1,
    regenerated_from: null,
  });

  const before = await client.query(
    `select id, amount, paid_amount, paid_at, status from public.finance_receipts where sale_id = $1 order by installment_number, schedule_group nulls last`,
    [saleId],
  );
  const saleRow = await client.query(`select * from public.sales where id = $1`, [saleId]);
  const legacy = buildLegacyRegularizedSignalContractSchedule({
    sale: saleRow.rows[0] as Record<string, unknown>,
    receipts: before.rows,
  });
  const beforeJson = JSON.stringify(before.rows);
  const html = generateRecantoPrimaveraContract({
    tenant: { name: 'Vendedora Ficticia', contract_model: 'RECANTO_PRIMAVERA', city: 'Parauapebas', state: 'PA' },
    customer: { name: 'Compradora Ficticia', document: '12345678901', city: 'Parauapebas', state: 'PA' },
    project: { name: 'Empreendimento Ficticio', city: 'Parauapebas', uf: 'PA' },
    block: { quadra: '01', lot: '29', area: 250 },
    sale: saleRow.rows[0] as Record<string, unknown>,
    financeReceipts: before.rows,
    contractDate: '2026-12-17',
  }).replace(/\u00a0/g, ' ');
  const afterHtml = await client.query(
    `select id, amount, paid_amount, paid_at, status from public.finance_receipts where sale_id = $1 order by installment_number, schedule_group nulls last`,
    [saleId],
  );
  if (JSON.stringify(afterHtml.rows) !== beforeJson) {
    throw new Error('a geração local do contrato alterou os recebíveis lidos');
  }

  const call = `select public.apply_sale_edit_finance($1::uuid, $2::jsonb, $3::jsonb, $4::uuid[], $5::jsonb) as result`;
  const first = await client.query(call, [
    saleId,
    JSON.stringify({ installment_definition_mode: 'FIXED_AMOUNT', regular_installment_amount: 597 }),
    JSON.stringify([{ id: lot1, amount: 599.3, due_date: '2027-02-10' }]),
    [],
    JSON.stringify([]),
  ]);
  const firstResult = first.rows[0]?.result as Row;
  const paidStill = await client.query(
    `select paid_amount, paid_at, status, amount from public.finance_receipts where id = $1`,
    [signal0],
  );
  const lotNow = await client.query(
    `select amount, due_date, paid_at from public.finance_receipts where id = $1`,
    [lot1],
  );
  const regenFlag = await client.query(
    `select needs_regenerar, status, signature_status from public.contracts where id = $1`,
    [openContractId],
  );
  const repeat = await client.query(call, [
    saleId,
    JSON.stringify({}),
    JSON.stringify([{ id: lot1, amount: 599.3, due_date: '2027-02-10' }]),
    [],
    JSON.stringify([]),
  ]);
  const countBeforeInsert = await client.query(
    `select count(*)::int as total from public.finance_receipts where sale_id = $1`,
    [saleId],
  );
  await client.query(call, [
    saleId,
    JSON.stringify({}),
    JSON.stringify([]),
    [],
    JSON.stringify([{ installment_number: 9, amount: 10, due_date: '2027-09-10', schedule_group: 'LOT', status: 'pendente' }]),
  ]);
  const duplicate = await expectRaise(
    client,
    call,
    [saleId, JSON.stringify({}), JSON.stringify([]), [], JSON.stringify([{ installment_number: 9, amount: 10, due_date: '2027-09-10', schedule_group: 'LOT', status: 'pendente' }])],
    'A parcela já existe',
  );
  const countAfterDuplicate = await client.query(
    `select count(*)::int as total from public.finance_receipts where sale_id = $1`,
    [saleId],
  );
  const both = await expectRaise(
    client,
    call,
    [saleId, JSON.stringify({}), JSON.stringify([{ id: residual, amount: 200 }]), [residual], JSON.stringify([])],
    'A mesma parcela não pode ser atualizada e removida',
  );
  const foreign = await expectRaise(
    client,
    call,
    [saleId, JSON.stringify({}), JSON.stringify([{ id: foreignReceipt, amount: 10 }]), [], JSON.stringify([])],
    'Parcela informada não pertence a esta venda',
  );
  const paidDelete = await expectRaise(
    client,
    call,
    [saleId, JSON.stringify({}), JSON.stringify([]), [signal0], JSON.stringify([])],
    'Parcela protegida não pode ser removida',
  );
  const paidUpdate = await expectRaise(
    client,
    call,
    [saleId, JSON.stringify({}), JSON.stringify([{ id: signal1, amount: 1 }]), [], JSON.stringify([])],
    'Parcela paga ou com cobrança bancária não pode ser alterada',
  );
  const settle = await expectRaise(
    client,
    call,
    [saleId, JSON.stringify({}), JSON.stringify([{ id: residual, status: 'pago' }]), [], JSON.stringify([])],
    'A edição da venda não quita parcela',
  );
  await insertDynamic(client, 'company_asaas_charges', {
    id: crypto.randomUUID(),
    company_id: companyId,
    sale_id: saleId,
    installment_id: charged,
    asaas_payment_id: `homolog-local-${charged}`,
    billing_type: 'PIX',
    status: 'PENDING',
    value: 597,
    due_date: '2027-03-10',
    raw_payload: { homolog: true, sent_to_asaas: false },
  });
  const chargedBlock = await expectRaise(
    client,
    call,
    [saleId, JSON.stringify({}), JSON.stringify([{ id: charged, amount: 10 }]), [], JSON.stringify([])],
    'Parcela paga ou com cobrança bancária não pode ser alterada',
  );
  const signedDue = await client.query(
    `select due_date from public.finance_receipts where id = $1`,
    [foreignReceipt],
  );
  const signedBlock = await expectRaise(
    client,
    call,
    [signedSaleId, JSON.stringify({ first_installment_due_date: '2027-05-10' }), JSON.stringify([]), [], JSON.stringify([])],
    'contrato desta venda já está assinado',
  );
  const signedDueAfter = await client.query(
    `select due_date from public.finance_receipts where id = $1`,
    [foreignReceipt],
  );
  const signedFlag = await client.query(
    `select needs_regenerar, status, signature_status from public.contracts where id = $1`,
    [signedContractId],
  );
  const cash = await client.query(
    `select count(*)::int as total from public.cash_movements where sale_id = $1`,
    [saleId],
  );

  return {
    adminRole: String(user.role || ''),
    legacyRecognized: legacy != null,
    htmlHasSignalBalance: html.includes('666,67'),
    htmlHasFixedMode: html.includes('597,00') && html.includes('279,99'),
    htmlHasEmptyRange: html.includes('1 a 0') || html.includes('parcelado em 0'),
    htmlHasByCountAverage: html.includes('599,30'),
    receiptsUnchangedByHtml: true,
    firstOk: firstResult?.ok === true,
    firstReplayed: firstResult?.replayed === true,
    paidAmountPreserved: Number(paidStill.rows[0]?.paid_amount) === 1500,
    paidAtPreserved: String(paidStill.rows[0]?.paid_at || '').includes('2026-12-01'),
    paidStatusPreserved: String(paidStill.rows[0]?.status) === 'pago',
    openAmountChanged: Number(lotNow.rows[0]?.amount) === 599.3,
    openDueChanged: String(lotNow.rows[0]?.due_date || '').startsWith('2027-02-10'),
    openPaidAtStillNull: lotNow.rows[0]?.paid_at == null,
    unsignedNeedsRegenerar: regenFlag.rows[0]?.needs_regenerar === true,
    repeatOk: (repeat.rows[0]?.result as Row | undefined)?.ok === true,
    countBeforeInsert: countBeforeInsert.rows[0]?.total,
    countAfterRejectedDuplicate: countAfterDuplicate.rows[0]?.total,
    duplicate,
    both,
    foreign,
    paidDelete,
    paidUpdate,
    settle,
    chargedBlock,
    signedBlock,
    signedDuePreserved: String(signedDue.rows[0]?.due_date || '') === String(signedDueAfter.rows[0]?.due_date || ''),
    signedNeedsRegenerar: signedFlag.rows[0]?.needs_regenerar === true,
    signedStatus: signedFlag.rows[0]?.status,
    cashMovementsCreated: cash.rows[0]?.total,
  };
}

async function main(): Promise<void> {
  const db = await loadDevelopDatabaseUrl();
  const ref = projectRefFromPostgresUrl(db.url);
  if (ref !== DEVELOP) throw new Error(`ref recusado: ${ref || 'null'}`);
  const require = createRequire(__filename);
  const { Client } = require('pg') as { Client: new (config: { connectionString: string; ssl: { rejectUnauthorized: boolean } }) => PgClient };
  const client = new Client({ connectionString: db.url, ssl: { rejectUnauthorized: false } });
  await client.connect();
  let began = false;
  const report: Row = { source: db.source, ref: DEVELOP, migration: MIGRATION };
  try {
    const column = await client.query(
      `select 1 from information_schema.columns
       where table_schema = 'public' and table_name = 'finance_receipts' and column_name = 'schedule_group'`,
    );
    report.scheduleGroupExists = column.rows.length === 1;
    if (!report.scheduleGroupExists) throw new Error('schedule_group ausente no Develop; migration não aplicada');
    const previous = await client.query(
      `select md5(pg_get_functiondef(p.oid)) as hash, pg_get_functiondef(p.oid) as def
       from pg_proc p
       join pg_namespace n on n.oid = p.pronamespace
       where n.nspname = 'public' and p.proname = 'apply_sale_edit_finance'`,
    );
    if (!previous.rows[0]?.def) throw new Error('função atual ausente; snapshot não foi feito e a migration não foi aplicada');
    fs.mkdirSync(OUT_DIR, { recursive: true });
    const snapshotPath = path.join(OUT_DIR, 'develop-snapshot-apply_sale_edit_finance.sql');
    fs.writeFileSync(
      snapshotPath,
      `-- Snapshot Develop ${DEVELOP} antes de ${MIGRATION}\n-- Restaurar este arquivo reverte somente a função.\n\n${String(previous.rows[0].def)};\n`,
      'utf8',
    );
    report.snapshotHash = previous.rows[0].hash;
    report.snapshotBytes = String(previous.rows[0].def).length;

    const sql = fs.readFileSync(path.join(ROOT, 'supabase', 'migrations', MIGRATION), 'utf8');
    for (const statement of splitMigration(sql)) {
      await client.query(statement);
    }
    const applied = await client.query(
      `select md5(pg_get_functiondef(p.oid)) as hash,
              position('reexecucao=' in pg_get_functiondef(p.oid)) > 0 as has_replay,
              position('A mesma parcela não pode ser atualizada e removida' in pg_get_functiondef(p.oid)) > 0 as has_both
       from pg_proc p
       join pg_namespace n on n.oid = p.pronamespace
       where n.nspname = 'public' and p.proname = 'apply_sale_edit_finance'`,
    );
    report.appliedHash = applied.rows[0]?.hash;
    report.hasReplayMarker = applied.rows[0]?.has_replay === true;
    report.hasBothMarker = applied.rows[0]?.has_both === true;
    if (!report.hasReplayMarker || !report.hasBothMarker) {
      throw new Error('a função aplicada não contém os marcadores da correção');
    }

    await client.query('BEGIN');
    began = true;
    report.integrated = await runIntegrated(client);
  } catch (error) {
    report.ok = false;
    report.error = messageOf(error);
  } finally {
    if (began) {
      try { await client.query('ROLLBACK'); } catch { /* a transação já pode ter sido encerrada */ }
    }
    const leftover = await client.query(
      `select count(*)::int as total from public.contracts where contract_number in ($1, $2)`,
      [MARK_OPEN, MARK_SIGNED],
    );
    report.syntheticContractsLeft = leftover.rows[0]?.total ?? null;
    report.ok = report.ok !== false && report.syntheticContractsLeft === 0 && report.hasBothMarker === true;
    await client.end();
  }
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(path.join(OUT_DIR, 'develop-homolog-edicao-financeira.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  console.log(JSON.stringify(report, null, 2));
  if (report.ok !== true) process.exit(1);
}

main().catch((error) => {
  console.error(safe(error instanceof Error ? error.message : error));
  process.exit(1);
});
