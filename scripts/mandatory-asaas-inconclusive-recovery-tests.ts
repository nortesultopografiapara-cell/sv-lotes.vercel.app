/**
 * Emissão Asaas sem resposta: recuperação, retomada e contadores. Sem banco, sem Asaas e sem boleto real.
 * npx tsx scripts/mandatory-asaas-inconclusive-recovery-tests.ts
 */

import { readFileSync } from 'node:fs';
import { applyFixtureProductionOutboundEnv } from './fakes/productionOutboundEnv';

applyFixtureProductionOutboundEnv();
import { resolve } from 'node:path';
import {
  ASAAS_CHARGE_ATTEMPT_LEASE_MS,
  ASAAS_CHARGE_ATTEMPT_SETTLE_MS,
  AsaasChargeAttemptInconclusiveError,
  AsaasChargeDivergentError,
  AsaasChargeAttemptInFlightError,
  isAsaasChargeAttemptPending,
  isInconclusiveAsaasCreateError,
  recoverAsaasChargeAttempt,
  runGuardedAsaasCreate,
  type AsaasAttemptRecoveryPorts,
  type AsaasChargeAttemptRow,
  type GuardedAsaasCreatePorts,
} from '../lib/finance/asaasChargeAttempt';
import {
  ASAAS_COMPANY_HTTP_READ_TIMEOUT_MS,
  ASAAS_COMPANY_HTTP_WRITE_TIMEOUT_MS,
  AsaasCompanyHttpError,
  asaasCompanyFetch,
  asaasRateLimitRetryAfterMs,
  isActiveAsaasPaymentStatus,
  parseRetryAfterMs,
} from '../lib/finance/asaasCompanyClient';
import { selectAsaasPaymentForInstallment } from '../lib/finance/asaasChargeMatch';
import {
  buildSaleChargesSummaryFromRows,
  type SaleChargeInstallmentRow,
} from '../lib/finance/saleChargesShared';
import type { CompanyAsaasChargeResponse } from '../lib/finance/companyAsaasChargeTypes';

const COMPANY_A = '33333333-3333-4333-8333-333333333333';
const COMPANY_B = '44444444-4444-4444-8444-444444444444';

function assert(condition: unknown, message: string) {
  if (!condition) throw new Error(message);
}

async function expectReject(promise: Promise<unknown>, ctor: new (...args: never[]) => Error, label: string) {
  try {
    await promise;
  } catch (err) {
    assert(err instanceof ctor, `${label}: esperado ${ctor.name}, veio ${err instanceof Error ? err.name : err}`);
    return;
  }
  throw new Error(`${label}: deveria rejeitar com ${ctor.name}`);
}

/** Tabela company_asaas_charge_attempts em memória, com as mesmas condições do repositório. */
class MemoryAttempts {
  rows = new Map<string, AsaasChargeAttemptRow>();
  key(companyId: string, installmentId: string) {
    return `${companyId}:${installmentId}`;
  }
}

/** Asaas falso: cobranças por (conta, externalReference). */
class FakeAsaas {
  payments = new Map<string, { id: string; account: string; visibleAt?: number }>();
  creates = 0;
  seq = 0;
  nextCreate: 'ok' | 'lost_request' | 'lost_response' = 'ok';
  lookupFails = false;
  /** Atraso entre criar e aparecer na listagem por referência. */
  visibilityDelayMs = 0;
  clock: Clock | null = null;
  find(account: string, ref: string) {
    if (this.lookupFails) throw new Error('fetch failed');
    const p = this.payments.get(`${account}:${ref}`);
    if (p && p.visibleAt != null && this.clock && this.clock.t < p.visibleAt) return null;
    return p ? { id: p.id } : null;
  }
  create(account: string, ref: string) {
    const mode = this.nextCreate;
    this.nextCreate = 'ok';
    if (mode === 'lost_request') throw new Error('Asaas Company timeout após 60s (POST)');
    this.creates += 1;
    this.seq += 1;
    const id = `pay_${this.seq}`;
    const visibleAt = this.clock ? this.clock.t + this.visibilityDelayMs : undefined;
    this.payments.set(`${account}:${ref}`, { id, account, visibleAt });
    if (mode === 'lost_response') throw new Error('Asaas Company timeout após 60s (POST)');
    return { id };
  }
}

type Clock = { t: number };

