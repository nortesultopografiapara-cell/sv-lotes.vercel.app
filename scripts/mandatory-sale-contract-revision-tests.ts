/**
 * Testes unitários / estáticos — nova versão integral de contrato assinado
 * (alteração do vencimento da 1ª parcela). Não acessa Production/Develop.
 */
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  assessContractRevisionEligibility,
  buildContractRevisionPlan,
  normalizeRevisionReason,
  receiptHasPayment,
  validateNewFirstDueDate,
  type RevisionEligibilityInput,
  type RevisionReceiptRow,
} from '../lib/saleContractRevision/plan';
import { compareRevisionContractHtml, htmlToComparableLines } from '../lib/saleContractRevision/compare';
import {
  CONTRACT_REVISION_FEATURE_FLAG,
  contractRevisionStatusLabel,
  isContractRevisionCancellable,
  isContractRevisionFeatureEnabled,
  isContractRevisionInFlight,
  type ContractRevisionPlan,
} from '../lib/saleContractRevision/types';
import { buildSignedSaleContractStoragePath } from '../lib/saleContractStorage';
import { deriveFrozenRevisionHtml, FROZEN_REVISION_FAILURE_MESSAGES } from '../lib/saleContractRevision/frozen';
import {
  archiveSignedContractPdf,
  ARCHIVED_SIGNED_PDF_BUCKET,
  archivedSignedPdfBucket,
  buildArchivedSignedPdfPath,
  loadArchivedSignedContractPdf,
  sha256Bytes,
  SignedPdfArchiveError,
} from '../lib/saleContractRevision/archive';
import {
  buildCadastralCustomerPatch,
  cadastralFormWithUntouchedFieldsAsPersisted,
  hasSaleCadastralFormChanges,
} from '../lib/saleCadastralEdit';
import { addMonthsKeepingEndOfMonth } from '../lib/recantoBrokerageInstallments';

function pass(name: string) {
  console.log(`PASS ${name}`);
}

const root = process.cwd();
const read = (rel: string) => fs.readFileSync(path.join(root, rel), 'utf8');

const COMPANY = '11111111-1111-4111-8111-111111111111';
const OTHER_COMPANY = '22222222-2222-4222-8222-222222222222';
const SALE = '33333333-3333-4333-8333-333333333333';
const SIGNERS = [
  { role: 'BUYER', name: 'Comprador Sintético', document: '529.982.247-25' },
  { role: 'VENDOR', name: 'Vendedor Sintético', document: '111.444.777-35' },
];

function lotRows(count: number, first: string, amount = 1000, extra: Partial<RevisionReceiptRow> = {}): RevisionReceiptRow[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `lot-${i + 1}`,
    installment_number: i + 1,
    amount,
    due_date: addMonthsKeepingEndOfMonth(first, i),
    status: 'pendente',
    schedule_group: 'LOT',
    ...extra,
  }));
}

/** Caso de referência sintético (QD 02 LT 09): entrada paga + 75 × R$ 1.000 no dia 10. */
function referenceCase(overrides: Partial<RevisionEligibilityInput> = {}): RevisionEligibilityInput {
  return {
    sale: {
      id: SALE,
      company_id: COMPANY,
      status: 'ativo',
      total_value: 77500,
      use_balloon_installments: false,
      installment_correction_type: 'FIXED',
    },
    companyId: COMPANY,
    contract: { id: 'contract-1', number: '000000160/2026', signed: true, current: true, cancelled: false },
    receipts: [
      {
        id: 'entry',
        installment_number: 0,
        amount: 2500,
        due_date: '2026-11-10',
        status: 'pago',
        paid_at: '2026-11-10T12:00:00Z',
        paid_amount: 2500,
        schedule_group: null,
      },
      ...lotRows(75, '2026-12-10'),
    ],
    balloonCount: 0,
    chargeBlockReason: null,
    inFlight: false,
    signers: SIGNERS,
    ...overrides,
  };
}

function planFor(input: RevisionEligibilityInput, newFirst: string): ContractRevisionPlan {
  const eligibility = assessContractRevisionEligibility(input);
  assert.equal(eligibility.ok, true, JSON.stringify(eligibility));
  if (!eligibility.ok) throw new Error('unreachable');
  return buildContractRevisionPlan({
    eligibility,
    sale: input.sale,
    companyId: COMPANY,
    contract: { id: input.contract!.id, number: input.contract!.number },
    newFirstDueDate: newFirst,
    signers: input.signers,
  });
}

