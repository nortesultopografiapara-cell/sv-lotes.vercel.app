import { buildManualFinanceReceiptCashMovement } from '@/lib/finance/cashMovementsSchema';
import {
  DEVELOP_PROJECT_REF,
  PRODUCTION_PROJECT_REF,
  resolveSupabaseProjectRef,
  RETIRED_DEVELOP_PROJECT_REF,
} from '@/lib/homolog/env';

export const SYNTHETIC_COMPANY_A = 'a1a1a1a1-a1a1-41a1-81a1-a1a1a1a1a1a1';
export const SYNTHETIC_COMPANY_B = 'b2b2b2b2-b2b2-42b2-82b2-b2b2b2b2b2b2';
export const SYNTHETIC_BROKER_USER_A = 'c3000005-0000-4000-8000-000000000005';
export const SYNTHETIC_ADMIN_A = 'c3000002-0000-4000-8000-000000000002';
export const SYNTHETIC_ADMIN_B = 'c3000003-0000-4000-8000-000000000003';

const ALLOWED_COMPANIES = new Set([SYNTHETIC_COMPANY_A, SYNTHETIC_COMPANY_B]);
const PROTECTED_COLUMNS = new Set(['id', 'tenant_id', 'company_id']);

export type SyntheticRow = {
  table: string;
  id: string;
  companyId: string;
  row: Record<string, unknown>;
};

export type SyntheticLink = {
  table: 'blocks';
  id: string;
  companyId: string;
  patch: { sale_id: string; customer_id: string; contract_id: string };
};

export type SyntheticWriteGate =
  | { mode: 'dry-run' }
  | { mode: 'write'; projectRef: string; companyIds: string[] }
  | { mode: 'refused'; reason: string };

function sid(prefix: 'd400' | 'd500', tail: string): string {
  const head = `${prefix}${tail.padStart(4, '0')}`.slice(0, 8);
  return `${head}-0000-4000-8000-${tail.padStart(12, '0')}`;
}

function square(seed: number): Record<string, unknown> {
  const x = seed;
  const y = seed;
  return {
    type: 'Polygon',
    coordinates: [
      [
        [x, y],
        [x + 0.0001, y],
        [x + 0.0001, y + 0.0001],
        [x, y + 0.0001],
        [x, y],
      ],
    ],
  };
}

export type SyntheticCompanySpec = {
  companyId: string;
  prefix: 'd400' | 'd500';
  label: 'A' | 'B';
  brokerUserId: string | null;
  actorUserId: string;
  available: number;
  reserved: number;
  sold: number;
  paid: number;
  pending: number;
  overdue: number;
};

export const SYNTHETIC_COMPANIES: SyntheticCompanySpec[] = [
  {
    companyId: SYNTHETIC_COMPANY_A,
    prefix: 'd400',
    label: 'A',
    brokerUserId: SYNTHETIC_BROKER_USER_A,
    actorUserId: SYNTHETIC_ADMIN_A,
    available: 80000,
    reserved: 90000,
    sold: 100000,
    paid: 20000,
    pending: 40000,
    overdue: 40000,
  },
  {
    companyId: SYNTHETIC_COMPANY_B,
    prefix: 'd500',
    label: 'B',
    brokerUserId: null,
    actorUserId: SYNTHETIC_ADMIN_B,
    available: 70000,
    reserved: 75000,
    sold: 85000,
    paid: 15000,
    pending: 35000,
    overdue: 35000,
  },
];

export function syntheticIds(spec: SyntheticCompanySpec) {
  const p = spec.prefix;
  return {
    project: sid(p, '1'),
    quadra: sid(p, '2'),
    soldLot: sid(p, '3'),
    customer: sid(p, '4'),
    sale: sid(p, '5'),
    contract: sid(p, '6'),
    pendingReceipt: sid(p, '7'),
    paidReceipt: sid(p, '8'),
    overdueReceipt: sid(p, '9'),
    cash: sid(p, 'a'),
    availableLot: sid(p, '11'),
    reservedLot: sid(p, '12'),
    broker: sid(p, '13'),
  };
}

function owned(companyId: string, row: Record<string, unknown>): Record<string, unknown> {
  return { ...row, tenant_id: companyId, company_id: companyId };
}