function ports(
  db: MemoryAttempts,
  asaas: FakeAsaas,
  clock: Clock,
  companyId: string,
  installmentId: string,
  account = `acct-${companyId}`,
): GuardedAsaasCreatePorts<{ id: string }> & AsaasAttemptRecoveryPorts {
  const key = db.key(companyId, installmentId);
  let token = 0;
  return {
    now: () => clock.t,
    leaseMs: ASAAS_CHARGE_ATTEMPT_LEASE_MS,
    newOwnerToken: () => `${installmentId}-owner-${++token}-${Math.random()}`,
    loadAttempt: async () => {
      const r = db.rows.get(key);
      return r ? { ...r } : null;
    },
    insertAttempt: async (row) => {
      if (db.rows.has(key)) return 'conflict';
      db.rows.set(key, { ...row });
      return 'inserted';
    },
    stealAttempt: async (ownerToken, leaseUntilMs) => {
      const r = db.rows.get(key);
      if (!r) return false;
      if (r.status === 'unknown' || r.status === 'completed') return false;
      if (r.status === 'reserved' && r.leaseUntilMs > clock.t && r.ownerToken !== ownerToken) return false;
      db.rows.set(key, { ...r, status: 'reserved', ownerToken, leaseUntilMs });
      return true;
    },
    confirmOwner: async (ownerToken) => {
      const r = db.rows.get(key);
      return Boolean(r && r.ownerToken === ownerToken && r.status === 'reserved');
    },
    markUnknown: async (ownerToken) => {
      const r = db.rows.get(key);
      if (r && r.ownerToken === ownerToken) {
        db.rows.set(key, { ...r, status: 'unknown', leaseUntilMs: clock.t + ASAAS_CHARGE_ATTEMPT_LEASE_MS });
      }
    },
    markFailed: async (ownerToken) => {
      const r = db.rows.get(key);
      if (r && r.ownerToken === ownerToken) db.rows.set(key, { ...r, status: 'failed' });
    },
    markCompleted: async (_ownerToken, asaasPaymentId) => {
      const r = db.rows.get(key);
      if (r) db.rows.set(key, { ...r, status: 'completed', asaasPaymentId });
    },
    confirmAbsence: async (expectedOwnerToken) => {
      const r = db.rows.get(key);
      if (!r || r.ownerToken !== expectedOwnerToken || r.status === 'failed') return false;
      db.rows.set(key, { ...r, status: 'failed' });
      return true;
    },
    findRemote: async () => asaas.find(account, installmentId),
    createRemote: async () => {
      const created = asaas.create(account, installmentId);
      return { id: created.id, result: created };
    },
  };
}

const AFTER_SETTLE = ASAAS_CHARGE_ATTEMPT_LEASE_MS + ASAAS_CHARGE_ATTEMPT_SETTLE_MS + 1_000;

function installmentRow(n: number, status = 'pendente'): SaleChargeInstallmentRow {
  return {
    id: `inst-${n}`,
    sale_id: 'sale-sint',
    company_id: COMPANY_A,
    project_id: 'proj-sint',
    installment_number: n,
    due_date: `2027-${String((n % 12) + 1).padStart(2, '0')}-10`,
    amount: n === 0 ? 2500 : 500,
    status,
    schedule_group: null,
  } as SaleChargeInstallmentRow;
}

function chargeFor(installmentId: string, paymentId: string): CompanyAsaasChargeResponse {
  return {
    id: `charge-${installmentId}`,
    companyId: COMPANY_A,
    installmentId,
    asaasPaymentId: paymentId,
    billingType: 'BOLETO',
    status: 'PENDING',
    value: 500,
    dueDate: '2027-01-10',
  } as unknown as CompanyAsaasChargeResponse;
}

function summary(rows: SaleChargeInstallmentRow[], charges: CompanyAsaasChargeResponse[], pending: string[]) {
  return buildSaleChargesSummaryFromRows({
    saleId: 'sale-sint',
    companyId: COMPANY_A,
    installments: rows,
    charges,
    context: {
      customerName: 'CLIENTE SINTÉTICO',
      customerEmail: null,
      customerPhone: null,
      projectName: 'EMPREENDIMENTO SINTÉTICO',
      quadra: '01',
      lote: '09',
      lotLabel: null,
      contractNumber: 'SINT-001',
      financialAccountId: 'acct-sint',
    },
    financialAccountName: 'CONTA SINTÉTICA',
    hasFinancialAccount: true,
    financialAccountBlockReason: null,
    pendingAttemptInstallmentIds: new Set(pending),
  });
}

const results: string[] = [];
async function scenario(name: string, fn: () => Promise<void>) {
  await fn();
  results.push(`OK ${name}`);
}