// ── Plano do caso de referência ──────────────────────────────────────────────
{
  const plan = planFor(referenceCase(), '2027-01-10');
  assert.equal(plan.installmentsCount, 75);
  assert.equal(plan.oldFirstDueDate, '2026-12-10');
  assert.equal(plan.newFirstDueDate, '2027-01-10');
  assert.equal(plan.oldLastDueDate, '2033-02-10');
  assert.equal(plan.newLastDueDate, '2033-03-10');
  assert.equal(plan.installmentAmount, 1000);
  assert.equal(plan.residualLastAmount, null);
  assert.equal(plan.totals.saleValue, 77500);
  assert.equal(plan.totals.entryAmount, 2500);
  assert.equal(plan.totals.entryPaid, true);
  assert.equal(plan.totals.balanceDue, 75000);
  assert.equal(plan.preserved.length, 1);
  assert.equal(plan.preserved[0].kind, 'ENTRY');
  assert.ok(plan.updates.every((u) => u.amount === 1000), 'valores preservados');
  assert.deepEqual(
    plan.updates.map((u) => u.id),
    Array.from({ length: 75 }, (_, i) => `lot-${i + 1}`),
    'mesmos IDs das parcelas (sem recriar)',
  );
  assert.ok(plan.updates.every((u) => u.new_due_date.endsWith('-10')), 'dia 10 mantido');
  assert.equal(plan.signers[0].document, '52998224725');
  pass('plano: caso de referência 75 × R$ 1.000, 10/12/2026 → 10/01/2027, última 10/03/2033, entrada paga preservada');
}

// ── Bloqueios ────────────────────────────────────────────────────────────────
{
  const expectBlock = (input: RevisionEligibilityInput, code: string, label: string) => {
    const result = assessContractRevisionEligibility(input);
    assert.equal(result.ok, false, label);
    if (!result.ok) assert.equal(result.code, code, label);
  };
  const base = referenceCase();
  const lots = base.receipts.slice(1);

  expectBlock(
    referenceCase({ receipts: [base.receipts[0], { ...lots[0], status: 'pago', paid_at: '2026-12-10' }, ...lots.slice(1)] }),
    'paid_installments',
    'parcela do lote paga',
  );
  expectBlock(
    referenceCase({ receipts: [base.receipts[0], { ...lots[0], paid_amount: 300 }, ...lots.slice(1)] }),
    'paid_installments',
    'parcela do lote parcialmente paga',
  );
  expectBlock(referenceCase({ balloonCount: 1 }), 'balloon', 'balão');
  expectBlock(
    referenceCase({ sale: { ...base.sale, installment_correction_type: 'IPCA' } }),
    'indexed',
    'correção por índice',
  );
  expectBlock(
    referenceCase({ receipts: [base.receipts[0], ...lots.slice(0, 5), { ...lots[5], due_date: '2027-05-20' }, ...lots.slice(6)] }),
    'irregular_schedule',
    'cronograma irregular',
  );
  expectBlock(referenceCase({ chargeBlockReason: 'boleto ativo' }), 'charges', 'boleto ativo');
  expectBlock(referenceCase({ companyId: OTHER_COMPANY }), 'inconclusive', 'outra empresa');
  expectBlock(
    referenceCase({ contract: { id: 'c', number: 'n', signed: false, current: true, cancelled: false } }),
    'contract_not_signed',
    'contrato não assinado',
  );
  expectBlock(
    referenceCase({ contract: { id: 'c', number: 'n', signed: true, current: false, cancelled: false } }),
    'contract_changed',
    'contrato não vigente',
  );
  expectBlock(referenceCase({ inFlight: true }), 'in_flight', 'alteração em andamento');
  expectBlock(referenceCase({ sale: { ...base.sale, status: 'CANCELLED' } }), 'sale_closed', 'venda cancelada');
  expectBlock(referenceCase({ signers: [] }), 'signers_incomplete', 'signatários ausentes');

  const today = '2026-12-21';
  assert.equal(validateNewFirstDueDate({ newFirstDueDate: '2026-12-10', oldFirstDueDate: '2026-12-10', today })?.code, 'same_date');
  assert.equal(validateNewFirstDueDate({ newFirstDueDate: '2026-12-01', oldFirstDueDate: '2026-12-10', today })?.code, 'past_date');
  assert.equal(validateNewFirstDueDate({ newFirstDueDate: '2029-12-10', oldFirstDueDate: '2026-12-10', today })?.code, 'too_far');
  assert.equal(validateNewFirstDueDate({ newFirstDueDate: '2027-02-30', oldFirstDueDate: '2026-12-10', today })?.code, 'invalid_date');
  assert.equal(validateNewFirstDueDate({ newFirstDueDate: '2027-01-10', oldFirstDueDate: '2026-12-10', today }), null);
  assert.equal(receiptHasPayment({ id: 'x', status: 'parcialmente pago' }), true);
  assert.equal(normalizeRevisionReason('   '), null);
  pass('bloqueios: pago, parcial, balão, índice, irregular, boleto, multiempresa, não assinado, em andamento, datas');
}