export function buildSyntheticMass(asOf = '2026-11-29'): {
  rows: SyntheticRow[];
  links: SyntheticLink[];
} {
  const rows: SyntheticRow[] = [];
  const links: SyntheticLink[] = [];
  for (const spec of SYNTHETIC_COMPANIES) {
    const ids = syntheticIds(spec);
    const contractNumber = `HMG-${spec.label}-0001`;
    rows.push({
      table: 'projects',
      id: ids.project,
      companyId: spec.companyId,
      row: owned(spec.companyId, {
        id: ids.project,
        name: `Empreendimento sintetico ${spec.label}`,
        city: 'Cidade Sintetica',
        uf: 'ZZ',
        status: 'ACTIVE',
      }),
    });
    const lots = [
      { id: ids.availableLot, number: '01', status: 'Disponível', price: spec.available, seed: spec.label === 'A' ? 1 : 4 },
      { id: ids.reservedLot, number: '02', status: 'Reservado', price: spec.reserved, seed: spec.label === 'A' ? 2 : 5 },
      { id: ids.soldLot, number: '03', status: 'Vendido', price: spec.sold, seed: spec.label === 'A' ? 3 : 6 },
    ];
    for (const lot of lots) {
      rows.push({
        table: 'blocks',
        id: lot.id,
        companyId: spec.companyId,
        row: owned(spec.companyId, {
          id: lot.id,
          project_id: ids.project,
          block_name: '01',
          name: '01',
          number: lot.number,
          lot_number: lot.number,
          status: lot.status,
          price: lot.price,
          area: 250,
          geometry: square(lot.seed),
        }),
      });
    }
    rows.push({
      table: 'customers',
      id: ids.customer,
      companyId: spec.companyId,
      row: owned(spec.companyId, {
        id: ids.customer,
        name: `CLIENTE SINTETICO ${spec.label}`,
        cpf_cnpj: `SYNTH-${spec.label}-D4000004`.replace('D400', spec.prefix.toUpperCase()),
        email: `cliente-${spec.label.toLowerCase()}@homolog-sv.example.invalid`,
        phone: null,
        address: 'Endereco sintetico, sem correspondencia real',
      }),
    });
    if (spec.brokerUserId) {
      rows.push({
        table: 'brokers',
        id: ids.broker,
        companyId: spec.companyId,
        row: owned(spec.companyId, {
          id: ids.broker,
          user_id: spec.brokerUserId,
          name: 'CORRETOR SINTETICO A',
          email: 'corretor@homolog-sv.example.invalid',
          commission_percent: 0,
          active: true,
          role: 'BROKER',
        }),
      });
    }
    rows.push({
      table: 'sales',
      id: ids.sale,
      companyId: spec.companyId,
      row: owned(spec.companyId, {
        id: ids.sale,
        project_id: ids.project,
        block_id: ids.soldLot,
        lot_id: ids.soldLot,
        customer_id: ids.customer,
        broker_id: spec.brokerUserId ? ids.broker : null,
        user_id: spec.actorUserId,
        block_number: '01',
        lot_number: '03',
        agreed_price: spec.sold,
        lot_price: spec.sold,
        total_value: spec.sold,
        down_payment: spec.paid,
        discount: 0,
        payment_type: 'Parcelado',
        installments_count: 3,
        status: 'ACTIVE',
        sale_date: `${asOf}T12:00:00.000Z`,
      }),
    });
    rows.push({
      table: 'contracts',
      id: ids.contract,
      companyId: spec.companyId,
      row: owned(spec.companyId, {
        id: ids.contract,
        sale_id: ids.sale,
        customer_id: ids.customer,
        project_id: ids.project,
        contract_number: contractNumber,
        status: 'rascunho',
        total_value: spec.sold,
      }),
    });
    const receipts = [
      { id: ids.paidReceipt, number: 1, amount: spec.paid, status: 'pago', due: '2026-11-01', paidAt: '2026-11-15T12:00:00.000Z' },
      { id: ids.pendingReceipt, number: 2, amount: spec.pending, status: 'pendente', due: '2026-12-29', paidAt: null },
      { id: ids.overdueReceipt, number: 3, amount: spec.overdue, status: 'pendente', due: '2026-10-29', paidAt: null },
    ];
    for (const receipt of receipts) {
      rows.push({
        table: 'finance_receipts',
        id: receipt.id,
        companyId: spec.companyId,
        row: owned(spec.companyId, {
          id: receipt.id,
          sale_id: ids.sale,
          customer_id: ids.customer,
          project_id: ids.project,
          block_id: ids.soldLot,
          broker_id: spec.brokerUserId ? ids.broker : null,
          installment_number: receipt.number,
          amount: receipt.amount,
          due_date: receipt.due,
          status: receipt.status,
          paid_amount: receipt.status === 'pago' ? receipt.amount : 0,
          paid_at: receipt.paidAt,
        }),
      });
    }
    rows.push({
      table: 'cash_movements',
      id: ids.cash,
      companyId: spec.companyId,
      row: {
        id: ids.cash,
        ...buildManualFinanceReceiptCashMovement({
          tenantId: spec.companyId,
          receiptId: ids.paidReceipt,
          amount: spec.paid,
          installmentNumber: 1,
          contractNumber,
          customerId: ids.customer,
          saleId: ids.sale,
          projectId: ids.project,
          userId: spec.actorUserId,
          paidAt: '2026-11-15T12:00:00.000Z',
        }),
      },
    });
    links.push({
      table: 'blocks',
      id: ids.soldLot,
      companyId: spec.companyId,
      patch: { sale_id: ids.sale, customer_id: ids.customer, contract_id: ids.contract },
    });
  }
  return { rows, links };
}