async function main() {
  await scenario('A pedido não recebido pelo Asaas: bloqueia, confirma ausência, emite uma vez', async () => {
    const db = new MemoryAttempts();
    const asaas = new FakeAsaas();
    const clock = { t: 1_000_000 };
    const p = ports(db, asaas, clock, COMPANY_A, 'inst-1');
    asaas.nextCreate = 'lost_request';
    asaas.lookupFails = false;
    const lookupAfterError = p.findRemote;
    let failLookupOnce = true;
    p.findRemote = async () => {
      if (failLookupOnce && db.rows.get(db.key(COMPANY_A, 'inst-1'))?.status === 'unknown') {
        failLookupOnce = false;
        throw new Error('fetch failed');
      }
      return lookupAfterError();
    };
    await expectReject(runGuardedAsaasCreate(p), AsaasChargeAttemptInconclusiveError, 'A1');
    assert(asaas.creates === 0, 'A: nada criado no Asaas');
    await expectReject(runGuardedAsaasCreate(p), AsaasChargeAttemptInconclusiveError, 'A2 nova geração bloqueada');
    const early = await recoverAsaasChargeAttempt(p);
    assert(early.kind === 'settling', `A: antes da espera fica bloqueada (${early.kind})`);
    clock.t += AFTER_SETTLE;
    const late = await recoverAsaasChargeAttempt(p);
    assert(late.kind === 'absent_confirmed', `A: ausência confirmada (${late.kind})`);
    const emitted = await runGuardedAsaasCreate(p);
    assert(emitted.kind === 'created' && asaas.creates === 1, 'A: uma única emissão depois da liberação');
  });

  await scenario('B cobrança criada e resposta perdida: vincula sem segunda emissão', async () => {
    const db = new MemoryAttempts();
    const asaas = new FakeAsaas();
    const clock = { t: 2_000_000 };
    const p = ports(db, asaas, clock, COMPANY_A, 'inst-2');
    asaas.nextCreate = 'lost_response';
    const realFind = p.findRemote;
    let calls = 0;
    p.findRemote = async () => {
      calls += 1;
      if (calls === 2) throw new Error('fetch failed');
      return realFind();
    };
    await expectReject(runGuardedAsaasCreate(p), AsaasChargeAttemptInconclusiveError, 'B1');
    assert(asaas.creates === 1, 'B: Asaas criou uma');
    const out = await recoverAsaasChargeAttempt(p);
    assert(out.kind === 'linked' && out.asaasPaymentId === 'pay_1', 'B: recuperação vincula pay_1');
    const again = await runGuardedAsaasCreate(p);
    assert(again.kind === 'reused' && asaas.creates === 1, 'B: geração seguinte reutiliza, sem POST');
  });

  await scenario('C timeout com consulta falhando: continua bloqueada, nunca libera por erro', async () => {
    const db = new MemoryAttempts();
    const asaas = new FakeAsaas();
    const clock = { t: 3_000_000 };
    const p = ports(db, asaas, clock, COMPANY_A, 'inst-3');
    asaas.nextCreate = 'lost_response';
    const realFind = p.findRemote;
    p.findRemote = async () => {
      if (db.rows.get(db.key(COMPANY_A, 'inst-3'))?.status === 'unknown') throw new Error('fetch failed');
      return realFind();
    };
    await expectReject(runGuardedAsaasCreate(p), AsaasChargeAttemptInconclusiveError, 'C1');
    clock.t += AFTER_SETTLE;
    const out = await recoverAsaasChargeAttempt(p);
    assert(out.kind === 'lookup_failed', `C: consulta com erro mantém bloqueio (${out.kind})`);
    assert(isAsaasChargeAttemptPending(db.rows.get(db.key(COMPANY_A, 'inst-3'))!), 'C: segue pendente');
    await expectReject(runGuardedAsaasCreate(p), AsaasChargeAttemptInconclusiveError, 'C2');
    assert(asaas.creates === 1, 'C: nenhuma segunda cobrança');
    assert(isInconclusiveAsaasCreateError(new Error('Asaas Company timeout após 20s')), 'C: timeout é inconclusivo');
  });

  await scenario('D cobrança existente no Asaas sem vínculo interno: vincula', async () => {
    const db = new MemoryAttempts();
    const asaas = new FakeAsaas();
    const clock = { t: 4_000_000 };
    const p = ports(db, asaas, clock, COMPANY_A, 'inst-4');
    db.rows.set(db.key(COMPANY_A, 'inst-4'), {
      status: 'unknown',
      ownerToken: 'morto',
      leaseUntilMs: clock.t - 1,
      asaasPaymentId: null,
      idempotencyKey: '',
    });
    asaas.payments.set(`acct-${COMPANY_A}:inst-4`, { id: 'pay_existente', account: `acct-${COMPANY_A}` });
    const out = await recoverAsaasChargeAttempt(p);
    assert(out.kind === 'linked' && out.asaasPaymentId === 'pay_existente', 'D: vinculada');
    assert(db.rows.get(db.key(COMPANY_A, 'inst-4'))?.status === 'completed', 'D: tentativa concluída');
    assert(asaas.creates === 0, 'D: sem emissão');
  });

  await scenario('E/F lote interrompido: emitidas preservadas, retoma só as faltantes', async () => {
    const rows = [installmentRow(0, 'pago'), ...Array.from({ length: 10 }, (_, i) => installmentRow(i + 1))];
    const charges = [1, 2, 3].map((n) => chargeFor(`inst-${n}`, `pay_${n}`));
    const s1 = summary(rows, charges, ['inst-4']);
    assert(s1.chargesGenerated === 3, 'E: 3 emitidas preservadas');
    assert(s1.chargesAwaitingConfirmation === 1, 'E: 1 aguardando confirmação');
    assert(s1.chargesMissing === 6, `E: 6 sem boleto (${s1.chargesMissing})`);
    assert(!s1.missingInstallmentIds.includes('inst-4'), 'E: pendente fora da fila de geração');
    assert(['inst-1', 'inst-2', 'inst-3'].every((id) => !s1.missingInstallmentIds.includes(id)), 'E: emitidas fora da fila');
    assert(s1.uiState === 'errors', 'E: estado de atenção');

    const db = new MemoryAttempts();
    const asaas = new FakeAsaas();
    const clock = { t: 5_000_000 };
    for (const id of s1.missingInstallmentIds) await runGuardedAsaasCreate(ports(db, asaas, clock, COMPANY_A, id));
    assert(asaas.creates === 6, 'F: só as 6 faltantes emitidas');
    const s2 = summary(rows, [...charges, ...s1.missingInstallmentIds.map((id) => chargeFor(id, `x-${id}`))], ['inst-4']);
    assert(s2.chargesMissing === 0 && s2.chargesAwaitingConfirmation === 1, 'F: falta só a pendente');
    const s3 = summary(rows, [...charges, ...s1.missingInstallmentIds.map((id) => chargeFor(id, `x-${id}`))], []);
    assert(s3.missingInstallmentIds.length === 1 && s3.missingInstallmentIds[0] === 'inst-4', 'F: liberada volta à fila');
  });

  await scenario('G tentativas simultâneas na mesma parcela: uma emissão', async () => {
    const db = new MemoryAttempts();
    const asaas = new FakeAsaas();
    const clock = { t: 6_000_000 };
    const outcomes = await Promise.allSettled([
      runGuardedAsaasCreate(ports(db, asaas, clock, COMPANY_A, 'inst-7')),
      runGuardedAsaasCreate(ports(db, asaas, clock, COMPANY_A, 'inst-7')),
      runGuardedAsaasCreate(ports(db, asaas, clock, COMPANY_A, 'inst-7')),
    ]);
    assert(asaas.creates === 1, `G: uma cobrança (${asaas.creates})`);
    assert(
      outcomes.every((o) => o.status === 'fulfilled' || o.reason instanceof AsaasChargeAttemptInFlightError),
      'G: demais recusadas como em andamento',
    );

    const db2 = new MemoryAttempts();
    db2.rows.set(db2.key(COMPANY_A, 'inst-8'), {
      status: 'unknown',
      ownerToken: 'morto',
      leaseUntilMs: clock.t - AFTER_SETTLE,
      asaasPaymentId: null,
      idempotencyKey: '',
    });
    const both = await Promise.all([
      recoverAsaasChargeAttempt(ports(db2, asaas, clock, COMPANY_A, 'inst-8')),
      recoverAsaasChargeAttempt(ports(db2, asaas, clock, COMPANY_A, 'inst-8')),
    ]);
    assert(both.filter((o) => o.kind === 'absent_confirmed').length === 1, 'G: só um operador libera');

    const db3 = new MemoryAttempts();
    db3.rows.set(db3.key(COMPANY_A, 'inst-9'), {
      status: 'reserved',
      ownerToken: 'vivo',
      leaseUntilMs: clock.t + 60_000,
      asaasPaymentId: null,
      idempotencyKey: '',
    });
    const live = await recoverAsaasChargeAttempt(ports(db3, asaas, clock, COMPANY_A, 'inst-9'));
    assert(live.kind === 'in_flight', 'G: emissão em andamento não é tocada');
  });

  await scenario('H recuperação repetida: sem duplicidade', async () => {
    const db = new MemoryAttempts();
    const asaas = new FakeAsaas();
    const clock = { t: 7_000_000 };
    const p = ports(db, asaas, clock, COMPANY_A, 'inst-10');
    asaas.nextCreate = 'lost_response';
    const realFind = p.findRemote;
    let n = 0;
    p.findRemote = async () => {
      n += 1;
      if (n === 2) throw new Error('fetch failed');
      return realFind();
    };
    await expectReject(runGuardedAsaasCreate(p), AsaasChargeAttemptInconclusiveError, 'H1');
    for (let i = 0; i < 4; i += 1) {
      clock.t += AFTER_SETTLE;
      const out = await recoverAsaasChargeAttempt(p);
      assert(out.kind === 'linked' && out.asaasPaymentId === 'pay_1', `H: rodada ${i + 1} vincula a mesma`);
      await runGuardedAsaasCreate(p);
    }
    assert(asaas.creates === 1, 'H: continua uma cobrança');
  });

  await scenario('I entrada paga preservada', async () => {
    const rows = [installmentRow(0, 'pago'), installmentRow(1), installmentRow(2)];
    const s = summary(rows, [], ['inst-0']);
    assert(s.paidInstallments === 1, 'I: entrada continua paga');
    assert(!s.missingInstallmentIds.includes('inst-0'), 'I: entrada fora da emissão');
    assert(s.chargesAwaitingConfirmation === 0, 'I: entrada paga nunca fica aguardando');
    assert(s.chargesMissing === 2, 'I: só parcelas pendentes');
  });

  await scenario('J isolamento entre imobiliárias e contas', async () => {
    const db = new MemoryAttempts();
    const asaas = new FakeAsaas();
    const clock = { t: 8_000_000 };
    asaas.payments.set(`acct-${COMPANY_A}:inst-shared`, { id: 'pay_A', account: `acct-${COMPANY_A}` });
    db.rows.set(db.key(COMPANY_B, 'inst-shared'), {
      status: 'unknown',
      ownerToken: 'b',
      leaseUntilMs: clock.t - AFTER_SETTLE,
      asaasPaymentId: null,
      idempotencyKey: '',
    });
    const outA = await recoverAsaasChargeAttempt(ports(db, asaas, clock, COMPANY_A, 'inst-shared'));
    assert(outA.kind === 'not_pending', 'J: empresa A não vê tentativa da B');
    const outB = await recoverAsaasChargeAttempt(ports(db, asaas, clock, COMPANY_B, 'inst-shared'));
    assert(outB.kind === 'absent_confirmed', 'J: conta da B não enxerga cobrança da conta A');

    const store = readFileSync(resolve('lib/finance/companyAsaasChargeAttemptStore.ts'), 'utf8');
    const absence = store.slice(store.indexOf('confirmAbsence:'), store.indexOf('export type AsaasChargeAttemptSnapshot'));
    assert(absence.includes(".eq('company_id', input.companyId)"), 'J: liberação filtrada pela empresa');
    assert(absence.includes(".eq('owner_token', expectedOwnerToken)"), 'J: liberação condicionada ao dono');
    const list = store.slice(store.indexOf('export async function listAsaasChargeAttemptsForInstallments'));
    assert(list.includes(".eq('company_id', companyId)"), 'J: leitura filtrada pela empresa');
    const service = readFileSync(resolve('lib/finance/asaasCompanyChargeService.ts'), 'utf8');
    assert(
      /export async function recoverCompanyInstallmentCharge[\s\S]{0,400}createCompanyChargeWithBillingType\(/.test(service),
      'J: recuperação usa a mesma resolução de conta e credencial da emissão',
    );
  });

  await scenario('K proteções de revisão contratual mantidas', async () => {
    const service = readFileSync(resolve('lib/finance/asaasCompanyChargeService.ts'), 'utf8');
    const fn = service.slice(service.indexOf('async function createCompanyChargeWithBillingType'));
    const reserveAt = fn.indexOf('reserveSaleChargeEmission(');
    const recoverAt = fn.indexOf("mode === 'recover'");
    assert(reserveAt > 0 && recoverAt > reserveAt, 'K: recuperação passa pela reserva da venda (guarda da revisão)');
    assert(fn.includes('assertCanCreateCompanyAsaasCharge('), 'K: checagem de cobrança existente mantida');
    const recoverBlock = fn.slice(recoverAt, fn.indexOf('} else try {'));
    assert(!recoverBlock.includes('createRemote'), 'K: modo recuperação não tem caminho de criação');
    assert(!recoverBlock.includes('asaasCompanyCreatePayment'), 'K: modo recuperação não chama POST');
  });

  await scenario('L contadores, mensagens e timeout HTTP', async () => {
    const rows = [installmentRow(0, 'pago'), ...Array.from({ length: 5 }, (_, i) => installmentRow(i + 1))];
    const s = summary(rows, [chargeFor('inst-1', 'p1')], ['inst-2', 'inst-3']);
    assert(s.chargesAwaitingConfirmation === 2, 'L: aguardando = 2');
    assert(
      s.awaitingConfirmationInstallments.map((r) => r.installmentNumber).join(',') === '2,3',
      'L: números das parcelas aguardando',
    );
    assert(s.chargesFailed === 0 && s.chargesMissing === 2 && s.chargesGenerated === 1, 'L: demais contadores');
    assert(s.uiState === 'errors', 'L: painel sinaliza atenção');

    const panel = readFileSync(resolve('components/sales/SaleChargesPanel.tsx'), 'utf8');
    assert(panel.includes('label="Aguardando confirmação"'), 'L: KPI aguardando confirmação');
    assert(panel.includes('aguardando confirmação do Asaas'), 'L: aviso com orientação');
    assert(panel.includes('estão preservadas'), 'L: mensagem de lote interrompido');

    const realFetch = globalThis.fetch;
    const savedUrls = [process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.SUPABASE_URL];
    try {
      process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://hoynysmynxncdlptuzub.supabase.co';
      let developFetchCalled = false;
      globalThis.fetch = (async () => {
        developFetchCalled = true;
        return new Response('{}');
      }) as typeof fetch;
      let developMsg = '';
      await asaasCompanyFetch('k', 'SANDBOX', '/payments').catch((e: Error) => {
        developMsg = e.message;
      });
      assert(!developFetchCalled && /homologação/.test(developMsg), 'L: Develop continua sem chamada externa');

      applyFixtureProductionOutboundEnv();
      let sawSignal = false;
      globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
        sawSignal = Boolean(init?.signal);
        const e = new Error('The operation was aborted due to timeout');
        e.name = 'TimeoutError';
        throw e;
      }) as typeof fetch;
      let timeoutMsg = '';
      await asaasCompanyFetch('k', 'SANDBOX', '/payments').catch((e: Error) => {
        timeoutMsg = e.message;
      });
      assert(sawSignal, 'L: requisição tem limite de tempo');
      assert(timeoutMsg.includes('timeout') && isInconclusiveAsaasCreateError(new Error(timeoutMsg)), 'L: timeout inconclusivo');
      assert(timeoutMsg.includes('30s (GET)'), `L: leitura com 30 s (${timeoutMsg})`);
      let postTimeout = '';
      await asaasCompanyFetch('k', 'SANDBOX', '/payments', { method: 'POST', body: '{}' }).catch((e: Error) => {
        postTimeout = e.message;
      });
      assert(postTimeout.includes('60s (POST)'), `L: escrita com 60 s (${postTimeout})`);
      assert(
        ASAAS_COMPANY_HTTP_READ_TIMEOUT_MS === 30_000 && ASAAS_COMPANY_HTTP_WRITE_TIMEOUT_MS === 60_000,
        'L: limites de leitura e escrita',
      );
      assert(40_000 + 30_000 + 30_000 + 60_000 + 60_000 < 300_000, 'L: POST termina antes do limite da função');

      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ errors: [{ description: 'Too many requests' }] }), {
          status: 429,
          headers: { 'Retry-After': '42' },
        })) as typeof fetch;
      let err429: unknown = null;
      await asaasCompanyFetch('k', 'SANDBOX', '/payments').catch((e) => {
        err429 = e;
      });
      assert(err429 instanceof AsaasCompanyHttpError && err429.status === 429, 'L: 429 com status');
      assert(asaasRateLimitRetryAfterMs(err429) === 42_000, 'L: Retry-After respeitado');
      assert(
        asaasRateLimitRetryAfterMs(new AsaasChargeAttemptInconclusiveError(err429)) === 42_000,
        'L: 429 reconhecido mesmo dentro de resultado inconclusivo',
      );
      assert(!isInconclusiveAsaasCreateError(err429), 'L: 429 não é inconclusivo (Asaas recusou antes de processar)');
      assert(parseRetryAfterMs(null) === null && parseRetryAfterMs('5') === 5000, 'L: Retry-After em segundos');

      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ errors: [{ description: 'Erro interno' }] }), { status: 503 })) as typeof fetch;
      let msg503 = '';
      await asaasCompanyFetch('k', 'SANDBOX', '/payments').catch((e: Error) => {
        msg503 = e.message;
      });
      assert(isInconclusiveAsaasCreateError(new Error(msg503)), `L: 5xx com descrição é inconclusivo (${msg503})`);

      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ errors: [{ description: 'CPF inválido' }] }), { status: 400 })) as typeof fetch;
      let msg400 = '';
      await asaasCompanyFetch('k', 'SANDBOX', '/payments').catch((e: Error) => {
        msg400 = e.message;
      });
      assert(msg400 === 'CPF inválido' && !isInconclusiveAsaasCreateError(new Error(msg400)), 'L: 4xx é recusa definitiva');
    } finally {
      globalThis.fetch = realFetch;
      process.env.NEXT_PUBLIC_SUPABASE_URL = savedUrls[0];
      process.env.SUPABASE_URL = savedUrls[1];
      if (savedUrls[0] === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
      if (savedUrls[1] === undefined) delete process.env.SUPABASE_URL;
    }

    const route = readFileSync(resolve('app/api/finance/asaas/sale-charges/generate-missing/route.ts'), 'utf8');
    const sync = readFileSync(resolve('app/api/finance/asaas/sale-charges/sync/route.ts'), 'utf8');
    assert(route.includes('maxDuration = 300') && sync.includes('maxDuration = 300'), 'L: rotas com 300 s');
    const svc = readFileSync(resolve('lib/finance/saleChargesService.ts'), 'utf8');
    assert(svc.includes('SALE_CHARGES_BATCH_TIME_BUDGET_MS = 40_000'), 'L: orçamento de tempo do lote');
    assert(
      ASAAS_CHARGE_ATTEMPT_LEASE_MS + ASAAS_CHARGE_ATTEMPT_SETTLE_MS > 300_000,
      'L: reserva + espera maior que a duração máxima da função',
    );
  });

  await scenario('M janela de segurança contada a partir do POST, inclusive com atraso de consulta', async () => {
    const db = new MemoryAttempts();
    const asaas = new FakeAsaas();
    const clock = { t: 9_000_000 };
    const p = ports(db, asaas, clock, COMPANY_A, 'inst-m');
    const key = db.key(COMPANY_A, 'inst-m');
    db.rows.set(key, { status: 'reserved', ownerToken: 'o1', leaseUntilMs: clock.t + ASAAS_CHARGE_ATTEMPT_LEASE_MS, asaasPaymentId: null, idempotencyKey: '' });
    const reservedAt = clock.t;
    clock.t += 170_000;
    const postAt = clock.t;
    await p.markUnknown('o1');
    clock.t = reservedAt + ASAAS_CHARGE_ATTEMPT_LEASE_MS + ASAAS_CHARGE_ATTEMPT_SETTLE_MS + 1_000;
    const byOldAnchor = await recoverAsaasChargeAttempt(p);
    assert(byOldAnchor.kind === 'settling', `M: não libera pela reserva antiga (${byOldAnchor.kind})`);
    clock.t = postAt + ASAAS_CHARGE_ATTEMPT_LEASE_MS + ASAAS_CHARGE_ATTEMPT_SETTLE_MS + 1_000;
    const released = await recoverAsaasChargeAttempt(p);
    assert(released.kind === 'absent_confirmed', 'M: libera só depois de reserva + espera contadas do POST');
    assert(ASAAS_CHARGE_ATTEMPT_LEASE_MS + ASAAS_CHARGE_ATTEMPT_SETTLE_MS >= 18 * 60_000, 'M: janela ≥ 18 min após o POST');

    const db2 = new MemoryAttempts();
    const slow = new FakeAsaas();
    const clock2 = { t: 10_000_000 };
    slow.clock = clock2;
    slow.visibilityDelayMs = 10 * 60_000;
    const p2 = ports(db2, slow, clock2, COMPANY_A, 'inst-m2');
    slow.nextCreate = 'lost_response';
    await expectReject(runGuardedAsaasCreate(p2), AsaasChargeAttemptInconclusiveError, 'M2');
    clock2.t += 5 * 60_000;
    const notYet = await recoverAsaasChargeAttempt(p2);
    assert(notYet.kind === 'settling', 'M: cobrança ainda invisível não libera nova emissão');
    await expectReject(runGuardedAsaasCreate(p2), AsaasChargeAttemptInconclusiveError, 'M: geração segue bloqueada');
    clock2.t += 6 * 60_000;
    const linked = await recoverAsaasChargeAttempt(p2);
    assert(linked.kind === 'linked' && slow.creates === 1, 'M: aparece depois e é vinculada, sem segunda emissão');
  });

  await scenario('N cobrança divergente permanece bloqueada', async () => {
    const pick = (payments: Array<Record<string, unknown>>) =>
      selectAsaasPaymentForInstallment(payments, { value: 500, dueDate: '2028-08-10' }, isActiveAsaasPaymentStatus);
    const ok = { id: 'p1', status: 'PENDING', value: 500, dueDate: '2028-08-10', customer: 'c1' };
    assert(pick([]).kind === 'none', 'N: nenhuma');
    assert(pick([ok]).kind === 'match', 'N: compatível');
    assert(pick([{ ...ok, value: 450 }]).kind === 'divergent', 'N: valor diferente');
    assert(pick([{ ...ok, dueDate: '2028-09-10' }]).kind === 'divergent', 'N: vencimento diferente');
    assert(pick([ok, { ...ok, id: 'p2' }]).kind === 'divergent', 'N: duas ativas');
    assert(pick([{ ...ok, status: 'REFUNDED' }]).kind === 'divergent', 'N: só cobrança inativa');

    const db = new MemoryAttempts();
    const asaas = new FakeAsaas();
    const clock = { t: 11_000_000 };
    const p = ports(db, asaas, clock, COMPANY_A, 'inst-n');
    db.rows.set(db.key(COMPANY_A, 'inst-n'), { status: 'unknown', ownerToken: 'x', leaseUntilMs: clock.t - AFTER_SETTLE, asaasPaymentId: null, idempotencyKey: '' });
    p.findRemote = async () => {
      throw new AsaasChargeDivergentError('cobrança pertence a outro cliente');
    };
    const out = await recoverAsaasChargeAttempt(p);
    assert(out.kind === 'divergent', 'N: recuperação não vincula nem libera');
    assert(db.rows.get(db.key(COMPANY_A, 'inst-n'))?.status === 'unknown', 'N: segue bloqueada');
    await expectReject(runGuardedAsaasCreate(p), AsaasChargeDivergentError, 'N: geração recusa com motivo');
    assert(asaas.creates === 0, 'N: nenhuma emissão');

    const db2 = new MemoryAttempts();
    db2.rows.set(db2.key(COMPANY_A, 'inst-n2'), { status: 'completed', ownerToken: 'x', leaseUntilMs: 0, asaasPaymentId: 'pay_sumida', idempotencyKey: '' });
    const gone = await recoverAsaasChargeAttempt(ports(db2, asaas, clock, COMPANY_A, 'inst-n2'));
    assert(gone.kind === 'divergent', 'N: cobrança registrada que sumiu do Asaas não libera nova emissão');

    const service = readFileSync(resolve('lib/finance/asaasCompanyChargeService.ts'), 'utf8');
    assert(service.includes('pertence a outro cliente (CPF/CNPJ diferente)'), 'N: cliente conferido pelo CPF/CNPJ');
    assert(service.includes('selectAsaasPaymentForInstallment('), 'N: valor e vencimento conferidos');
  });

  await scenario('O id registrado assim que o POST responde', async () => {
    const db = new MemoryAttempts();
    const asaas = new FakeAsaas();
    const clock = { t: 12_000_000 };
    const p = ports(db, asaas, clock, COMPANY_A, 'inst-o');
    let lookups = 0;
    const realFind = p.findRemote;
    p.findRemote = async () => {
      lookups += 1;
      return realFind();
    };
    p.createRemote = async ({ recordRemoteId }) => {
      const created = asaas.create(`acct-${COMPANY_A}`, 'inst-o');
      await recordRemoteId(created.id);
      throw new Error('Linha digitável Asaas indisponível.');
    };
    const out = await runGuardedAsaasCreate(p);
    assert(out.kind === 'reused' && out.asaasPaymentId === 'pay_1', 'O: vinculada pelo id já registrado');
    assert(db.rows.get(db.key(COMPANY_A, 'inst-o'))?.status === 'completed', 'O: tentativa concluída antes das consultas de boleto');
    assert(lookups === 1 && asaas.creates === 1, 'O: só a consulta anterior ao POST');
    const client = readFileSync(resolve('lib/finance/asaasCompanyClient.ts'), 'utf8');
    const createFn = client.slice(client.indexOf('export async function asaasCompanyCreatePayment'));
    assert(
      createFn.indexOf('onPaymentCreated(payment.id)') < createFn.indexOf('asaasCompanyPollPaymentBoleto('),
      'O: registro do id antes das consultas posteriores',
    );
    const store = readFileSync(resolve('lib/finance/companyAsaasChargeAttemptStore.ts'), 'utf8');
    const unknown = store.slice(store.indexOf('markUnknown:'), store.indexOf('markFailed:'));
    assert(unknown.includes('lease_until'), 'O: reserva renovada no instante do POST');
  });

  for (const line of results) console.log(line);
  console.log(`\n${results.length} cenários aprovados.`);
}

main().catch((err) => {
  console.error('FALHOU:', err instanceof Error ? err.message : err);
  process.exit(1);
});