// ── Comparação contrato assinado × nova versão ───────────────────────────────
function fakeContractHtml(opts: {
  plan: ContractRevisionPlan;
  side: 'old' | 'new';
  buyer?: string;
  clause?: string;
  entryDate?: string;
  value?: string;
}): string {
  const first = opts.side === 'old' ? opts.plan.oldFirstDueDate : opts.plan.newFirstDueDate;
  const last = opts.side === 'old' ? opts.plan.oldLastDueDate : opts.plan.newLastDueDate;
  const br = (iso: string) => iso.split('-').reverse().join('/');
  const rows = opts.plan.updates
    .slice(0, 6)
    .map((u) => `<tr><td>${u.installment_number}</td><td>${br(opts.side === 'old' ? u.old_due_date : u.new_due_date)}</td><td>R$ 1.000,00</td></tr>`)
    .join('');
  return `<html><head><style>p{margin:0}</style></head><body>
    <h1>CONTRATO PARTICULAR DE PROMESSA DE COMPRA E VENDA Nº ${opts.plan.contractNumber}</h1>
    <p>PROMITENTE COMPRADOR: ${opts.buyer || 'Comprador Sintético'}, CPF 529.982.247-25.</p>
    <p>Lote 09 da Quadra 02 do loteamento CHACARAS DOIS IRMÃOS, valor total de ${opts.value || 'R$ 77.500,00'}.</p>
    <p>Entrada de R$ 2.500,00 paga em ${br(opts.entryDate || '2026-11-10')}.</p>
    <p>${opts.clause || 'CLÁUSULA TERCEIRA'} – O saldo de R$ 75.000,00 será pago em 75 parcelas mensais de R$ 1.000,00, vencendo a primeira em ${br(first)} e as demais todo dia 10, até ${br(last)}.</p>
    <table>${rows}</table>
    <p>Data da venda: 10/11/2026.</p>
  </body></html>`;
}

{
  const plan = planFor(referenceCase(), '2027-01-10');
  const source = fakeContractHtml({ plan, side: 'old' });
  const candidate = fakeContractHtml({ plan, side: 'new' });
  const ok = compareRevisionContractHtml({ sourceHtml: source, candidateHtml: candidate, plan });
  assert.equal(ok.onlyDueDatesChanged, true, JSON.stringify(ok.samples));
  assert.ok(ok.changedLines > 0, 'há linhas de vencimento alteradas');
  assert.ok(htmlToComparableLines(source).some((l) => l.includes('10/12/2026')));

  const same = compareRevisionContractHtml({ sourceHtml: source, candidateHtml: source, plan });
  assert.equal(same.changedLines, 0);

  const divergences: Array<[string, string]> = [
    [fakeContractHtml({ plan, side: 'new', buyer: 'Outro Nome' }), 'nome do comprador'],
    [fakeContractHtml({ plan, side: 'new', clause: 'CLÁUSULA TERCEIRA (REDAÇÃO NOVA)' }), 'texto de cláusula'],
    [fakeContractHtml({ plan, side: 'new', entryDate: '2026-11-15' }), 'data da entrada (fora do plano)'],
    [fakeContractHtml({ plan, side: 'new', value: 'R$ 78.000,00' }), 'valor total'],
  ];
  for (const [html, label] of divergences) {
    const result = compareRevisionContractHtml({ sourceHtml: source, candidateHtml: html, plan });
    assert.equal(result.onlyDueDatesChanged, false, label);
    assert.ok(result.samples.length > 0, `${label}: amostra da divergência`);
  }
  pass('comparação: só vencimentos do plano podem mudar; nome, cláusula, entrada e valor bloqueiam');
}