export function syntheticExpectedTotals(spec: SyntheticCompanySpec) {
  return {
    sold: spec.sold,
    received: spec.paid,
    open: spec.pending + spec.overdue,
    overdue: spec.overdue,
    cash: spec.paid,
    installments: spec.paid + spec.pending + spec.overdue,
  };
}

export function evaluateSyntheticWriteGate(input: {
  write: boolean;
  authorization: string | undefined;
  supabaseUrl: string | undefined;
  companyIds: string[];
}): SyntheticWriteGate {
  if (!input.write) return { mode: 'dry-run' };
  if (input.authorization !== 'authorized') {
    return { mode: 'refused', reason: 'escrita recusada: falta autorização explícita' };
  }
  const ref = resolveSupabaseProjectRef(input.supabaseUrl || '');
  if (ref === PRODUCTION_PROJECT_REF) {
    return { mode: 'refused', reason: 'escrita recusada: o projeto é Production' };
  }
  if (ref === RETIRED_DEVELOP_PROJECT_REF) {
    return { mode: 'refused', reason: 'escrita recusada: o projeto está aposentado' };
  }
  if (ref !== DEVELOP_PROJECT_REF) {
    return { mode: 'refused', reason: 'escrita recusada: o projeto não é o Develop' };
  }
  if (input.companyIds.length === 0 || input.companyIds.some((id) => !ALLOWED_COMPANIES.has(id))) {
    return { mode: 'refused', reason: 'escrita recusada: empresa fora das duas empresas de homologação' };
  }
  return { mode: 'write', projectRef: ref, companyIds: input.companyIds };
}

export type ExistingSyntheticRow = {
  id: string;
  tenant_id?: string | null;
  company_id?: string | null;
  sale_id?: string | null;
};

export type SyntheticDb = {
  findById(table: string, id: string): Promise<ExistingSyntheticRow | null>;
  insert(table: string, row: Record<string, unknown>): Promise<{ message: string } | null>;
  linkSoldLot(
    id: string,
    companyId: string,
    patch: SyntheticLink['patch'],
  ): Promise<{ message: string } | null>;
};

function ownerOf(row: ExistingSyntheticRow): string {
  return String(row.tenant_id || row.company_id || '');
}

function missingColumn(message: string): string | null {
  return (
    message.match(/Could not find the '(\w+)' column/i)?.[1] ||
    message.match(/column (?:[\w]+\.)?["']?(\w+)["']? does not exist/i)?.[1] ||
    null
  );
}

export async function applySyntheticMass(
  db: SyntheticDb,
  plan = buildSyntheticMass(),
): Promise<{ inserted: number; skipped: number; linked: number; stoppedAt: string | null; error: string | null }> {
  let inserted = 0;
  let skipped = 0;
  let linked = 0;
  for (const item of plan.rows) {
    const existing = await db.findById(item.table, item.id);
    if (existing) {
      if (ownerOf(existing) !== item.companyId) {
        return {
          inserted,
          skipped,
          linked,
          stoppedAt: `${item.table}:${item.id}`,
          error: 'id reservado pertence a outra empresa',
        };
      }
      skipped += 1;
      continue;
    }
    let payload = { ...item.row };
    let error = await db.insert(item.table, payload);
    for (let attempt = 0; error && attempt < 4; attempt += 1) {
      const column = missingColumn(error.message);
      if (!column || PROTECTED_COLUMNS.has(column) || !(column in payload)) break;
      const next = { ...payload };
      delete next[column];
      payload = next;
      error = await db.insert(item.table, payload);
    }
    if (error) {
      return {
        inserted,
        skipped,
        linked,
        stoppedAt: `${item.table}:${item.id}`,
        error: error.message,
      };
    }
    inserted += 1;
  }
  for (const link of plan.links) {
    const existing = await db.findById(link.table, link.id);
    if (!existing || ownerOf(existing) !== link.companyId) {
      return {
        inserted,
        skipped,
        linked,
        stoppedAt: `${link.table}:${link.id}`,
        error: 'lote vendido não pertence à empresa sintética',
      };
    }
    if (existing.sale_id && existing.sale_id !== link.patch.sale_id) {
      return {
        inserted,
        skipped,
        linked,
        stoppedAt: `${link.table}:${link.id}`,
        error: 'lote vendido já aponta para outra venda',
      };
    }
    if (existing.sale_id === link.patch.sale_id) {
      skipped += 1;
      continue;
    }
    const error = await db.linkSoldLot(link.id, link.companyId, link.patch);
    if (error) {
      return { inserted, skipped, linked, stoppedAt: `${link.table}:${link.id}`, error: error.message };
    }
    linked += 1;
  }
  return { inserted, skipped, linked, stoppedAt: null, error: null };
}