// ── Tipos, rótulos, flag, storage ────────────────────────────────────────────
{
  assert.equal(isContractRevisionInFlight('AWAITING_SIGNATURE'), true);
  assert.equal(isContractRevisionInFlight('APPLIED'), false);
  assert.equal(isContractRevisionCancellable('AWAITING_SIGNATURE'), true);
  assert.equal(isContractRevisionCancellable('APPLIED'), false);
  assert.equal(isContractRevisionCancellable('SIGNED_PENDING_APPLY'), false);
  assert.equal(contractRevisionStatusLabel('APPLIED'), 'Nova versão assinada e vigente');
  assert.equal(isContractRevisionFeatureEnabled({}), false);
  assert.equal(isContractRevisionFeatureEnabled({ [CONTRACT_REVISION_FEATURE_FLAG]: 'true' }), true);
  assert.equal(buildSignedSaleContractStoragePath('t', '000000160/2026'), 'contracts/sale-signed/t/000000160_2026.pdf');
  assert.equal(buildSignedSaleContractStoragePath('t', '000000160/2026', 1), 'contracts/sale-signed/t/000000160_2026.pdf');
  assert.equal(buildSignedSaleContractStoragePath('t', '000000160/2026', 2), 'contracts/sale-signed/t/000000160_2026-v2.pdf');
  pass('status, rótulos, flag desligada por padrão, PDF assinado da nova versão não sobrescreve o original');
}

// ── Migration (estático) ─────────────────────────────────────────────────────
{
  const sql = read('supabase/migrations/20261222120000_sale_contract_revisions.sql');
  const register = sql.slice(sql.indexOf('register_sale_contract_revision_version'));
  assert.match(register, /jsonb_populate_record\(NULL::public\.contracts/);
  for (const col of ['signature_token', 'pdf_signed_url', 'signed_at', 'signature_status', 'superseded_by']) {
    assert.match(register, new RegExp(`'${col}',\\s*NULL`), `nova versão zera ${col}`);
  }
  assert.match(register, /'is_current',\s*false/);
  assert.match(sql, /sale_contract_revisions_inflight_uidx/);
  assert.match(sql, /sale_contract_revisions_idempotency_uidx/);
  assert.match(sql, /FUNCTION public\.apply_sale_contract_revision/);
  assert.match(sql, /FUNCTION public\.cancel_sale_contract_revision/);
  assert.match(sql, /CONTRACT_REVISION_PENDING/);
  assert.doesNotMatch(sql, /DELETE FROM public\.contracts/i, 'nunca exclui contrato');
  assert.doesNotMatch(sql, /DELETE FROM public\.contract_signature/i, 'nunca exclui assinaturas');
  assert.doesNotMatch(sql, /DELETE FROM public\.finance_receipts/i, 'nunca exclui parcelas');
  pass('migration: nova versão sem assinaturas copiadas, unicidade em andamento, idempotência, sem exclusões');
}

// ── Integração (estático) ────────────────────────────────────────────────────
{
  const service = read('lib/saleContractRevision/service.ts');
  assert.match(service, /compareRevisionContractHtml/);
  assert.match(service, /CONTENT_DIVERGENCE/);
  assert.match(service, /register_sale_contract_revision_version/);
  assert.match(service, /SIGNERS_MISMATCH/);

  const regen = read('app/api/contracts/[id]/regenerate/route.ts');
  assert.match(regen, /generateContractRevisionVersion/);
  assert.match(regen, /CONTRACT_REVISION_VERSION/);
  assert.match(regen, /SIGNED_CONTRACT_PRESERVED/, 'contrato assinado sem alteração pendente continua preservado');

  const signedParties = read('lib/saleContractSignedParties.ts');
  assert.match(signedParties, /isContractRevisionNewVersion/, 'nova versão não herda assinaturas da linhagem');

  const signatureService = read('lib/saleContractSignatureService.ts');
  assert.match(signatureService, /assertContractRevisionSendAllowed/);
  assert.match(signatureService, /markContractRevisionSent/);
  assert.match(
    read('lib/saleContractRevision/service.ts'),
    /loadPendingRevisionForSourceContract\(admin, str\(contract\.id\)\)[\s\S]{0,400}SOURCE_LOCKED/,
    'contrato assinado de origem não pode ser reenviado durante a alteração',
  );
  assert.match(signatureService, /finalizeContractRevisionAfterSignature/);
  assert.match(read('lib/termination-documents/signatureGate.ts'), /assertContractRevisionVersionReadyToSign/);

  assert.match(read('lib/saleChargeEmissionReservation.ts'), /CONTRACT_REVISION_PENDING/);
  assert.match(read('lib/banking/c6/c6InstallmentCharge.ts'), /contractRevisionChargeBlockReason/);
  assert.match(read('lib/contractsListService.ts'), /excludeUneffectiveRevisionVersions/);
  assert.match(read('lib/saleDueDateEditService.ts'), /SIGNED_REVISION_AVAILABLE/);

  for (const rel of [
    'lib/customContractPreviewLoad.ts',
    'app/api/portal-cliente/verify-otp/route.ts',
    'lib/finance/saleChargesService.ts',
    'lib/finance/manualReceiptPaymentServer.ts',
    'lib/saleEdit.ts',
  ]) {
    assert.match(read(rel), /order\('is_current', \{ ascending: false, nullsFirst: false \}\)/, `${rel}: prefere contrato vigente`);
  }

  const gis = read('components/map/GISMap.tsx');
  assert.match(gis, /SIGNED_REVISION_AVAILABLE/);
  assert.match(gis, /if \(json\.contractRevision\) \{\s*openSignedContractRevision\(json\);\s*return;/, 'lote continua apontando ao contrato vigente');

  const page = read('app/contracts/page.tsx');
  assert.match(page, /ContractRevisionBanner/);
  assert.match(page, /if \(selectedIsUneffectiveRevisionVersion\) \{\s*alert\(\s*"Esta é uma nova versão do contrato ainda não efetivada/);

  assert.equal(fs.existsSync(path.join(root, 'components/map/DueDateAmendmentPanel.tsx')), false, 'sem UI de aditivo');
  assert.equal(fs.existsSync(path.join(root, 'app/api/sales/[saleId]/due-date-amendment')), false, 'sem rota de aditivo');
  assert.equal(fs.existsSync(path.join(root, 'lib/saleDueDateAmendment')), false, 'sem módulo de aditivo');
  pass('integração: regenerar, assinatura, cobranças, listagem, edição de venda, mapa e tela de contratos');
}

// ── Nova versão a partir do conteúdo congelado do contrato assinado ─────────
{
  const plan = {
    updates: [
      { old_due_date: '2027-01-10', new_due_date: '2027-01-15' },
      { old_due_date: '2027-02-10', new_due_date: '2027-02-15' },
    ],
  } as unknown as Pick<ContractRevisionPlan, 'updates'>;
  const doc = (buyer: string, quadra: string, pay: string) =>
    `<div class="sv-contract-document"><p class="contract-preamble">COMPRADOR: <strong>${buyer}</strong>, CPF 529.982.247-25.</p>` +
    `<p>Imóvel: ${quadra}, venda em 05/12/2026.</p>` +
    `<p class="contract-payment-block">${pay}</p><p>Foro da comarca.</p></div>`;
  const payOld = 'Saldo em 2 parcelas de R$ 1.000,00, a primeira em 10/01/2027 e a última em 10/02/2027.';
  const payNew = 'Saldo em 2 parcelas de R$ 1.000,00, a primeira em 15/01/2027 e a última em 15/02/2027.';

  const signed = doc('MARIA ANTIGA', 'Quadra 02, Lote 10', payOld);
  const ok = deriveFrozenRevisionHtml({
    sourceHtml: signed,
    engineOldHtml: doc('MARIA NOVA', 'Quadra 2 Lote 10', payOld),
    engineNewHtml: doc('MARIA NOVA', 'Quadra 2 Lote 10', payNew),
    plan,
  });
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(ok.html, doc('MARIA ANTIGA', 'Quadra 02, Lote 10', payNew), 'só o trecho de vencimentos muda');
    assert.ok(!ok.html.includes('MARIA NOVA'), 'dado cadastral novo não entra');
    assert.equal(ok.replacedSegments, 1);
    assert.equal(ok.comparison.onlyDueDatesChanged, true);
  }
  pass('congelado: preserva dados assinados e troca só os vencimentos do plano');

  const signedOtherWording = doc('MARIA ANTIGA', 'Quadra 02, Lote 10', payOld.replace('Saldo em', 'Saldo devedor em'));
  const notFound = deriveFrozenRevisionHtml({
    sourceHtml: signedOtherWording,
    engineOldHtml: doc('MARIA NOVA', 'Quadra 2 Lote 10', payOld),
    engineNewHtml: doc('MARIA NOVA', 'Quadra 2 Lote 10', payNew),
    plan,
  });
  assert.deepEqual(notFound.ok ? null : notFound.reason, 'SEGMENT_NOT_FOUND_IN_SIGNED');

  const nonDate = deriveFrozenRevisionHtml({
    sourceHtml: signed,
    engineOldHtml: doc('MARIA NOVA', 'Quadra 2 Lote 10', payOld),
    engineNewHtml: doc('MARIA NOVA', 'Quadra 2 Lote 10', payNew.replace('R$ 1.000,00', 'R$ 1.100,00')),
    plan,
  });
  assert.deepEqual(nonDate.ok ? null : nonDate.reason, 'ENGINE_NON_DATE_DIFFERENCE');

  const shape = deriveFrozenRevisionHtml({
    sourceHtml: signed,
    engineOldHtml: doc('MARIA NOVA', 'Quadra 2 Lote 10', payOld),
    engineNewHtml: doc('MARIA NOVA', 'Quadra 2 Lote 10', `${payNew}<br>`),
    plan,
  });
  assert.deepEqual(shape.ok ? null : shape.reason, 'ENGINE_SHAPE_CHANGED');

  const none = deriveFrozenRevisionHtml({ sourceHtml: signed, engineOldHtml: signed, engineNewHtml: signed, plan });
  assert.deepEqual(none.ok ? null : none.reason, 'NO_DUE_DATE_SEGMENT');
  for (const reason of Object.keys(FROZEN_REVISION_FAILURE_MESSAGES)) {
    assert.ok(FROZEN_REVISION_FAILURE_MESSAGES[reason as keyof typeof FROZEN_REVISION_FAILURE_MESSAGES].length > 20);
  }
  pass('congelado: redação divergente, diferença fora das datas e estrutura alterada mantêm o bloqueio');

  const service = read('lib/saleContractRevision/service.ts');
  assert.match(service, /deriveFrozenRevisionHtml\(/);
  assert.match(service, /basis: 'FROZEN_SOURCE'/);
  assert.match(service, /'CONTENT_DIVERGENCE'/);
  assert.ok(
    service.indexOf('archiveSignedContractPdf(admin, source)') < service.indexOf("admin.rpc('register_sale_contract_revision_version'"),
    'PDF assinado arquivado antes do registro da nova versão',
  );
  pass('serviço: comparação de conteúdo mantida; derivação congelada e arquivamento antes do registro');
}

// ── Cópia imutável do PDF assinado do contrato substituído ─────────────────
const archiveTestsDone = (async () => {
  const tenant = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const contractId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const pdf = new Uint8Array(Buffer.from(`%PDF-1.7\n${'assinado '.repeat(40)}\n%%EOF`, 'latin1'));
  const files = new Map<string, Uint8Array>();
  const uploads: Array<{ path: string; upsert: unknown }> = [];
  let revisionRow: Record<string, unknown> | null = null;
  const LEGACY = 'company-assets';
  const fakeAdmin = {
    storage: {
      from: (bucket: string) => ({
        download: async (p: string) => {
          const b = files.get(`${bucket}/${p}`);
          return b ? { data: new Blob([Buffer.from(b)]), error: null } : { data: null, error: { message: 'not found' } };
        },
        upload: async (p: string, body: Buffer, opts: { upsert?: boolean }) => {
          uploads.push({ path: `${bucket}/${p}`, upsert: opts.upsert });
          if (files.has(`${bucket}/${p}`) && !opts.upsert) return { error: { message: 'The resource already exists' } };
          files.set(`${bucket}/${p}`, new Uint8Array(body));
          return { error: null };
        },
      }),
    },
    from: (table: string) => {
      const q = {
        select: () => q,
        eq: () => q,
        in: () => q,
        not: () => q,
        order: () => q,
        limit: () => q,
        maybeSingle: async () => ({ data: table === 'sale_contract_revisions' ? revisionRow : null, error: null }),
      };
      return q;
    },
  } as unknown as Parameters<typeof archiveSignedContractPdf>[0];

  const contract = { id: contractId, tenant_id: tenant, contract_number: '000000030/2026', version: 1, status: 'assinado' };
  const legacySigned = `${LEGACY}/${buildSignedSaleContractStoragePath(tenant, '000000030/2026', 1)}`;
  files.set(legacySigned, pdf);

  const archived = await archiveSignedContractPdf(fakeAdmin, contract);
  assert.equal(archived.sha256, sha256Bytes(pdf));
  assert.equal(archived.path, buildArchivedSignedPdfPath(tenant, contractId, archived.sha256));
  assert.equal(archived.origin, 'stored_signed_pdf');
  assert.equal(uploads[0].upsert, false, 'arquivo preservado nunca é sobrescrito');
  assert.equal(uploads[0].path, `${ARCHIVED_SIGNED_PDF_BUCKET}/${archived.path}`, 'cópia no bucket privado');
  assert.ok(archived.path.startsWith(`${tenant}/contracts/signed-final/`), 'prefixo imutável da empresa');
  assert.equal(archivedSignedPdfBucket('contracts/sale-signed-archive/t/c/x.pdf'), LEGACY, 'cópia antiga lida do bucket legado');
  assert.equal(archivedSignedPdfBucket(archived.path), ARCHIVED_SIGNED_PDF_BUCKET);
  const again = await archiveSignedContractPdf(fakeAdmin, contract);
  assert.equal(again.sha256, archived.sha256, 'repetição idempotente');

  assert.equal(await loadArchivedSignedContractPdf(fakeAdmin, contract), null, 'contrato vigente segue o fluxo padrão');
  revisionRow = { source_signed_pdf_path: archived.path, source_signed_pdf_sha256: archived.sha256 };
  files.set(legacySigned, new Uint8Array(Buffer.from('%PDF-1.7 remontado')));
  const served = await loadArchivedSignedContractPdf(fakeAdmin, { ...contract, status: 'superseded' });
  assert.ok(served && Buffer.from(served.bytes).equals(Buffer.from(pdf)), 'substituído entrega os bytes arquivados');

  const legacyArchive = `contracts/sale-signed-archive/${tenant}/${contractId}/${archived.sha256}.pdf`;
  files.set(`${LEGACY}/${legacyArchive}`, pdf);
  revisionRow = { source_signed_pdf_path: legacyArchive, source_signed_pdf_sha256: archived.sha256 };
  const servedLegacy = await loadArchivedSignedContractPdf(fakeAdmin, { ...contract, status: 'superseded' });
  assert.ok(servedLegacy && Buffer.from(servedLegacy.bytes).equals(Buffer.from(pdf)), 'cópia antiga continua entregue');
  revisionRow = { source_signed_pdf_path: archived.path, source_signed_pdf_sha256: archived.sha256 };

  files.set(`${ARCHIVED_SIGNED_PDF_BUCKET}/${archived.path}`, new Uint8Array(Buffer.from(`%PDF-1.7\n${'alterado '.repeat(40)}`, 'latin1')));
  await assert.rejects(
    () => loadArchivedSignedContractPdf(fakeAdmin, { ...contract, status: 'superseded' }),
    (err: unknown) => err instanceof SignedPdfArchiveError && err.code === 'ARCHIVE_HASH_MISMATCH',
  );
  files.set(legacySigned, pdf);
  await assert.rejects(
    () => archiveSignedContractPdf(fakeAdmin, contract),
    (err: unknown) => err instanceof SignedPdfArchiveError && err.code === 'ARCHIVE_UPLOAD_FAILED',
    'cópia divergente no mesmo caminho não é aceita',
  );
  pass('arquivo: caminho por SHA-256, sem sobrescrita, entrega conferida e recusa de arquivo adulterado');

  const migration = read('supabase/migrations/20261222130000_sale_contract_revision_source_archive.sql');
  assert.match(migration, /ADD COLUMN IF NOT EXISTS source_signed_pdf_sha256 text NULL/);
  assert.match(migration, /é imutável/);
  assert.match(migration, /OLD\.status = 'PENDING' AND NEW\.status = 'GENERATED' AND NEW\.source_signed_pdf_sha256 IS NULL/);
  const artifact = read('lib/saleContractSignedArtifact.ts');
  assert.match(artifact, /loadArchivedSignedContractPdf\(/);
  assert.match(artifact, /source: 'archived_signed'/);
  assert.match(read('app/api/contracts/[id]/pdf/route.ts'), /'X-SV-Pdf-Sha256'/);
  pass('arquivo: migration aditiva com imutabilidade e entrega do PDF preservado na rota padrão');
})();

// ── Contrato substituído: somente consulta ─────────────────────────────────
{
  const page = read('app/contracts/page.tsx');
  assert.match(page, /\{!selectedIsSuperseded && \(\s*<ActionBtn\s*onClick=\{handleReenviar\}/);
  for (const handler of ['handleReenviar', 'handleCancelar', 'openRegenerateModal', 'handleGerarCarne']) {
    const at = page.indexOf(`const ${handler} = `);
    assert.ok(at > 0, handler);
    assert.match(page.slice(at, at + 400), /if \(selectedIsSuperseded\) \{\s*alert\(SUPERSEDED_ACTION_MESSAGE\);\s*return;/, handler);
  }
  assert.match(page, /normalizeContractStatus\(selectedContract\.status\) === "superseded"/);
  for (const kept of ['label="Baixar PDF"', 'label="Imprimir"', 'onClick={handleImprimir}']) {
    assert.ok(page.includes(kept), `mantém ${kept}`);
  }
  assert.match(
    read('lib/saleContractSignatureService.ts'),
    /\['cancelado', 'cancelled', 'canceled', 'superseded'\]\.includes\(status\)\) \{\s*throw new SaleContractSignatureError\(\s*'Contrato cancelado ou substituído/,
    'bloqueio no servidor mantido',
  );
  pass('substituído: reenviar, cancelar, regenerar e carnê ocultos; consulta mantida; bloqueio no servidor');
}

// ── Editar Venda: valor padrão não é alteração cadastral ───────────────────
{
  const customerBefore = { name: 'Comprador', cpf_cnpj: '52998224725', rg: '123', rg_issuer: 'SSP', rg_issuer_state: null, state_uf: 'GO', profession: null };
  const saleBefore = { has_spouse: false };
  const baselineForm = { name: 'Comprador', rg: '123', rg_issuer: 'SSP', rg_issuer_state: 'GO', state_uf: 'GO', profession: '', has_spouse: false };
  const untouched = cadastralFormWithUntouchedFieldsAsPersisted({
    form: { ...baselineForm, first_due_date: '2027-01-15' },
    baselineForm,
    customerBefore,
    saleBefore,
  });
  assert.equal(untouched.rg_issuer_state, '', 'UF emissor preenchida por padrão volta ao valor gravado');
  assert.equal(
    buildCadastralCustomerPatch({ customerBefore, form: untouched, allowCpfChange: false }).rg_issuer_state,
    null,
    'UF emissor padrão não é gravada',
  );
  assert.equal(
    hasSaleCadastralFormChanges({ saleBefore, customerBefore, form: untouched }),
    false,
    'só vencimento: sem alteração cadastral',
  );

  const edited = cadastralFormWithUntouchedFieldsAsPersisted({
    form: { ...baselineForm, rg_issuer_state: 'SP', profession: 'Professor' },
    baselineForm,
    customerBefore,
    saleBefore,
  });
  assert.equal(edited.rg_issuer_state, 'SP');
  assert.equal(edited.profession, 'Professor');
  assert.equal(hasSaleCadastralFormChanges({ saleBefore, customerBefore, form: edited }), true, 'alteração real continua detectada');
  assert.equal(
    cadastralFormWithUntouchedFieldsAsPersisted({ form: edited, baselineForm: null, customerBefore, saleBefore }),
    edited,
  );

  const gis = read('components/map/GISMap.tsx');
  assert.match(gis, /data = cadastralFormWithUntouchedFieldsAsPersisted\(\{/);
  pass('Editar Venda: padrões exibidos não viram alteração; edição real continua protegida');
}

// ── Mundo Novo (arquivos protegidos) ─────────────────────────────────────────
{
  const protectedFiles = [
    'lib/mundoNovoContractSellers.ts',
    'app/map/page.tsx',
    'app/api/projects/[id]/route.ts',
    'lib/project-form.ts',
  ];
  let base = '';
  try {
    base = execSync('git merge-base HEAD 3a5ea265', { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  } catch {
    base = '';
  }
  if (base) {
    const diff = execSync(`git diff --name-only ${base} -- ${protectedFiles.map((f) => `"${f}"`).join(' ')}`, {
      cwd: root,
    })
      .toString()
      .trim();
    assert.equal(diff, '', `arquivos protegidos do Mundo Novo alterados: ${diff}`);
    pass('Mundo Novo: arquivos protegidos intactos em relação à base de Production');
  } else {
    console.log('SKIP Mundo Novo: base 3a5ea265 indisponível neste checkout');
  }
}

archiveTestsDone.then(
  () => console.log('\nOK — nova versão integral de contrato assinado'),
  (err) => {
    console.error(err);
    process.exit(1);
  },
);
