/**
 * Bolepix v2 simulado. Nenhuma chamada real ao C6.
 * npx tsx scripts/mandatory-c6-bolepix-v2-tests.ts
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  executeC6BolepixV2Create,
  executeC6BolepixV2Get,
  executeC6BolepixV2Pdf,
  C6BolepixV2LiveDisabledError,
} from '../lib/banking/c6/c6BolepixV2Client';
import { C6BolepixV2ValidationError } from '../lib/banking/c6/c6BolepixV2Validation';
import { c6BolepixV2CanShare, decideC6BolepixV2Settlement } from '../lib/banking/c6/c6BolepixV2Status';
import { C6_BOLEPIX_V2_LIVE_CALLS_ENABLED } from '../lib/banking/c6/c6BolepixV2OpenApi';

function assert(condition: boolean, message: string) {
  if (!condition) throw new Error(message);
}

const NOW = new Date('2026-11-23T12:00:00-03:00');
const REFERENCE = '01KP640RNSYXH9G41GR27RTAWP';
const payer = {
  name: 'Pagador Teste',
  taxId: '52998224725',
  address: 'Rua A, 10',
  neighborhood: 'Centro',
  city: 'Sao Paulo',
  state: 'SP',
  zipCode: '01310100',
};

const base = {
  environment: 'PRODUCTION' as const,
  externalReferenceId: REFERENCE,
  amount: 10,
  dueDate: '2026-11-23',
  description: 'Parcela de teste',
  payer,
};

function json(status: number, body: unknown) {
  return async () => ({ status, bodyText: JSON.stringify(body), contentType: 'application/json' });
}

async function main() {
  assert(C6_BOLEPIX_V2_LIVE_CALLS_ENABLED === true, 'a chamada real fica compilada e ainda exige a parcela nomeada');
  let liveBlocked = false;
  try {
    await executeC6BolepixV2Create({ input: base, now: NOW });
  } catch (error) {
    liveBlocked = error instanceof C6BolepixV2LiveDisabledError;
  }
  assert(liveBlocked, 'sem fetch simulado a emissão não sai do processo');
  let injectedCalls = 0;
  let injectedBlocked = false;
  try {
    await executeC6BolepixV2Create({
      input: base,
      now: NOW,
      fetchFn: async () => {
        injectedCalls += 1;
        return { status: 201, bodyText: '{}', contentType: 'application/json' };
      },
    });
  } catch (error) {
    injectedBlocked = error instanceof C6BolepixV2LiveDisabledError;
  }
  assert(injectedBlocked && injectedCalls === 0, 'fetch injetado sem simulação não chama o banco');

  const spec = fs.readFileSync(path.join(process.cwd(), 'docs/c6/bankslip-v2-api.yaml'), 'utf8');
  assert(spec.includes('title: Boleto com Liquidação via Barra ou Pix'), 'a spec oficial está no repositório');
  assert(spec.includes('version: 1.2.0'), 'a versão lida é 1.2.0');
  assert(spec.includes('Carteira para **produção** sendo a carteira do número: 15'), 'a carteira 15 está na spec');

  const created = await executeC6BolepixV2Create({
    input: { ...base, pixKey: '123e4567-e89b-12d3-a456-426614174000' },
    now: NOW,
    allowSimulatedHttp: true, fetchFn: json(201, {
      id: '01HVSBSTN8CCTCTEQT6MC7TD4B',
      external_reference_id: REFERENCE,
      amount: 10,
      due_date: '2026-11-23',
      status: 'CREATED',
      payment_method: {
        bank_slip: {
          billing_scheme: '15',
          billing_type: '3',
          digitable_line: '33690000000000000000000000000000000000000000000',
          bar_code: '33690000000000000000000000000000000000000000',
          our_number: '356077509',
        },
        pix: { qr_code: '00020126580014BR.GOV.BCB.PIX', image_content: 'aW1n' },
      },
    }),
  });
  const sent = created.body as {
    payment_method: { bank_slip: { billing_scheme: string }; pix?: { type: string; key: string } };
  };
  assert(created.disposition === 'succeeded' && created.fields?.ourNumber === '356077509', 'sucesso só com id oficial');
  assert(sent.payment_method.bank_slip.billing_scheme === '15', 'produção usa a carteira 15 da spec');
  assert(sent.payment_method.pix?.type === 'EVP', 'Pix só segue com chave EVP informada');
  assert(!JSON.stringify(sent).includes('wallet_code'), 'o payload não inventa carteira 10');

  const withoutPix = await executeC6BolepixV2Create({
    input: base,
    now: NOW,
    allowSimulatedHttp: true, fetchFn: json(201, { id: '01HVSBSTN8CCTCTEQT6MC7TD4C', status: 'CREATED', payment_method: { bank_slip: {} } }),
  });
  assert(!('pix' in (withoutPix.body.payment_method as object)), 'sem chave Pix o bloco não é enviado');
  assert(withoutPix.fields?.pixCopyPaste == null, 'Pix ausente não é fabricado');

  let invalidPix = false;
  try {
    await executeC6BolepixV2Create({
      input: { ...base, pixKey: 'email@exemplo.com' },
      now: NOW,
      allowSimulatedHttp: true, fetchFn: json(201, { id: 'x' }),
    });
  } catch (error) {
    invalidPix = error instanceof C6BolepixV2ValidationError;
  }
  assert(invalidPix, 'chave Pix que não é EVP é recusada antes da chamada');

  const built = (await import('../lib/banking/c6/c6BolepixV2Validation')).buildC6BolepixV2CreateBody(base, NOW) as {
    payment_method: { bank_slip: { billing_scheme: string } };
  };
  assert(built.payment_method.bank_slip.billing_scheme === '15', 'o construtor fixa 15 em produção');
  const sandbox = (await import('../lib/banking/c6/c6BolepixV2Validation')).buildC6BolepixV2CreateBody(
    { ...base, environment: 'SANDBOX' },
    NOW,
  ) as { payment_method: { bank_slip: { billing_scheme: string } } };
  assert(sandbox.payment_method.bank_slip.billing_scheme === '21', 'sandbox usa a carteira 21 da spec');

  let calls = 0;
  const ambiguous = await executeC6BolepixV2Create({
    input: base,
    now: NOW,
    allowSimulatedHttp: true, fetchFn: async () => {
      calls += 1;
      return { status: 201, bodyText: '{"amount":10}', contentType: 'application/json' };
    },
  });
  assert(ambiguous.disposition === 'uncertain' && calls === 1, 'HTTP 201 sem id fica incerto');
  assert(ambiguous.disposition !== 'rejected', 'resposta incerta não libera nova emissão automática');

  const rejected = await executeC6BolepixV2Create({
    input: base,
    now: NOW,
    allowSimulatedHttp: true, fetchFn: json(422, { error: 'invalid' }),
  });
  assert(rejected.disposition === 'rejected' && rejected.httpStatus === 422, '422 sem id é rejeição definitiva');

  const unavailable = await executeC6BolepixV2Create({
    input: base,
    now: NOW,
    allowSimulatedHttp: true, fetchFn: async () => {
      throw new Error('timeout');
    },
  });
  assert(unavailable.disposition === 'uncertain' && unavailable.httpStatus === null, 'timeout não confirma a cobrança');

  const server = await executeC6BolepixV2Create({
    input: base,
    now: NOW,
    allowSimulatedHttp: true, fetchFn: json(503, { error: 'down' }),
  });
  assert(server.disposition === 'uncertain', '5xx permanece incerto');

  const queried = await executeC6BolepixV2Get({
    environment: 'PRODUCTION',
    externalReferenceId: REFERENCE,
    allowSimulatedHttp: true, fetchFn: json(200, {
      id: '01HVSBSTN8CCTCTEQT6MC7TD4B',
      external_reference_id: REFERENCE,
      status: 'CREATED',
      payment_method: { bank_slip: { billing_type: '3', billing_scheme: '15' }, pix: null },
    }),
  });
  assert(queried.httpStatus === 200 && queried.fields?.billingType === '3', 'a consulta lê a modalidade oficial');

  const pdf = await executeC6BolepixV2Pdf({
    environment: 'PRODUCTION',
    externalReferenceId: REFERENCE,
    allowSimulatedHttp: true, fetchFn: async (url, init) => {
      assert(url.endsWith(`/${REFERENCE}/pdf`), 'o PDF usa a referência externa');
      assert(init.headers.Accept === 'application/pdf', 'o PDF pede application/pdf');
      return { status: 200, bodyText: '%PDF-1.4', contentType: 'application/pdf' };
    },
  });
  assert(pdf.ok && pdf.pdfBytes != null, 'PDF oficial só vale com %PDF');
  const missingPdf = await executeC6BolepixV2Pdf({
    environment: 'PRODUCTION',
    externalReferenceId: REFERENCE,
    allowSimulatedHttp: true, fetchFn: async () => ({ status: 404, bodyText: '{"error":"missing"}', contentType: 'application/json' }),
  });
  assert(!missingPdf.ok && missingPdf.httpStatus === 404, 'o status real do PDF é preservado');

  assert(!decideC6BolepixV2Settlement({ status: 'CREATED', billingType: '3' }).settleCash, 'CREATED não baixa');
  assert(
    !decideC6BolepixV2Settlement({ status: 'WAITING_CONFIRMATION' }).settleCash,
    'confirmação sem crédito não baixa',
  );
  const paid = decideC6BolepixV2Settlement({
    status: 'PAID',
    payments: [{ amount: '10.00', paymentType: 'PIX', paymentDate: '2026-11-23' }],
  });
  assert(paid.settleCash && paid.paymentType === 'PIX', 'Pix liquidado é evidência oficial');
  assert(!decideC6BolepixV2Settlement({ status: 'PAID', payments: [] }).settleCash, 'PAID sem pagamento não baixa');
  assert(
    c6BolepixV2CanShare({ status: 'CREATED', billingType: '3', digitableLine: '33690' }) &&
      !c6BolepixV2CanShare({ status: 'CREATED', billingType: null, digitableLine: '33690' }),
    'compartilhar exige a modalidade registrada devolvida pelo banco',
  );

  const v1 = fs.readFileSync(path.join(process.cwd(), 'lib/banking/c6/c6BoletoEndpoints.ts'), 'utf8');
  assert(v1.includes('/v1/bank_slips/'), 'a cobrança antiga continua na API v1');
  const emit = fs.readFileSync(path.join(process.cwd(), 'lib/banking/c6/c6InstallmentCharge.ts'), 'utf8');
  assert(emit.includes('recoverC6BolepixEmissionKey') || emit.includes('c6BolepixV2PayloadFromSealedKey'), 'a emissão decifra a EVP no servidor');
  assert(emit.includes('reserve_c6_bolepix'), 'a emissão nova reserva só o Bolepix');
  assert(!emit.includes('executeC6BankSlipCreate') && !emit.includes('reserve_c6_boleto'), 'a emissão nova não usa a v1');

  const sql = fs.readFileSync(
    path.join(process.cwd(), 'supabase/migrations/20261123120000_c6_bolepix_v2_reservation.sql'),
    'utf8',
  );
  assert(sql.includes("external_reference_id ~ '^[A-Z0-9]{26}$'"), 'a reserva v2 exige 26 caracteres');
  assert(sql.includes('c6_bolepix_reservations_receipt_unique'), 'a mesma parcela não pode ter duas reservas');
  assert(sql.includes('company_id'), 'a reserva isola a empresa');
  assert(!sql.includes('UPDATE public.finance_receipts'), 'a migration não altera recebível');
  assert(!sql.includes('UPDATE public.c6_boleto_reservations'), 'a migration não altera a reserva v1');
  assert(!sql.includes('UPDATE public.bank_charges'), 'a migration não altera cobrança já gravada');
  assert(sql.includes('c6_bolepix_reservations_company_fk'), 'a reserva referencia a empresa');
  assert(sql.includes('REVOKE ALL ON TABLE public.c6_bolepix_pix_keys FROM PUBLIC, anon, authenticated, service_role'), 'anon e authenticated não recebem a tabela');
  assert(!sql.includes('GRANT TRUNCATE') && !sql.includes('GRANT ALL'), 'a migration não concede TRUNCATE nem ALL');
  assert(sql.includes('trg_c6_boleto_reservations_block_bolepix'), 'um insert v1 é recusado quando a v2 já existe');
  assert(sql.includes('ENABLE ROW LEVEL SECURITY'), 'RLS fica ligado nas três tabelas');

  const reservation = await import('../lib/banking/c6/c6BolepixV2Reservation');
  const fingerprint = reservation.c6BolepixRequestFingerprint({
    amount: '10.00',
    dueDate: '2026-11-23',
    taxId: '52998224725',
    reference: REFERENCE,
    receiptId: 'receipt-1',
  });
  const first = reservation.reserveC6Bolepix([], {
    companyId: 'company-a',
    integrationId: 'integration-a',
    integrationCompanyId: 'company-a',
    receiptCompanyId: 'company-a',
    financeReceiptId: 'receipt-1',
    externalReferenceId: REFERENCE,
    requestFingerprint: fingerprint,
  });
  const second = reservation.reserveC6Bolepix(first.rows, {
    companyId: 'company-a',
    integrationId: 'integration-a',
    integrationCompanyId: 'company-a',
    receiptCompanyId: 'company-a',
    financeReceiptId: 'receipt-1',
    externalReferenceId: REFERENCE,
    requestFingerprint: fingerprint,
  });
  assert(first.accepted && !second.accepted && second.rows.length === 1, 'a segunda reserva da mesma parcela é bloqueada');
  const blockedByV1 = reservation.reserveC6Bolepix([], {
    companyId: 'company-a',
    integrationId: 'integration-a',
    integrationCompanyId: 'company-a',
    receiptCompanyId: 'company-a',
    financeReceiptId: 'receipt-old',
    externalReferenceId: '01KP640RNSYXH9G41GR27RTAWQ',
    requestFingerprint: fingerprint,
    v1Status: 'SUCCEEDED',
    v1SlipId: '01M8OLD',
  });
  assert(!blockedByV1.accepted && blockedByV1.rows.length === 0, 'reserva v1 impede a v2 da mesma parcela');
  const blockedByCharge = reservation.reserveC6Bolepix([], {
    companyId: 'company-a',
    integrationId: 'integration-a',
    integrationCompanyId: 'company-a',
    receiptCompanyId: 'company-a',
    financeReceiptId: 'receipt-paid',
    externalReferenceId: '01KP640RNSYXH9G41GR27RTAWR',
    requestFingerprint: fingerprint,
    bankChargeExternalId: 'charge-1',
    bankChargeStatus: 'PAID',
  });
  assert(!blockedByCharge.accepted, 'parcela já cobrada no C6 não recebe outra versão');
  let otherCompany = false;
  try {
    reservation.reserveC6Bolepix([], {
      companyId: 'company-a',
      integrationId: 'integration-b',
      integrationCompanyId: 'company-b',
      receiptCompanyId: 'company-a',
      financeReceiptId: 'receipt-1',
      externalReferenceId: REFERENCE,
      requestFingerprint: fingerprint,
    });
  } catch (error) {
    otherCompany = error instanceof Error && error.message.includes('outra empresa');
  }
  assert(otherCompany, 'integração de outra empresa não reserva');
  const failed = reservation.completeC6Bolepix(first.rows, {
    companyId: 'company-a',
    integrationId: 'integration-a',
    externalReferenceId: REFERENCE,
    status: 'FAILED',
    httpStatus: 422,
    retryAllowed: true,
  });
  const retried = reservation.reserveC6Bolepix(failed.rows, {
    companyId: 'company-a',
    integrationId: 'integration-a',
    integrationCompanyId: 'company-a',
    receiptCompanyId: 'company-a',
    financeReceiptId: 'receipt-1',
    externalReferenceId: REFERENCE,
    requestFingerprint: fingerprint,
  });
  assert(
    !retried.accepted &&
      retried.rows[0].attemptCount === 1 &&
      retried.rows[0].externalReferenceId === REFERENCE &&
      retried.rows[0].retryAllowed === false,
    'HTTP 422 não reabre a mesma referência',
  );
  const uncertainReserve = reservation.completeC6Bolepix(first.rows, {
    companyId: 'company-a',
    integrationId: 'integration-a',
    externalReferenceId: REFERENCE,
    status: 'UNKNOWN',
    httpStatus: null,
  });
  const blockedUncertain = reservation.reserveC6Bolepix(uncertainReserve.rows, {
    companyId: 'company-a',
    integrationId: 'integration-a',
    integrationCompanyId: 'company-a',
    receiptCompanyId: 'company-a',
    financeReceiptId: 'receipt-1',
    externalReferenceId: REFERENCE,
    requestFingerprint: fingerprint,
  });
  assert(blockedUncertain.reason === 'needs_reconciliation', 'resultado incerto continua bloqueado');

  const pix = await import('../lib/banking/c6/c6BolepixV2PixKey');
  // CONFIG_WRITES_ENABLED=true no modo comercial: staging permitido com seal seguro.
  const staged = pix.stageC6BolepixPixKey(
    {
      companyId: 'company-a',
      integrationCompanyId: 'company-a',
      integrationId: 'integration-a',
      pixKey: '123e4567-e89b-12d3-a456-426614174000',
    },
    { seal: () => 'v1:simulated' },
  );
  assert(staged.fingerprint.length === 12 && !staged.encryptedKey.includes('123e4567'), 'a chave não aparece no registro');
  assert(pix.inspectC6BolepixPixKey('email@exemplo.com'), 'e-mail não é chave EVP');
  let foreignKey = false;
  try {
    pix.presentC6BolepixPixKey(staged, 'company-b');
  } catch (error) {
    foreignKey = error instanceof Error && error.message.includes('outra empresa');
  }
  assert(foreignKey, 'a chave Pix não atravessa empresa');
  const sample = '123e4567-e89b-12d3-a456-426614174000';
  const ownerKey = pix.evaluateC6BolepixPixKeyRegistration({
    role: 'OWNER',
    encryptionConfigured: true,
    replace: true,
    existing: false,
  });
  const brokerKey = pix.evaluateC6BolepixPixKeyRegistration({
    role: 'BROKER',
    encryptionConfigured: true,
    replace: true,
    existing: false,
  });
  const missingSecret = pix.evaluateC6BolepixPixKeyRegistration({
    role: 'ADMIN',
    encryptionConfigured: false,
    replace: false,
    existing: false,
  });
  assert(!ownerKey.allowed && ownerKey.status === 403, 'OWNER não cadastra a EVP');
  assert(!brokerKey.allowed, 'usuário comum não cadastra a EVP');
  assert(!missingSecret.allowed && missingSecret.status === 503, 'sem a chave de criptografia a EVP não é gravada');
  assert(!missingSecret.reason.includes('=') && missingSecret.reason.includes('BANKING_CREDENTIALS_ENCRYPTION_KEY'), 'o nome da variável não revela o segredo');
  const previousSecret = process.env.BANKING_CREDENTIALS_ENCRYPTION_KEY;
  process.env.BANKING_CREDENTIALS_ENCRYPTION_KEY = 'teste-fase-4a-chave-bancaria';
  try {
    const linked = {
      integration: { companyId: 'company-a', provider: 'C6' },
      account: { companyId: 'company-a', integrationId: 'integration-a', active: true },
      existing: null,
    };
    const saved = pix.prepareC6BolepixPixKeyWrite({
      role: 'ADMIN',
      companyId: 'company-a',
      integrationId: 'integration-a',
      financialAccountId: 'account-a',
      pixKey: sample,
      replace: false,
      encryptionConfigured: true,
      lookup: linked,
    });
    assert(saved.publicView.configured && saved.publicView.emissionEnabled === false, 'cadastrar a EVP não liga a emissão');
    assert(!saved.publicView.mask?.includes(sample) && !JSON.stringify(saved.publicView).includes(sample), 'a resposta não devolve a chave');
    assert(saved.record.encryptedKey.startsWith('v1:') && !saved.record.encryptedKey.includes(sample), 'a chave fica cifrada');
    assert(pix.openC6BolepixPixKey(saved.record.encryptedKey) === sample, 'a cifra autenticada abre a mesma EVP');
    const masked = pix.maskC6BolepixPixKey(saved.record);
    assert(masked.mask === `EVP ••••${saved.record.fingerprint.slice(-4)}` && !masked.mask.includes(sample), 'a tela só mostra a máscara');
    let otherAccount = false;
    try {
      pix.prepareC6BolepixPixKeyWrite({
        role: 'ADMIN',
        companyId: 'company-a',
        integrationId: 'integration-a',
        financialAccountId: 'account-b',
        pixKey: sample,
        replace: false,
        encryptionConfigured: true,
        lookup: {
          integration: linked.integration,
          account: { companyId: 'company-a', integrationId: 'integration-b', active: true },
          existing: null,
        },
      });
    } catch (error) {
      otherAccount = error instanceof Error && error.message.includes('CNPJ igual não basta');
    }
    assert(otherAccount, 'conta de outra integração C6 não recebe a EVP');
    let replacedBlocked = false;
    try {
      pix.prepareC6BolepixPixKeyWrite({
        role: 'COMPANY_ADMIN',
        companyId: 'company-a',
        integrationId: 'integration-a',
        financialAccountId: 'account-a',
        pixKey: '123e4567-e89b-12d3-a456-426614174001',
        replace: false,
        encryptionConfigured: true,
        lookup: { ...linked, existing: { encryptedKey: saved.record.encryptedKey, fingerprint: saved.record.fingerprint } },
      });
    } catch (error) {
      replacedBlocked = error instanceof pix.C6BolepixPixKeyAccessError && error.status === 409;
    }
    assert(replacedBlocked, 'substituir a EVP exige autorização explícita');
    const replaced = pix.prepareC6BolepixPixKeyWrite({
      role: 'ADMIN_EMPRESA',
      companyId: 'company-a',
      integrationId: 'integration-a',
      financialAccountId: 'account-a',
      pixKey: '123e4567-e89b-12d3-a456-426614174001',
      replace: true,
      encryptionConfigured: true,
      lookup: { ...linked, existing: { encryptedKey: saved.record.encryptedKey, fingerprint: saved.record.fingerprint } },
    });
    assert(
      replaced.publicView.replaced &&
        pix.openC6BolepixPixKey(replaced.record.encryptedKey) === '123e4567-e89b-12d3-a456-426614174001',
      'o administrador substitui a EVP',
    );
    const foreignSecret = (await import('../lib/banking/credentialsCrypto')).encryptBankingSecret('segredo-de-outra-funcao');
    let purposeBlocked = false;
    try {
      pix.openC6BolepixPixKey(foreignSecret);
    } catch (error) {
      purposeBlocked = error instanceof pix.C6BolepixPixKeyAccessError;
    }
    assert(purposeBlocked, 'um segredo bancário de outra função não vale como EVP');
  } finally {
    if (previousSecret == null) delete process.env.BANKING_CREDENTIALS_ENCRYPTION_KEY;
    else process.env.BANKING_CREDENTIALS_ENCRYPTION_KEY = previousSecret;
  }

  const official = await import('../lib/banking/c6/c6BolepixV2Official');
  const stored = official.officialC6BolepixFromResponse({
    companyId: 'company-a',
    integrationId: 'integration-a',
    financeReceiptId: 'receipt-2',
    body: {
      id: '01HVSBSTN8CCTCTEQT6MC7TD4B',
      external_reference_id: REFERENCE,
      amount: 10,
      due_date: '2026-11-23',
      status: 'CREATED',
      payment_method: { bank_slip: { billing_scheme: '15', billing_type: '3', our_number: '356077509' } },
    },
    pdfBytes: Buffer.from('%PDF-1.4'),
  });
  assert(stored.pixCopyPaste == null && stored.ourNumber === '356077509', 'persistência não fabrica Pix');
  assert(stored.pdfSha256 != null && stored.settlementMethod == null, 'PDF oficial não liquida a parcela');
  const legacy = {
    id: 'charge-v1',
    companyId: 'company-a',
    customerId: null,
    saleId: null,
    installmentId: 'receipt-old',
    asaasPaymentId: '01M8OLD',
    billingType: 'BOLETO' as const,
    status: 'REGISTERED' as const,
    value: 10,
    dueDate: '2026-11-22',
    invoiceUrl: null,
    bankSlipUrl: null,
    bankSlipIdentification: '33690',
    pixQrCode: null,
    pixCopyPaste: null,
    financialAccountId: null,
    paymentLink: null,
    paidAt: null,
    createdAt: '',
    updatedAt: '',
  };
  const merged = official.mergeC6BolepixOfficial([legacy], [stored], 'company-a');
  assert(merged[0].asaasPaymentId === '01M8OLD' && merged[0].pixCopyPaste == null, 'cobrança v1 permanece intacta');
  assert(merged[1]?.c6Bolepix?.api === 'v2' && merged[1].value === 10, 'cobrança v2 entra só com dados oficiais');

  const reconcile = await import('../lib/banking/c6/c6BolepixV2Reconcile');
  const createdDecision = reconcile.reconcileC6BolepixV2Query({ status: 'CREATED', billingType: '3' });
  const waiting = reconcile.reconcileC6BolepixV2Query({ status: 'WAITING_CONFIRMATION' });
  const settled = reconcile.reconcileC6BolepixV2Query({
    status: 'PAID',
    payments: [{ amount: '10.00', paymentType: 'BANK_SLIP', paymentDate: '2026-11-23', externalPaymentId: '01KVG41MYPFJRCJE4AVK9NCFQ1' }],
  });
  const settledGranted = reconcile.reconcileC6BolepixV2Query({
    status: 'PAID',
    settlementGranted: true,
    payments: [{ amount: '10.00', paymentType: 'BANK_SLIP', paymentDate: '2026-11-23', externalPaymentId: '01KVG41MYPFJRCJE4AVK9NCFQ1' }],
  });
  assert(!createdDecision.settleCash && !createdDecision.writesFinance, 'CREATED não baixa');
  assert(!waiting.settleCash, 'WAITING_CONFIRMATION não baixa');
  assert(settled.settleCash && settled.writesFinance === false && settled.paymentType === 'BANK_SLIP', 'sem settlementGranted não grava caixa');
  assert(settledGranted.settleCash && settledGranted.writesFinance === true, 'com settlementGranted e payment id grava caixa');
  const persist = await import('../lib/banking/c6/c6BolepixV2Persist');
  assert(
    persist.normalizeC6BolepixOfficialStatus(null, { createSucceeded: true }) === 'CREATED',
    'create 201 sem status persiste como CREATED localmente',
  );
  assert(persist.normalizeC6BolepixOfficialStatus(null) == null, 'consulta sem status não fabrica PAID');
  assert(persist.normalizeC6BolepixOfficialStatus('PAID') === 'PAID', 'status oficial do banco é preservado');
  const persistSrc = fs.readFileSync(path.join(process.cwd(), 'lib/banking/c6/c6BolepixV2Persist.ts'), 'utf8');
  assert(
    persistSrc.includes('não apaga evidência oficial já gravada') &&
      persistSrc.includes('payload.pix_copy_paste || prev.pix_copy_paste') &&
      persistSrc.includes('payload.digitable_line || prev.digitable_line') &&
      persistSrc.includes('base.barcode || existing.data.barcode') &&
      persistSrc.includes('C6_BOLEPIX_V2_HOMOLOG_017_OFFICIAL_PIX_EMV'),
    'consulta GET não sobrescreve Pix/linha/código oficiais com vazio',
  );
  const list = await import('../lib/banking/c6/c6BolepixV2List');
  const picked = list.pickC6BolepixV2ListedItem(
    {
      content: [
        {
          external_reference_id: '654367FFC8AC3DBB0B1CFD54E7',
          status: 'PAID',
          payments: [
            {
              amount: '5.00',
              payment_type: 'PIX',
              payment_date: '2026-12-08',
              external_payment_id: '01KVG41MYPFJRCJE4AVK9NCFQ1',
            },
          ],
        },
      ],
    },
    '654367FFC8AC3DBB0B1CFD54E7',
  );
  assert(picked.payments.length === 1 && picked.payments[0].paymentType === 'PIX', 'listagem oficial devolve payments[]');
  const settlementGates = await import('../lib/banking/c6/c6BolepixV2OpenApi');
  assert(
    settlementGates.C6_BOLEPIX_V2_HOMOLOG_017_OFFICIAL_PIX_EMV.includes('br.gov.bcb.pix') &&
      settlementGates.C6_BOLEPIX_V2_HOMOLOG_017_OFFICIAL_PIX_EMV.includes('01XhwNFp6yE8BbsvvHvn3RhS8DmXEnMMFha0hK6qHeiL8i75'),
    'EMV oficial do 017 está versionado a partir do HTTP 201',
  );
  assert(
    settlementGates.isC6BolepixV2SettlementPermitted(
      'f26f2331-1885-4ac6-8d0e-4131cc8a8014',
      'b5cc1de3-172b-4926-a528-36cebc14db51',
      'aa35f316-d8bc-4efc-ba09-bebad1684782',
      false,
    ),
    'allowlist permite liquidar o 018 mesmo com settlement_enabled false',
  );
  assert(
    !settlementGates.isC6BolepixV2SettlementPermitted(
      'f26f2331-1885-4ac6-8d0e-4131cc8a8014',
      'b5cc1de3-172b-4926-a528-36cebc14db51',
      '567dd13c-7b2a-4067-a238-8b08181c5752',
      false,
    ),
    '017 permanece fora da allowlist de liquidação do teste final',
  );
  const restoreSrc = fs.readFileSync(
    path.join(process.cwd(), 'lib/banking/c6/c6Homolog017PixRestore.ts'),
    'utf8',
  );
  assert(
    restoreSrc.includes('C6_BOLEPIX_V2_HOMOLOG_017_OFFICIAL_PIX_EMV') &&
      restoreSrc.includes('C6_BOLEPIX_V2_HOMOLOG_017_RECEIPT_ID') &&
      restoreSrc.includes('Não fabrica EMV novo') &&
      !restoreSrc.includes('settle_company_c6_bank_slip'),
    'restauração do EMV 017 não liquida e usa só o EMV oficial',
  );
  assert(
    settlementGates.isC6BolepixV2SettlementReleasedReceipt(
      'f26f2331-1885-4ac6-8d0e-4131cc8a8014',
      'b5cc1de3-172b-4926-a528-36cebc14db51',
      'aa35f316-d8bc-4efc-ba09-bebad1684782',
    ),
    'allowlist de liquidação libera só o 018 / L91',
  );
  assert(
    !settlementGates.isC6BolepixV2SettlementReleasedReceipt(
      'f26f2331-1885-4ac6-8d0e-4131cc8a8014',
      'b5cc1de3-172b-4926-a528-36cebc14db51',
      '5b3c6f69-db38-4d97-95b4-fecf102a2036',
    ),
    '016 permanece fora da liquidação',
  );
  assert(settlementGates.C6_BOLEPIX_V2_COMMERCIAL_MODE === true, 'modo comercial compilado ligado');
  assert(!reconcile.reconcileC6BolepixV2Webhook().settleCash, 'webhook sem contrato não baixa');
  assert(!reconcile.reconcileC6BolepixV2Query({ status: 'CANCELED' }).settleCash, 'cancelamento não baixa');
  const foreignSettlement = reconcile.reconcileC6BolepixV2Query({
    status: 'PAID',
    expectedCompanyId: 'company-a',
    companyId: 'company-b',
    settlementGranted: true,
    payments: [{ amount: '10.00', paymentType: 'PIX', paymentDate: '2026-11-23', externalPaymentId: 'pay-1' }],
  });
  const duplicateSettlement = reconcile.reconcileC6BolepixV2Query({
    status: 'PAID',
    expectedCompanyId: 'company-a',
    companyId: 'company-a',
    settlementGranted: true,
    payments: [{ amount: '10.00', paymentType: 'PIX', paymentDate: '2026-11-23', externalPaymentId: 'pay-1' }],
    settledPaymentIds: ['pay-1'],
  });
  assert(!foreignSettlement.settleCash && !duplicateSettlement.settleCash, 'empresa diferente e pagamento repetido não baixam');

  const actions = await import('../lib/charges/c6ChargeActions');
  const v2Actions = actions.resolveC6ChargeActions({
    externalId: '01HVSBSTN8CCTCTEQT6MC7TD4B',
    status: 'REGISTERED',
    digitableLine: '33690',
    installmentPaid: false,
    ownerReadOnly: false,
    uncertain: false,
    bolepix: {
      api: 'v2',
      bankStatus: 'CREATED',
      billingType: null,
      pixCopyPaste: '000201',
      pixQrAvailable: false,
      pdfAvailable: true,
      statusMessage: 'Cobrança criada. O contrato não afirma registro na rede bancária.',
    },
  });
  assert(v2Actions.showView && v2Actions.showCopyPix && !v2Actions.showWhatsApp && !v2Actions.showGenerate, 'Bolepix criado não é compartilhado como pagamento na rede');
  const route = fs.readFileSync(path.join(process.cwd(), 'app/api/banking/c6/bolepix/pix-key/route.ts'), 'utf8');
  const pixSource = fs.readFileSync(path.join(process.cwd(), 'lib/banking/c6/c6BolepixV2PixKey.ts'), 'utf8');
  assert(route.includes('request.json') && route.includes('prepareC6BolepixPixKeyWrite'), 'a rota grava a EVP só depois da validação');
  assert(!route.includes('console.') && !pixSource.includes('console.'), 'a chave não é escrita em log');
  assert(!route.includes('executeC6Bolepix') && route.includes('emissionEnabled: false'), 'cadastrar a EVP não emite boleto');
  assert(!route.includes('client_secret') && !route.includes('certificate'), 'a rota não altera credencial C6');
  const panel = fs.readFileSync(path.join(process.cwd(), 'components/finance/C6BankConfigPanel.tsx'), 'utf8');
  assert(panel.includes('Bolepix v2 — Chave Pix'), 'o painel tem a seção da chave');
  assert(panel.includes('Cadastrar a chave não ativa a emissão'), 'a tela avisa que a emissão continua desligada');
  const migration = fs.readFileSync(
    path.join(process.cwd(), 'supabase/migrations/20261123120000_c6_bolepix_v2_reservation.sql'),
    'utf8',
  );
  const raceA = reservation.reserveC6Bolepix([], {
    companyId: 'company-a',
    integrationId: 'integration-a',
    integrationCompanyId: 'company-a',
    receiptCompanyId: 'company-a',
    financeReceiptId: 'receipt-race',
    externalReferenceId: '01KP640RNSYXH9G41GR27RTAXA',
    requestFingerprint: fingerprint,
  });
  const raceB = reservation.reserveC6Bolepix([], {
    companyId: 'company-a',
    integrationId: 'integration-a',
    integrationCompanyId: 'company-a',
    receiptCompanyId: 'company-a',
    financeReceiptId: 'receipt-race',
    externalReferenceId: '01KP640RNSYXH9G41GR27RTAYA',
    requestFingerprint: fingerprint,
  });
  assert(raceA.accepted && raceB.accepted, 'o modelo em memória não serializa duas reservas simultâneas');
  assert(
    migration.includes('c6_bolepix_reservations_receipt_unique') && migration.includes('pg_advisory_xact_lock'),
    'o banco aplica unicidade e trava transacional na reserva',
  );

  const retryableV1 = reservation.reserveC6Bolepix([], {
    companyId: 'company-a',
    integrationId: 'integration-a',
    integrationCompanyId: 'company-a',
    receiptCompanyId: 'company-a',
    financeReceiptId: 'receipt-retry',
    externalReferenceId: '01KP640RNSYXH9G41GR27RTAXB',
    requestFingerprint: fingerprint,
    v1Status: 'FAILED',
    v1RetryAllowed: true,
  });
  assert(!retryableV1.accepted, 'reserva v1 com nova tentativa impede a v2');
  const otherCompanyReserve = reservation.reserveC6Bolepix([], {
    companyId: 'company-b',
    integrationId: 'integration-b',
    integrationCompanyId: 'company-b',
    receiptCompanyId: 'company-b',
    financeReceiptId: 'receipt-other',
    externalReferenceId: '01KP640RNSYXH9G41GR27RTAXC',
    requestFingerprint: fingerprint,
  });
  assert(otherCompanyReserve.accepted, 'outra empresa reserva a própria parcela');

  const emission = await import('../lib/banking/c6/c6BolepixV2Emission');
  let pixRequired = false;
  try {
    emission.buildC6BolepixV2EmissionBody({
      environment: 'SANDBOX',
      externalReferenceId: emission.c6BolepixV2ReferenceForInstallment('receipt-1'),
      amount: 10,
      dueDate: '2026-11-23',
      description: 'Parcela',
      payer,
    });
  } catch (error) {
    pixRequired = error instanceof emission.C6BolepixPixKeyRequiredError;
  }
  assert(pixRequired, 'sem EVP a emissão Bolepix não segue sem Pix');
  const bolepixBody = emission.buildC6BolepixV2EmissionBody(
    {
      environment: 'PRODUCTION',
      externalReferenceId: emission.c6BolepixV2ReferenceForInstallment('receipt-1'),
      amount: 10,
      dueDate: '2026-11-23',
      description: 'Parcela',
      payer,
      pixKey: '123e4567-e89b-12d3-a456-426614174000',
    },
    NOW,
  ) as { payment_method: { bank_slip: { billing_scheme: string }; pix: { type: string; key: string } } };
  assert(bolepixBody.payment_method.bank_slip.billing_scheme === '15', 'produção usa a carteira 15');
  assert(bolepixBody.payment_method.pix.type === 'EVP', 'a EVP cadastrada entra no pedido');
  assert(!JSON.stringify(bolepixBody).includes('"10"'), 'a carteira impressa 10 não é enviada');
  const emitter = fs.readFileSync(path.join(process.cwd(), 'lib/banking/c6/c6InstallmentCharge.ts'), 'utf8');
  const creator = fs.readFileSync(path.join(process.cwd(), 'lib/banking/c6/c6BoletoClient.ts'), 'utf8');
  assert(!emitter.includes('executeC6BankSlipCreate'), 'o fluxo da parcela não emite pela v1');
  assert(creator.includes('C6V1EmissionRetiredError'), 'o POST v1 está desativado no cliente');
  const raceMigration = fs.readFileSync(
    path.join(process.cwd(), 'supabase/migrations/20261123193000_c6_bolepix_close_v1_retry_race.sql'),
    'utf8',
  );
  assert(raceMigration.includes("status = 'FAILED' AND retry_allowed IS TRUE"), 'a migration fecha a tentativa v1');
  assert(raceMigration.includes('BEFORE UPDATE'), 'a migration protege o UPDATE da reserva v1');
  assert(raceMigration.includes("pg_advisory_xact_lock"), 'a migration usa o mesmo lock da reserva v1');
  assert(!/update\s+public\.finance_receipts/i.test(raceMigration), 'a migration não altera recebíveis');
  assert(!/delete\s+from\s+public\.c6_boleto_reservations/i.test(raceMigration), 'a migration não apaga o histórico v1');

  const issue = await import('../lib/banking/c6/c6BolepixV2Issue');
  const openApi = await import('../lib/banking/c6/c6BolepixV2OpenApi');
  assert(openApi.C6_BOLEPIX_V2_LIVE_CALLS_ENABLED === true, 'a chamada real fica compilada');
  assert(openApi.C6_BOLEPIX_V2_RELEASED_INTEGRATIONS.length === 1, 'uma integração está nomeada');
  assert(openApi.C6_BOLEPIX_V2_RELEASED_RECEIPTS.length === 1, 'uma parcela de homologação está nomeada');
  assert(openApi.C6_BOLEPIX_V2_ARCHIVED_RECEIPTS.length === 1, 'a parcela antiga permanece arquivada');
  assert(openApi.C6_BOLEPIX_V2_HOMOLOG_MODALITY === 'BOLEPIX_PIX', 'modalidade atual é Bolepix com Pix');
  assert(openApi.C6_BOLEPIX_V2_RELEASED_RECEIPTS[0].receiptId === openApi.C6_BOLEPIX_V2_HOMOLOG_RECEIPT_PLACEHOLDER, 'allowlist aponta ao recebível de homologação');
  assert(openApi.C6_BOLEPIX_V2_HOMOLOG_RECEIPT_PLACEHOLDER === 'aa35f316-d8bc-4efc-ba09-bebad1684782', 'UUID real Mundo Novo LT91 webhook final');
  assert(openApi.C6_BOLEPIX_V2_HOMOLOG_017_RECEIPT_ID === '567dd13c-7b2a-4067-a238-8b08181c5752', 'UUID 017 preservado para restauração EMV');
  assert(openApi.C6_BOLEPIX_V2_BLOCK_QUERY_SETTLEMENT === true, 'consulta GET não liquida');
  assert(openApi.C6_BOLEPIX_V2_WEBHOOK_ONLY_SETTLEMENT === true, 'alias legado do bloqueio de consulta');
  assert(openApi.C6_BOLEPIX_V2_ALLOWLIST_SWEEP_ENABLED === true, 'sweep allowlist periódico habilitado');
  assert(openApi.C6_BOLEPIX_V2_SWEEP_INTERVAL_MINUTES === 5, 'intervalo-alvo do sweep é 5 minutos');
  assert(
    !openApi.C6_BOLEPIX_V2_RELEASED_RECEIPTS.some((row) => row.receiptId === '5b3c6f69-db38-4d97-95b4-fecf102a2036'),
    'receipt BANK_SLIP_ONLY anterior fora da allowlist de emissao',
  );
  assert(
    !openApi.isC6BolepixV2SettlementReleasedReceipt(
      'f26f2331-1885-4ac6-8d0e-4131cc8a8014',
      'b5cc1de3-172b-4926-a528-36cebc14db51',
      '5b3c6f69-db38-4d97-95b4-fecf102a2036',
    ),
    'receipt BANK_SLIP_ONLY anterior fora da allowlist de liquidacao',
  );
  assert(openApi.isC6BolepixV2ArchivedReceipt('f26f2331-1885-4ac6-8d0e-4131cc8a8014', '693281b1-4d61-4209-adcc-0b378968aed3'), 'recibo antigo arquivado');
  assert(openApi.isC6BolepixV2BlockedReference('979ED9478CCAFCE5B66C4B3FAD'), 'ref recusada bloqueada');
  const released = openApi.C6_BOLEPIX_V2_RELEASED_RECEIPTS[0];
  assert(
    openApi.isC6BolepixV2LiveReceipt(released.companyId, released.integrationId, released.receiptId),
    'a parcela nomeada passa no servidor',
  );
  for (const other of [
    '25c9d7c7-fd95-43b1-97ba-8a1953469e0e',
    '4f1f6dea-53c1-4a96-91d3-c31d1dd1dca3',
    '10c81966-7ced-4e09-9f45-df04496dcefe',
    'fb76a549-399c-4f08-975a-0b0191b096b3',
  ]) {
    assert(
      !openApi.C6_BOLEPIX_V2_RELEASED_RECEIPTS.some((row) => row.receiptId === other),
      'as outras parcelas da mesma venda ficam fora da allowlist nomeada',
    );
  }
  // Comercial: isolamento real de emissao e por emission_enabled/credenciais da empresa.
  assert(openApi.C6_BOLEPIX_V2_COMMERCIAL_MODE === true, 'modo comercial ativo');
  assert(!issue.c6BolepixV2MayCallBank('company-a', 'integration-a', false), 'sem simulação a chamada não sai');
  assert(
    !issue.c6BolepixV2MayCallBank(released.companyId, released.integrationId, false),
    'a integração sem o recibo não chama o banco',
  );
  const previousKey = process.env.BANKING_CREDENTIALS_ENCRYPTION_KEY;
  process.env.BANKING_CREDENTIALS_ENCRYPTION_KEY = 'teste-fase-4c-chave-bancaria';
  const saved = pix.prepareC6BolepixPixKeyWrite({
    role: 'ADMIN',
    companyId: 'company-a',
    integrationId: 'integration-a',
    financialAccountId: 'account-a',
    pixKey: sample,
    replace: false,
    encryptionConfigured: true,
    lookup: {
      integration: { companyId: 'company-a', provider: 'C6' },
      account: { companyId: 'company-a', integrationId: 'integration-a', active: true },
      existing: null,
    },
  });
  const sealedPayload = issue.c6BolepixV2PayloadFromSealedKey(
    {
      companyId: 'company-a',
      environment: 'PRODUCTION',
      externalReferenceId: emission.c6BolepixV2ReferenceForInstallment('receipt-1'),
      amount: 10,
      dueDate: '2026-11-23',
      description: 'Parcela',
      payer,
      encryptedKey: saved.record.encryptedKey,
      fingerprint: saved.record.fingerprint,
    },
    NOW,
  );
  const sentPix = (sealedPayload.body.payment_method as { pix: { type: string; key: string }; bank_slip: { billing_scheme: string } }).pix;
  assert(sentPix.type === 'EVP' && sentPix.key === sample, 'a EVP decifrada entra no pedido');
  assert(sentPix.key !== saved.record.fingerprint, 'a impressão digital não é a chave Pix');
  assert(/\/v2\/bank_slips$/.test(sealedPayload.endpoint) && !sealedPayload.endpoint.includes('/v1/'), 'o pedido aponta para o endpoint v2');
  assert(!JSON.stringify(issue.redactC6BolepixV2Body(sealedPayload.body)).includes(sample), 'a evidência pública não leva a EVP');
  assert(issue.redactC6BolepixSecret(`falha ${sample}`).includes('[chave]'), 'mensagem de erro não conserva a EVP');
  let bankCalls = 0;
  const issued = await executeC6BolepixV2Create({
    input: {
      environment: 'PRODUCTION',
      externalReferenceId: emission.c6BolepixV2ReferenceForInstallment('receipt-1'),
      amount: 10,
      dueDate: '2026-11-23',
      description: 'Parcela',
      payer,
      pixKey: sealedPayload.pixKey,
    },
    now: NOW,
    allowSimulatedHttp: true,
    fetchFn: async (url, init) => {
      bankCalls += 1;
      assert(/\/v2\/bank_slips(?:\/|$)/.test(url) && !url.includes('/v1/bank_slips'), 'o HTTP simulado não usa a v1');
      assert(String(init.body || '').includes(sample), 'o corpo enviado leva a EVP decifrada');
      return {
        status: 201,
        bodyText: JSON.stringify({
          id: '01HVSBSTN8CCTCTEQT6MC7TD4B',
          external_reference_id: emission.c6BolepixV2ReferenceForInstallment('receipt-1'),
          status: 'CREATED',
          amount: 10,
          due_date: '2026-11-23',
          payment_method: {
            bank_slip: { billing_scheme: '15', billing_type: '3', digitable_line: '33691', bar_code: '33692', our_number: '1' },
            pix: { qr_code: '000201', image_content: 'aW1n', mime_type: 'image/png' },
          },
        }),
        contentType: 'application/json',
      };
    },
  });
  const done = issue.completionForC6BolepixV2({
    disposition: issued.disposition,
    httpStatus: issued.httpStatus,
    chargeId: issued.fields?.id,
  });
  assert(done.status === 'SUCCEEDED' && done.automaticRetry === false && bankCalls === 1, 'HTTP 201 encerra a tentativa');
  assert(issued.fields?.status === 'CREATED', 'CREATED não é tratado como pagamento');
  const timed = await executeC6BolepixV2Create({
    input: base,
    now: NOW,
    allowSimulatedHttp: true,
    fetchFn: async () => {
      bankCalls += 1;
      throw new Error('timeout');
    },
  });
  const uncertain = issue.completionForC6BolepixV2({
    disposition: timed.disposition,
    httpStatus: timed.httpStatus,
    chargeId: timed.fields?.id,
  });
  assert(uncertain.status === 'UNKNOWN' && uncertain.automaticRetry === false, 'timeout não dispara outra emissão');
  const refused = issue.completionForC6BolepixV2({ disposition: 'rejected', httpStatus: 422, chargeId: null });
  assert(refused.status === 'FAILED' && refused.retryAllowed === false && refused.automaticRetry === false, 'rejeição definitiva não reabre a referência');
  const htmlPdf = await executeC6BolepixV2Pdf({
    environment: 'PRODUCTION',
    externalReferenceId: REFERENCE,
    allowSimulatedHttp: true,
    fetchFn: async () => ({ status: 200, bodyText: '<html></html>', contentType: 'text/html' }),
  });
  assert(!htmlPdf.ok && htmlPdf.pdfBody == null, 'arquivo que não é PDF oficial é recusado');
  assert(htmlPdf.httpStatus === 200 && htmlPdf.contentType?.includes('text/html'), 'falha de PDF preserva HTTP e Content-Type');
  assert(String(htmlPdf.bodyText || '').includes('<html'), 'falha de PDF preserva o corpo sanitizado do banco');

  const jsonPdfFail = await executeC6BolepixV2Pdf({
    environment: 'PRODUCTION',
    externalReferenceId: REFERENCE,
    allowSimulatedHttp: true,
    fetchFn: async () => ({
      status: 404,
      bodyText: JSON.stringify({ code: 'NOT_FOUND', message: 'PDF ainda não disponível' }),
      contentType: 'application/json',
    }),
  });
  assert(
    !jsonPdfFail.ok &&
      jsonPdfFail.httpStatus === 404 &&
      String(jsonPdfFail.bodyText || '').includes('NOT_FOUND'),
    '404 JSON do PDF não é mascarado',
  );

  const transport = await import('../lib/banking/c6/c6BolepixV2Transport');
  const officialBody = (await import('../lib/banking/c6/c6BolepixV2Validation')).buildC6BolepixV2CreateBody(
    { ...base, pixKey: sample },
    NOW,
  );
  const plan = transport.planC6BolepixV2Request({
    companyId: 'company-a',
    integrationId: 'integration-a',
    creds: { companyId: 'company-a', integrationId: 'integration-a', environment: 'PRODUCTION' },
    operation: 'create',
    accessToken: 'token-de-teste',
    body: officialBody,
  });
  assert(plan.url === 'https://baas-api.c6bank.info/v2/bank_slips', 'produção usa o host oficial v2');
  assert(plan.method === 'POST', 'a emissão é POST');
  assert(plan.headers.Authorization === 'Bearer token-de-teste', 'o pedido leva o Bearer');
  assert(plan.redactedHeaders.Authorization === 'Bearer [redacted]', 'o cabeçalho público não leva o token');
  assert(plan.headers['partner-software-name'] === 'SV LOTES', 'o cabeçalho do software parceiro está presente');
  assert(String(plan.body || '').includes(sample), 'o corpo oficial leva a EVP');
  assert(!JSON.stringify(plan.redactedBody).includes(sample), 'a evidência do transporte não leva a EVP');
  assert(!JSON.stringify(plan.redactedHeaders).includes('token-de-teste'), 'a evidência do transporte não leva o token');
  const pdfPlan = transport.planC6BolepixV2Request({
    companyId: 'company-a',
    integrationId: 'integration-a',
    creds: { companyId: 'company-a', integrationId: 'integration-a', environment: 'SANDBOX' },
    operation: 'pdf',
    accessToken: 'token-de-teste',
    externalReferenceId: REFERENCE,
  });
  assert(pdfPlan.url.endsWith(`/${REFERENCE}/pdf`) && pdfPlan.url.includes('baas-api-sandbox.c6bank.info'), 'o PDF usa a referência no sandbox');
  assert(pdfPlan.headers.Accept === 'application/pdf', 'o PDF pede application/pdf');
  let foreignTransport = false;
  try {
    transport.planC6BolepixV2Request({
      companyId: 'company-a',
      integrationId: 'integration-a',
      creds: { companyId: 'company-b', integrationId: 'integration-a', environment: 'PRODUCTION' },
      operation: 'get',
      accessToken: 'token-de-teste',
      externalReferenceId: REFERENCE,
    });
  } catch (error) {
    foreignTransport = error instanceof Error && error.message.includes('outra empresa');
  }
  assert(foreignTransport, 'o transporte não atravessa empresa');
  let transportCalls = 0;
  let timedOut = false;
  try {
    await transport.performC6BolepixV2Https(plan, async () => {
      transportCalls += 1;
      const { C6BoletoTransportError } = await import('../lib/banking/c6/c6BoletoClient');
      throw new C6BoletoTransportError('TIMEOUT', 'Timeout ao contatar o C6 Bank (boleto).');
    });
  } catch (error) {
    const { C6BoletoTransportError } = await import('../lib/banking/c6/c6BoletoClient');
    timedOut = error instanceof C6BoletoTransportError && error.code === 'TIMEOUT';
  }
  assert(timedOut && transportCalls === 1, 'timeout de transporte não repete a chamada');
  let liveTransportBlocked = false;
  let liveFetchCalls = 0;
  try {
    await transport.postC6BolepixV2Charge({
      companyId: 'company-a',
      integrationId: 'integration-a',
      environment: 'PRODUCTION',
      input: { ...base, pixKey: sample },
      fetchFn: async () => {
        liveFetchCalls += 1;
        return { status: 201, bodyText: '{}', contentType: 'application/json' };
      },
      now: NOW,
    });
  } catch (error) {
    const { C6BolepixV2LiveDisabledError } = await import('../lib/banking/c6/c6BolepixV2Client');
    liveTransportBlocked = error instanceof C6BolepixV2LiveDisabledError;
  }
  assert(liveTransportBlocked && liveFetchCalls === 0, 'sem liberação o mTLS não é chamado');
  const named = (await import('../lib/banking/c6/c6BolepixV2OpenApi')).C6_BOLEPIX_V2_RELEASED_RECEIPTS[0];
  let namedWithoutGrant = false;
  try {
    await transport.postC6BolepixV2Charge({
      companyId: named.companyId,
      integrationId: named.integrationId,
      receiptId: named.receiptId,
      environment: 'PRODUCTION',
      input: { ...base, pixKey: sample },
      fetchFn: async () => {
        liveFetchCalls += 1;
        return { status: 201, bodyText: '{}', contentType: 'application/json' };
      },
      now: NOW,
    });
  } catch (error) {
    const { C6BolepixV2LiveDisabledError } = await import('../lib/banking/c6/c6BolepixV2Client');
    namedWithoutGrant = error instanceof C6BolepixV2LiveDisabledError;
  }
  let siblingBlocked = false;
  try {
    await transport.postC6BolepixV2Charge({
      companyId: named.companyId,
      integrationId: named.integrationId,
      receiptId: '25c9d7c7-fd95-43b1-97ba-8a1953469e0e',
      activationGranted: true,
      environment: 'PRODUCTION',
      input: { ...base, pixKey: sample },
      fetchFn: async () => {
        liveFetchCalls += 1;
        return { status: 201, bodyText: '{}', contentType: 'application/json' };
      },
      now: NOW,
    });
  } catch (error) {
    const { C6BolepixV2LiveDisabledError } = await import('../lib/banking/c6/c6BolepixV2Client');
    siblingBlocked = error instanceof C6BolepixV2LiveDisabledError;
  }
  let namedWithoutCredentials = false;
  try {
    await transport.postC6BolepixV2Charge({
      companyId: named.companyId,
      integrationId: named.integrationId,
      receiptId: named.receiptId,
      activationGranted: true,
      environment: 'PRODUCTION',
      input: { ...base, pixKey: sample },
      now: NOW,
    });
  } catch (error) {
    const { C6BolepixV2LiveDisabledError } = await import('../lib/banking/c6/c6BolepixV2Client');
    namedWithoutCredentials = error instanceof C6BolepixV2LiveDisabledError;
  }
  assert(
    namedWithoutGrant && siblingBlocked && namedWithoutCredentials && liveFetchCalls === 0,
    'a parcela nomeada não chama o banco sem autorização nem credencial, e a parcela vizinha permanece bloqueada',
  );
  const agent = transport.createC6BolepixMtlsAgent({
    certificatePem: '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----',
    privateKeyPem: '-----BEGIN PRIVATE KEY-----\nMIIB\n-----END PRIVATE KEY-----',
  });
  agent.destroy();
  assert(agent instanceof (await import('node:https')).Agent, 'o agente reutiliza o certificado mTLS');

  const readiness = (await import('../lib/banking/c6/c6BolepixV2OpenApi')).evaluateC6BolepixV2ControlledEmission({
    companyId: 'company-a',
    integrationId: 'integration-a',
    pixConfigured: true,
    beneficiaryLinked: true,
    integrationActive: true,
    credentialsPresent: true,
    migrationConfirmed: true,
    reservationReady: true,
    adminAuthorized: true,
    testParcelNamed: true,
  });
  assert(readiness.postAllowed === true, 'modo comercial: painel libera quando a empresa esta pronta');
  const unnamed = (await import('../lib/banking/c6/c6BolepixV2OpenApi')).evaluateC6BolepixV2ControlledEmission({
    companyId: 'company-a',
    integrationId: 'integration-a',
    pixConfigured: true,
    beneficiaryLinked: true,
    integrationActive: true,
    credentialsPresent: true,
    migrationConfirmed: true,
    reservationReady: true,
    adminAuthorized: true,
    testParcelNamed: false,
  });
  assert(!unnamed.missing.includes('parcela de teste indicada'), 'modo comercial nao exige UUID de parcela de teste');

  const creds = {
    companyId: 'company-a',
    integrationId: 'integration-a',
    environment: 'SANDBOX' as const,
    clientId: 'client',
    clientSecret: 'secret',
    certificatePem: '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----',
    privateKeyPem: '-----BEGIN PRIVATE KEY-----\nMIIB\n-----END PRIVATE KEY-----',
  };
  let readCalls = 0;
  const read = await transport.readC6BolepixV2Charge({
    companyId: 'company-a',
    integrationId: 'integration-a',
    environment: 'SANDBOX',
    externalReferenceId: REFERENCE,
    ownedByCompany: true,
    credentials: creds,
    requestFn: async (plan) => {
      readCalls += 1;
      assert(plan.method === 'GET', 'a consulta oficial é GET');
      assert(plan.url.endsWith(`/${REFERENCE}`), 'a consulta usa a referência da própria cobrança');
      assert(!plan.url.includes('/v1/bank_slips/'), 'a consulta nova não usa o POST v1');
      return {
        status: 200,
        bodyText: JSON.stringify({ id: 'charge', external_reference_id: REFERENCE, status: 'CREATED' }),
        contentType: 'application/json',
      };
    },
  });
  assert(read.ok && readCalls === 1 && read.fields?.status === 'CREATED', 'a consulta v2 lê o JSON oficial');
  let foreignReads = 0;
  let foreignReadBlocked = false;
  try {
    await transport.readC6BolepixV2Charge({
      companyId: 'company-a',
      integrationId: 'integration-a',
      environment: 'SANDBOX',
      externalReferenceId: REFERENCE,
      ownedByCompany: true,
      credentials: { ...creds, companyId: 'company-b' },
      requestFn: async () => {
        foreignReads += 1;
        return { status: 200, bodyText: '{}', contentType: 'application/json' };
      },
    });
  } catch (error) {
    foreignReadBlocked = error instanceof Error && error.message.includes('outra empresa');
  }
  assert(foreignReadBlocked && foreignReads === 0, 'referência de outra empresa não consulta o banco');
  let unownedReads = 0;
  let unownedBlocked = false;
  try {
    await transport.readC6BolepixV2Charge({
      companyId: 'company-a',
      integrationId: 'integration-a',
      environment: 'SANDBOX',
      externalReferenceId: REFERENCE,
      credentials: creds,
      requestFn: async () => {
        unownedReads += 1;
        return { status: 200, bodyText: '{}', contentType: 'application/json' };
      },
    });
  } catch (error) {
    unownedBlocked = error instanceof Error && error.message.includes('desta empresa');
  }
  assert(unownedBlocked && unownedReads === 0, 'sem prova de posse a consulta não sai');
  const officialPdf = await transport.readC6BolepixV2Charge({
    companyId: 'company-a',
    integrationId: 'integration-a',
    environment: 'SANDBOX',
    externalReferenceId: REFERENCE,
    pdf: true,
    ownedByCompany: true,
    credentials: creds,
    requestFn: async (plan) => {
      assert(plan.url.endsWith(`/${REFERENCE}/pdf`), 'o PDF oficial usa a referência e /pdf');
      assert(plan.headers.Accept === 'application/pdf', 'o PDF pede o arquivo do banco');
      return { status: 200, bodyText: '%PDF-1.4 oficial', contentType: 'application/pdf' };
    },
  });
  assert(officialPdf.ok && officialPdf.pdfBody?.startsWith('%PDF'), 'o download devolve o PDF original');
  const inventedPdf = await transport.readC6BolepixV2Charge({
    companyId: 'company-a',
    integrationId: 'integration-a',
    environment: 'SANDBOX',
    externalReferenceId: REFERENCE,
    pdf: true,
    ownedByCompany: true,
    credentials: creds,
    requestFn: async () => ({ status: 200, bodyText: 'boleto ficticio', contentType: 'text/plain' }),
  });
  assert(!inventedPdf.ok && inventedPdf.pdfBody == null, 'arquivo que não é o PDF do banco é recusado');
  assert(panel.includes('financialAccountId'), 'o cadastro da chave continua exigindo a conta');
  assert(panel.includes('A emissão real permanece desligada'), 'o painel não promete emissão ligada');
  assert(!panel.includes('emissionEnabled || !pixKey'), 'a chave não fica bloqueada pela emissão desligada');
  assert(panel.includes('listC6BolepixActivationPending'), 'o painel lista cada requisito pendente');
  assert(panel.includes('emissionPending.map'), 'cada requisito pendente aparece na tela');
  assert(!panel.includes('Emissão ATIVADA'), 'o painel não anuncia emissão ativada');
  assert(!panel.includes('Emissão ativada somente para esta empresa.'), 'o sucesso não afirma que o POST abriu');
  const openApiState = await import('../lib/banking/c6/c6BolepixV2OpenApi');
  const waitingPassword = openApiState.listC6BolepixActivationPending({
    loading: false,
    persistBlocked: false,
    integrationPresent: true,
    integrationDisabled: false,
    clientIdConfigured: true,
    hasClientSecret: true,
    hasCertificate: true,
    beneficiaryLinked: true,
    pixConfigured: true,
    passwordProvided: false,
  });
  assert(
    waitingPassword.length === 1 && waitingPassword[0].includes('senha do administrador'),
    'com a EVP pronta o botão espera somente a senha',
  );
  const missingAccount = openApiState.listC6BolepixActivationPending({
    loading: false,
    persistBlocked: false,
    integrationPresent: true,
    integrationDisabled: false,
    clientIdConfigured: true,
    hasClientSecret: true,
    hasCertificate: true,
    beneficiaryLinked: false,
    pixConfigured: true,
    passwordProvided: true,
  });
  assert(missingAccount.some((item) => item.includes('conta financeira')), 'sem conta o botão continua bloqueado');
  const ready = openApiState.listC6BolepixActivationPending({
    loading: false,
    persistBlocked: false,
    integrationPresent: true,
    integrationDisabled: false,
    clientIdConfigured: true,
    hasClientSecret: true,
    hasCertificate: true,
    beneficiaryLinked: true,
    pixConfigured: true,
    passwordProvided: true,
  });
  assert(ready.length === 0, 'com todos os requisitos o botão pode ser usado');
  const described = openApiState.describeC6BolepixPanel({
    companyId: 'company-a',
    integrationId: 'integration-a',
    integrationPresent: true,
    credentialsPresent: true,
    beneficiaryLinked: true,
    pixConfigured: true,
    activationRequested: true,
    testParcelNamed: true,
    emissionEnabled: false,
  });
  assert(
    described.postAllowed === false && described.phase === 'aguardando_autorizacao',
    'modo comercial: pedido de ativacao sem emission_enabled nao libera POST',
  );
  const releasedReceipt = openApiState.C6_BOLEPIX_V2_RELEASED_RECEIPTS[0];
  const operational = openApiState.describeC6BolepixPanel({
    companyId: releasedReceipt.companyId,
    integrationId: releasedReceipt.integrationId,
    integrationPresent: true,
    credentialsPresent: true,
    beneficiaryLinked: true,
    pixConfigured: true,
    activationRequested: true,
    testParcelNamed: true,
    emissionEnabled: true,
  });
  assert(
    operational.postAllowed === true && operational.phase === 'emissao_operacional',
    'a empresa com emission_enabled reflete o POST comercial',
  );
  const waitingAdmin = openApiState.describeC6BolepixPanel({
    companyId: releasedReceipt.companyId,
    integrationId: releasedReceipt.integrationId,
    integrationPresent: true,
    credentialsPresent: true,
    beneficiaryLinked: true,
    pixConfigured: true,
    activationRequested: false,
    testParcelNamed: true,
    emissionEnabled: false,
  });
  assert(waitingAdmin.postAllowed === false, 'sem autorização comercial o POST fica fechado');
  assert(
    waitingAdmin.label === 'Emissão desativada' && waitingAdmin.detail.includes('senha do administrador'),
    'a tela pede a senha em vez de dizer que o POST está desligado',
  );
  assert(
    !waitingAdmin.detail.includes('POST real continua desligado'),
    'a parcela já liberada não é apresentada como POST desligado',
  );
  assert(
    operational.label === 'Emissão comercial autorizada' &&
      operational.detail.includes('individual e em lote'),
    'a autorização comercial anuncia emissão individual e em lote da empresa',
  );
  const reference = (await import('../lib/banking/c6/c6BolepixV2Emission')).c6BolepixV2ReferenceForInstallment(
    releasedReceipt.receiptId,
  );
  assert(/^[A-Z0-9]{26}$/.test(reference), 'a referência externa da parcela autorizada tem 26 caracteres');
  const batch = fs.readFileSync(path.join(process.cwd(), 'lib/finance/saleChargesService.ts'), 'utf8');
  assert(batch.includes('emitC6PendingBoletosWhenReleased'), 'a emissão em lote usa o motor por empresa');
  assert(batch.includes('isC6EmissionActivated'), 'o lote exige emissão comercial ativada');
  const pendingBatch = await import('../lib/banking/c6/c6PendingBoletoBatch');
  assert(pendingBatch.C6_BOLEPIX_V2_BATCH_ENABLED === true, 'o lote comercial está preparado no código');
  let batchCalls = 0;
  let batchRefused = false;
  try {
    await pendingBatch.emitC6PendingBoletosWhenReleased({
      admin: {
        from() {
          return {
            select() {
              return this;
            },
            eq() {
              return this;
            },
            then(resolve: (value: { data: unknown[]; error: null }) => unknown) {
              return Promise.resolve(resolve({ data: [], error: null }));
            },
          };
        },
      } as never,
      companyId: releasedReceipt.companyId,
      installmentIds: [releasedReceipt.receiptId],
    });
  } catch (error) {
    batchRefused =
      error instanceof Error &&
      (error.message.includes('bloqueada para esta empresa') ||
        error.message.includes('em lote permanece bloqueada'));
    batchCalls += 1;
  }
  assert(batchRefused && batchCalls === 1, 'empresa sem emission_enabled recusa o lote antes de emitir');
  assert(
    pendingBatch.planC6PendingBoletoInstallments({
      installmentIds: [releasedReceipt.receiptId, 'ja-emitida'],
      alreadyIssuedIds: ['ja-emitida'],
    }).join() === releasedReceipt.receiptId,
    'o plano exclui a parcela já emitida',
  );
  const configured = openApiState.describeC6BolepixPanel({
    companyId: 'company-a',
    integrationId: 'integration-a',
    integrationPresent: true,
    credentialsPresent: true,
    beneficiaryLinked: true,
    pixConfigured: true,
    activationRequested: false,
    testParcelNamed: false,
    emissionEnabled: false,
  });
  assert(
    configured.phase === 'aguardando_autorizacao' && configured.postAllowed === false,
    'modo comercial: EVP configurada sem emission_enabled não é emissão operacional',
  );
  await proveAuthorizedReceiptReachesTransport();
  await proveSituationConsult();
  await proveAttemptPrepare();

  if (previousKey == null) delete process.env.BANKING_CREDENTIALS_ENCRYPTION_KEY;
  else process.env.BANKING_CREDENTIALS_ENCRYPTION_KEY = previousKey;

  console.log('C6_BOLEPIX_V2_OK');
  console.log('SIMULADO: criação, Pix, PDF, consulta, baixa e bloqueio real. Nenhum HTTP ao banco.');
}

async function proveAuthorizedReceiptReachesTransport() {
  const { emitC6InstallmentBoleto } = await import('../lib/banking/c6/c6InstallmentCharge');
  const { C6EmissionNotHomologatedError } = await import('../lib/banking/c6/c6EmitGuard');
  const { C6BoletoTransportError } = await import('../lib/banking/c6/c6BoletoClient');
  const { sealC6BolepixPixKey, c6BolepixPixKeyFingerprint } = await import('../lib/banking/c6/c6BolepixV2PixKey');
  const { serializeC6CertificateCredential } = await import('../lib/banking/c6/c6LocalValidation');
  const { encryptBankingSecret } = await import('../lib/banking/credentialsCrypto');
  const { c6BolepixV2ReferenceForInstallment } = await import('../lib/banking/c6/c6BolepixV2Emission');
  const { C6_BOLEPIX_V2_HOMOLOG_RECEIPT_PLACEHOLDER } = await import('../lib/banking/c6/c6BolepixV2OpenApi');
  const companyId = 'f26f2331-1885-4ac6-8d0e-4131cc8a8014';
  const integrationId = 'b5cc1de3-172b-4926-a528-36cebc14db51';
  const accountId = '7b8663bb-8520-42d5-aa62-f2a30ec84464';
  const receiptId = C6_BOLEPIX_V2_HOMOLOG_RECEIPT_PLACEHOLDER;
  const siblings = [
    '693281b1-4d61-4209-adcc-0b378968aed3',
    '25c9d7c7-fd95-43b1-97ba-8a1953469e0e',
    '4f1f6dea-53c1-4a96-91d3-c31d1dd1dca3',
    '10c81966-7ced-4e09-9f45-df04496dcefe',
    'fb76a549-399c-4f08-975a-0b0191b096b3',
  ];
  const evp = '12345678-1234-4123-8123-1234567890ab';
  const now = new Date('2026-11-24T15:00:00.000Z');
  const reference = c6BolepixV2ReferenceForInstallment(receiptId);
  const route = fs.readFileSync(path.join(process.cwd(), 'app/api/banking/c6/charges/route.ts'), 'utf8');
  const motor = fs.readFileSync(path.join(process.cwd(), 'lib/banking/c6/c6InstallmentCharge.ts'), 'utf8');
  assert(
    /emitC6InstallmentBoleto\(\s*auth\.admin,\s*auth\.tenantId,\s*installmentId/.test(route),
    'a rota de produção chama o motor sem transporte simulado',
  );
  assert(route.includes('authorizedByUserId: auth.userId'), 'a rota identifica o operador da sessão');
  assert(!route.includes('allowSimulatedHttp'), 'a rota de produção não injeta HTTP simulado');
  assert(
    motor.indexOf('loadC6SecretsForIntegration') < motor.indexOf('reserve_c6_bolepix'),
    'as credenciais são lidas antes da reserva',
  );

  type Row = Record<string, unknown> & { id?: string };
  function memory(options: { activation: boolean; credentials: boolean; seedReserved?: boolean }) {
    const tables: Record<string, Row[]> = {
      finance_receipts: [
        {
          id: receiptId,
          company_id: companyId,
          tenant_id: companyId,
          sale_id: 'sale-1',
          customer_id: 'customer-1',
          financial_account_id: accountId,
          amount: 10,
          due_date: '2026-11-26',
          status: 'pendente',
          installment_number: 0,
        },
      ],
      customers: [
        {
          id: 'customer-1',
          company_id: companyId,
          name: 'Pagador Teste',
          cpf_cnpj: '52998224725',
          email: 'pagador@example.com',
          address: 'Rua do Teste',
          address_number: '50',
          neighborhood: 'Centro',
          city: 'Araguaina',
          state_uf: 'TO',
          cep: '01313000',
        },
      ],
      company_financial_accounts: [
        { id: accountId, company_id: companyId, bank_integration_id: integrationId, active: true },
      ],
      bank_integrations: [
        {
          id: integrationId,
          company_id: companyId,
          provider: 'C6',
          environment: 'PRODUCTION',
          status: 'DRAFT',
          client_id: 'client-de-teste',
          metadata: {
            c6: {
              emission_enabled: false,
              bolepix_activation_requested: options.activation,
            },
          },
        },
      ],
      bank_credentials: options.credentials
        ? [
            {
              integration_id: integrationId,
              credential_type: 'oauth',
              encrypted_payload: encryptBankingSecret('segredo-de-teste'),
            },
            {
              integration_id: integrationId,
              credential_type: 'certificate',
              encrypted_payload: encryptBankingSecret(
                serializeC6CertificateCredential({
                  certificatePem: '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----',
                  privateKeyPem: '-----BEGIN PRIVATE KEY-----\nMIIB\n-----END PRIVATE KEY-----',
                }),
              ),
            },
          ]
        : [],
      c6_bolepix_pix_keys: [
        {
          company_id: companyId,
          integration_id: integrationId,
          encrypted_key: sealC6BolepixPixKey(evp),
          key_fingerprint: c6BolepixPixKeyFingerprint(evp),
        },
      ],
      c6_bolepix_reservations: options.seedReserved
        ? [
            {
              id: 'res-seed',
              company_id: companyId,
              integration_id: integrationId,
              finance_receipt_id: receiptId,
              external_reference_id: reference,
              environment: 'PRODUCTION',
              status: 'RESERVED',
              c6_charge_id: null,
              last_http_status: null,
              retry_allowed: false,
            },
          ]
        : [],
      c6_bolepix_official: [],
      bank_charges: [],
    };
    function from(table: string) {
      const state = {
        op: 'select' as 'select' | 'insert' | 'update',
        filters: [] as Array<[string, unknown]>,
        nulls: [] as Array<[string, unknown]>,
        payload: null as Row | Row[] | null,
        one: false,
      };
      const matchesOf = () =>
        (tables[table] || []).filter(
          (row) =>
            state.filters.every(([key, value]) => row[key] === value) &&
            state.nulls.every(([key, value]) => (value === null ? row[key] == null : row[key] === value)),
        );
      const exec = () => {
        const rows = tables[table] || (tables[table] = []);
        const matches = matchesOf();
        if (state.op === 'insert' && state.payload && !Array.isArray(state.payload)) {
          const row = { id: `${table}-${rows.length + 1}`, ...state.payload };
          rows.push(row);
          return { data: state.one ? row : [row], error: null };
        }
        if (state.op === 'update' && state.payload && !Array.isArray(state.payload)) {
          for (const row of matches) Object.assign(row, state.payload);
          return { data: matches, error: null };
        }
        if (state.one) return { data: matches[0] || null, error: null };
        return { data: matches, error: null };
      };
      const api = {
        select() { return api; },
        eq(key: string, value: unknown) { state.filters.push([key, value]); return api; },
        is(key: string, value: unknown) { state.nulls.push([key, value]); return api; },
        insert(payload: Row) { state.op = 'insert'; state.payload = payload; return api; },
        update(payload: Row) { state.op = 'update'; state.payload = payload; return api; },
        maybeSingle() { state.one = true; return exec(); },
        then(resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) {
          return Promise.resolve(exec()).then(resolve, reject);
        },
      };
      return api;
    }
    const admin = {
      from,
      async rpc(name: string, args: Record<string, unknown>) {
        const rows = tables.c6_bolepix_reservations;
        const found = rows.find(
          (row) => row.company_id === args.p_company_id && row.finance_receipt_id === args.p_finance_receipt_id,
        );
        if (name === 'reserve_c6_bolepix') {
          if (!found) {
            rows.push({
              id: 'res-1',
              company_id: args.p_company_id,
              integration_id: args.p_integration_id,
              finance_receipt_id: args.p_finance_receipt_id,
              external_reference_id: args.p_external_reference_id,
              environment: 'PRODUCTION',
              status: 'RESERVED',
              c6_charge_id: null,
              last_http_status: null,
              retry_allowed: false,
            });
            return { data: { accepted: true, reason: 'reserved' }, error: null };
          }
          const retryable =
            found.status === 'FAILED' &&
            found.retry_allowed === true &&
            !found.c6_charge_id &&
            [400, 401, 403, 404, 422].includes(Number(found.last_http_status));
          if (retryable) {
            found.status = 'RESERVED';
            found.last_http_status = null;
            found.retry_allowed = false;
            return { data: { accepted: true, reason: 'retry' }, error: null };
          }
          if (found.status === 'UNKNOWN') return { data: { accepted: false, reason: 'needs_reconciliation' }, error: null };
          return { data: { accepted: false, reason: 'blocked' }, error: null };
        }
        if (!found || ['SUCCEEDED', 'FAILED', 'UNKNOWN'].includes(String(found.status))) {
          return { data: { accepted: false, reason: 'blocked' }, error: null };
        }
        const status = String(args.p_status || '');
        found.status = status;
        found.last_http_status = args.p_http_status == null ? null : Number(args.p_http_status);
        found.c6_charge_id = status === 'FAILED' ? null : args.p_c6_charge_id || null;
        found.retry_allowed =
          status === 'FAILED' &&
          args.p_retry_allowed === true &&
          [400, 401, 403, 404, 422].includes(Number(found.last_http_status));
        return { data: { accepted: true, reason: status }, error: null };
      },
    };
    return { admin, tables };
  }

  function officialResponse() {
    return JSON.stringify({
      id: 'slip-homologacao',
      external_reference_id: reference,
      status: 'CREATED',
      amount: 10,
      due_date: '2026-11-26',
      payment_method: {
        bank_slip: {
          billing_scheme: '15',
          digitable_line: '33690000000000000000000000000000000000000000000',
          bar_code: '33690000000000000000000000000000000000000000',
        },
      },
    });
  }

  const ready = memory({ activation: true, credentials: true });
  const calls: Array<{ url: string; method: string; body: string }> = [];
  const result = await emitC6InstallmentBoleto(ready.admin as never, companyId, receiptId, {
    now,
    transportRequest: async (plan) => {
      calls.push({ url: plan.url, method: plan.method, body: plan.body || '' });
      return { status: 201, bodyText: officialResponse(), contentType: 'application/json' };
    },
  });
  assert(result.emitted && calls.length === 1, 'a entrada autorizada chega ao transporte');
  const sent = JSON.parse(calls[0].body) as {
    amount: number;
    due_date: string;
    payment_method: { bank_slip: { billing_scheme: string }; pix?: unknown };
  };
  assert(calls[0].method === 'POST' && calls[0].url === 'https://baas-api.c6bank.info/v2/bank_slips', 'o transporte usa POST /v2/bank_slips');
  assert(!calls[0].url.includes('/v1/'), 'o transporte não usa a API v1');
  const pix = sent.payment_method.pix as { type?: string; key?: string } | undefined;
  assert(
    sent.amount === 10 &&
      sent.due_date === '2026-11-26' &&
      sent.payment_method.bank_slip.billing_scheme === '15' &&
      pix?.type === 'EVP' &&
      pix?.key === evp,
    'Bolepix: payload com Pix EVP, valor, vencimento e carteira 15',
  );
  assert(JSON.stringify(calls[0].body).includes(evp), 'o POST oficial leva a EVP');
  assert(ready.tables.finance_receipts[0].amount === 10, 'a parcela não é alterada');
  const again = await emitC6InstallmentBoleto(ready.admin as never, companyId, receiptId, {
    now,
    transportRequest: async () => {
      calls.push({ url: '', method: '', body: '' });
      return { status: 201, bodyText: officialResponse(), contentType: 'application/json' };
    },
  });
  assert(!again.emitted && calls.length === 1, 'a segunda tentativa não repete o POST');

  const missingGrant = memory({ activation: false, credentials: true });
  let missingGrantError = false;
  try {
    await emitC6InstallmentBoleto(missingGrant.admin as never, companyId, receiptId, {
      now,
      transportRequest: async () => {
        throw new Error('transporte indevido');
      },
    });
  } catch (error) {
    missingGrantError = error instanceof C6EmissionNotHomologatedError;
  }
  assert(missingGrantError && missingGrant.tables.c6_bolepix_reservations.length === 0, 'sem autorização administrativa não há reserva nem transporte');

  const missingSecrets = memory({ activation: true, credentials: false });
  let missingSecretsError = false;
  try {
    await emitC6InstallmentBoleto(missingSecrets.admin as never, companyId, receiptId, {
      now,
      transportRequest: async () => {
        throw new Error('transporte indevido');
      },
    });
  } catch (error) {
    missingSecretsError = error instanceof C6BolepixV2LiveDisabledError;
  }
  assert(missingSecretsError && missingSecrets.tables.c6_bolepix_reservations.length === 0, 'sem credencial a trava ocorre antes da reserva');

  for (const sibling of siblings) {
    let blocked = false;
    try {
      await emitC6InstallmentBoleto(ready.admin as never, companyId, sibling, { now });
    } catch (error) {
      blocked =
        error instanceof C6EmissionNotHomologatedError ||
        (error instanceof Error && /Parcela não encontrada|desativada/i.test(error.message));
    }
    assert(blocked, 'as outras parcelas continuam bloqueadas');
  }
  let otherCompany = false;
  try {
    await emitC6InstallmentBoleto(ready.admin as never, '00000000-0000-4000-8000-000000000099', receiptId, { now });
  } catch (error) {
    otherCompany =
      error instanceof C6EmissionNotHomologatedError ||
      (error instanceof Error && /outra empresa|não encontrada|desativada/i.test(error.message));
  }
  assert(otherCompany && calls.length === 1, 'outra empresa não chega ao transporte');

  const raced = memory({ activation: true, credentials: true, seedReserved: true });
  let raceCalls = 0;
  const first = emitC6InstallmentBoleto(raced.admin as never, companyId, receiptId, {
    now,
    transportRequest: async () => {
      raceCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, 20));
      return { status: 201, bodyText: officialResponse(), contentType: 'application/json' };
    },
  });
  const second = emitC6InstallmentBoleto(raced.admin as never, companyId, receiptId, {
    now,
    transportRequest: async () => {
      raceCalls += 1;
      return { status: 201, bodyText: officialResponse(), contentType: 'application/json' };
    },
  });
  await Promise.all([first, second]);
  assert(raceCalls === 1, 'duas tentativas simultâneas geram um único POST');

  const timed = memory({ activation: true, credentials: true });
  let timeoutCalls = 0;
  const timedResult = await emitC6InstallmentBoleto(timed.admin as never, companyId, receiptId, {
    now,
    transportRequest: async () => {
      timeoutCalls += 1;
      throw new C6BoletoTransportError('TIMEOUT', 'Timeout ao contatar o C6 Bank (boleto).');
    },
  });
  assert(timedResult.needsReconciliation && timeoutCalls === 1, 'timeout fica incerto e não repete');
  const timedAgain = await emitC6InstallmentBoleto(timed.admin as never, companyId, receiptId, {
    now,
    transportRequest: async () => {
      timeoutCalls += 1;
      return { status: 201, bodyText: officialResponse(), contentType: 'application/json' };
    },
  });
  assert(timedAgain.needsReconciliation && timeoutCalls === 1, 'resultado incerto bloqueia nova emissão');

  const rejected = memory({ activation: true, credentials: true });
  let rejectedCalls = 0;
  const rejectedResult = await emitC6InstallmentBoleto(rejected.admin as never, companyId, receiptId, {
    now,
    transportRequest: async () => {
      rejectedCalls += 1;
      return {
        status: 422,
        contentType: 'application/json',
        bodyText: JSON.stringify({
          code: 'INVALID_PAYER',
          message: 'Documento recusado',
          errors: [{ field: 'payer.tax_id', message: 'CPF 52998224725 inválido' }],
          trace_id: 'trace-422',
        }),
      };
    },
  });
  assert(
    !rejectedResult.emitted && rejectedResult.message.includes('recusou') && rejectedCalls === 1,
    'rejeição bancária não dispara outra emissão',
  );
  assert(rejectedResult.bankDiagnostic?.httpStatus === 422, 'o HTTP 422 fica no diagnóstico');
  assert(rejectedResult.bankDiagnostic?.code === 'INVALID_PAYER', 'o código bancário fica no diagnóstico');
  assert(rejectedResult.bankDiagnostic?.fields.join() === 'payer.tax_id', 'o campo rejeitado fica no diagnóstico');
  assert(rejectedResult.bankDiagnostic?.traceId === 'trace-422', 'o rastreio curto fica no diagnóstico');
  assert(
    !JSON.stringify(rejectedResult.bankDiagnostic).includes('52998224725'),
    'o diagnóstico não guarda o CPF',
  );
  const rejectedAgain = await emitC6InstallmentBoleto(rejected.admin as never, companyId, receiptId, {
    now,
    transportRequest: async () => {
      rejectedCalls += 1;
      return { status: 201, bodyText: officialResponse(), contentType: 'application/json' };
    },
  });
  assert(
    !rejectedAgain.emitted && rejectedAgain.needsReconciliation && rejectedCalls === 1,
    'a referência recusada não é reenviada',
  );
}

async function proveSituationConsult() {
  const { consultC6BolepixSituation } = await import('../lib/banking/c6/c6InstallmentCharge');
  const companyId = 'f26f2331-1885-4ac6-8d0e-4131cc8a8014';
  const integrationId = 'b5cc1de3-172b-4926-a528-36cebc14db51';
  const receiptId = '693281b1-4d61-4209-adcc-0b378968aed3';
  const reference = '979ED9478CCAFCE5B66C4B3FAD';
  const tables: Record<string, Array<Record<string, unknown>>> = {
    finance_receipts: [
      {
        id: receiptId,
        company_id: companyId,
        tenant_id: companyId,
        financial_account_id: 'fa-1',
        amount: 10,
        due_date: '2026-11-26',
        status: 'pendente',
        customer_id: 'customer-1',
        installment_number: 0,
      },
    ],
    company_financial_accounts: [{ id: 'fa-1', company_id: companyId, bank_integration_id: integrationId }],
    c6_bolepix_reservations: [
      {
        company_id: companyId,
        integration_id: integrationId,
        finance_receipt_id: receiptId,
        external_reference_id: reference,
        environment: 'PRODUCTION',
        status: 'FAILED',
      },
    ],
  };
  let writes = 0;
  const admin = {
    from(table: string) {
      const state: { filters: Array<[string, unknown]> } = { filters: [] };
      const api = {
        select() {
          return api;
        },
        eq(key: string, value: unknown) {
          state.filters.push([key, value]);
          return api;
        },
        insert() {
          writes += 1;
          return api;
        },
        update() {
          writes += 1;
          return api;
        },
        maybeSingle() {
          const rows = (tables[table] || []).filter((row) =>
            state.filters.every(([key, value]) => row[key] === value),
          );
          return Promise.resolve({ data: rows[0] || null, error: null });
        },
      };
      return api;
    },
    rpc() {
      writes += 1;
      return Promise.resolve({ data: null, error: { message: 'rpc' } });
    },
  };
  const responses = [
    { status: 400, contentType: 'application/json', bodyText: JSON.stringify({ code: 'INVALID_ADDRESS', message: 'Endereço recusado', errors: [{ field: 'payer.address.zip_code' }] }) },
    { status: 400, contentType: 'text/plain', bodyText: 'Bearer segredo falha CPF 52998224725' },
    { status: 422, contentType: 'application/json', bodyText: JSON.stringify({ code: 'INVALID', message: 'Campo recusado' }) },
    { status: 401, contentType: 'application/json', bodyText: JSON.stringify({ message: 'Não autorizado' }) },
    { status: 403, contentType: 'application/json', bodyText: JSON.stringify({ message: 'Proibido' }) },
    { status: 409, contentType: 'application/json', bodyText: JSON.stringify({ code: 'CONFLICT', message: 'Referência já usada' }) },
    { status: 500, contentType: 'text/plain', bodyText: 'erro interno' },
    { status: 404, contentType: 'application/json', bodyText: JSON.stringify({ message: 'Não encontrado' }) },
    { status: 200, contentType: 'application/json', bodyText: JSON.stringify({ id: '01HVSBSTN8CCTCTEQT6MC7TD4B', status: 'CREATED', external_reference_id: reference }) },
  ];
  for (const response of responses) {
    let method = '';
    let url = '';
    const result = await consultC6BolepixSituation(admin as never, companyId, receiptId, {
      allowSimulatedHttp: true,
      fetchFn: async (calledUrl, init) => {
        method = init.method;
        url = calledUrl;
        return response;
      },
    });
    assert(method === 'GET' && url.endsWith(`/${reference}`), 'a consulta usa o GET da referência da reserva');
    assert(result.emitted === false && result.settled === false && result.referenceReusable === false, 'a consulta não emite nem libera a referência');
    assert(result.externalReference === reference && result.httpStatus === response.status, 'o HTTP consultado fica no resultado');
    assert(!JSON.stringify(result).includes('52998224725') && !/bearer/i.test(JSON.stringify(result.bankDiagnostic)), 'a consulta não devolve segredo');
  }
  let thrown = false;
  try {
    await consultC6BolepixSituation(admin as never, companyId, receiptId, {
      allowSimulatedHttp: true,
      fetchFn: async () => {
        throw new Error('timeout');
      },
    });
  } catch {
    thrown = true;
  }
  assert(!thrown, 'timeout da consulta não escapa como emissão');
  const foreign = await consultC6BolepixSituation(admin as never, '00000000-0000-0000-0000-000000000000', receiptId, {
    allowSimulatedHttp: true,
    fetchFn: async () => responses[0],
  }).then(
    () => false,
    (error: unknown) => error instanceof Error && error.message.includes('outra empresa'),
  );
  assert(foreign === true, 'outra empresa não consulta a reserva');
  assert(writes === 0, 'a consulta não grava reserva, financeiro nem cobrança');
  const route = fs.readFileSync(path.join(process.cwd(), 'app/api/banking/c6/charges/route.ts'), 'utf8');
  const panel = fs.readFileSync(path.join(process.cwd(), 'components/sales/SaleChargesPanel.tsx'), 'utf8');
  const page = fs.readFileSync(path.join(process.cwd(), 'components/charges/ChargesPageClient.tsx'), 'utf8');
  const actions = fs.readFileSync(path.join(process.cwd(), 'components/charges/ChargeInstallmentActions.tsx'), 'utf8');
  assert(route.includes("purpose === 'situation'") && route.includes('consultC6BolepixSituation'), 'a rota existente faz a consulta de situação');
  assert(route.includes("purpose === 'settle'") && route.includes('settle'), 'somente purpose=settle liquida via consulta');
  const pdfRoute = fs.readFileSync(path.join(process.cwd(), 'app/api/banking/c6/charges/pdf/route.ts'), 'utf8');
  assert(pdfRoute.includes('bankHttpStatus') && pdfRoute.includes('diagnostic'), 'a rota de PDF expõe o diagnóstico do banco');
  assert(!pdfRoute.includes('status: 404') || pdfRoute.includes('bankHttpStatus'), 'a rota de PDF não mascara o erro do banco como 404 genérico');
  assert(panel.includes('purpose=situation') && page.includes('purpose=situation'), 'mapa e cobranças chamam a consulta no servidor');
  assert(actions.includes('Consultar situação no C6'), 'o botão de consulta aparece na parcela');
}

async function proveAttemptPrepare() {
  const emission = await import('../lib/banking/c6/c6BolepixV2Emission');
  const attempt = await import('../lib/banking/c6/c6BolepixAttempt');
  const validation = await import('../lib/banking/c6/c6BolepixV2Validation');
  const receiptId = '693281b1-4d61-4209-adcc-0b378968aed3';
  const first = emission.c6BolepixV2ReferenceForInstallment(receiptId);
  const second = emission.c6BolepixV2ReferenceForAttempt(receiptId, 2);
  assert(first !== second && /^[A-F0-9]{26}$/.test(second), 'a segunda tentativa recebe referência inédita');
  const blocked = attempt.decideC6BolepixAttemptPrepare({
    reservationStatus: 'FAILED',
    reservationHttp: 400,
    reservationChargeId: null,
    consultHttp: 404,
    titleFound: false,
    openAttempt: false,
    bankCharge: false,
    sameReference: true,
  });
  const ready = attempt.decideC6BolepixAttemptPrepare({
    reservationStatus: 'FAILED',
    reservationHttp: 400,
    reservationChargeId: null,
    consultHttp: 404,
    titleFound: false,
    openAttempt: false,
    bankCharge: false,
    sameReference: false,
  });
  const found = attempt.decideC6BolepixAttemptPrepare({
    reservationStatus: 'FAILED',
    reservationHttp: 400,
    reservationChargeId: null,
    consultHttp: 200,
    titleFound: true,
    openAttempt: false,
    bankCharge: false,
    sameReference: false,
  });
  const uncertain = attempt.decideC6BolepixAttemptPrepare({
    reservationStatus: 'FAILED',
    reservationHttp: 400,
    reservationChargeId: null,
    consultHttp: 500,
    titleFound: false,
    openAttempt: false,
    bankCharge: false,
    sameReference: false,
  });
  assert(!blocked.accepted && blocked.reason === 'reference_reused', 'referência repetida não prepara outra tentativa');
  assert(ready.accepted, 'HTTP 400 reconciliado com 404 pode preparar referência nova');
  assert(!found.accepted && found.reason === 'title_found', 'título localizado bloqueia nova tentativa');
  assert(!uncertain.accepted && uncertain.reason === 'uncertain', 'HTTP 500 não autoriza nova tentativa');
  let longCity = false;
  try {
    validation.buildC6BolepixV2CreateBody(
      {
        ...base,
        payer: { ...payer, city: 'Cidade com nome maior do que o limite oficial de quarenta' },
      },
      NOW,
    );
  } catch (error) {
    longCity = error instanceof validation.C6BolepixV2ValidationError;
  }
  assert(longCity, 'cidade acima de 40 caracteres é recusada antes do POST');
  const sql = fs.readFileSync(
    path.join(process.cwd(), 'supabase/migrations/20261124190000_c6_bolepix_attempt_history.sql'),
    'utf8',
  );
  assert(sql.includes('CREATE TABLE IF NOT EXISTS public.c6_bolepix_attempts'), 'a migration cria o histórico');
  assert(sql.includes('uq_c6_bolepix_attempts_one_open'), 'a migration impede duas tentativas abertas');
  assert(!sql.includes('attempt_count = attempt_count + 1'), 'a função antiga não reabre a mesma referência');
  assert(sql.includes('retry_allowed = false'), 'a conclusão não marca a referência como reutilizável');
  const panel = fs.readFileSync(path.join(process.cwd(), 'components/sales/SaleChargesPanel.tsx'), 'utf8');
  const actions = fs.readFileSync(path.join(process.cwd(), 'components/charges/ChargeInstallmentActions.tsx'), 'utf8');
  assert(actions.includes('Preparar nova tentativa C6'), 'a ação de preparação aparece na parcela');
  assert(panel.includes('/api/banking/c6/charges/attempt'), 'a preparação passa pelo servidor');
  assert(panel.includes('setInfo(json.message'), 'a confirmação da preparação não usa o aviso de erro');
  assert(actions.includes('Histórico da tentativa anterior: HTTP'), 'o HTTP anterior fica como histórico');

  const openApi = await import('../lib/banking/c6/c6BolepixV2OpenApi');
  assert(openApi.C6_BOLEPIX_PREPARED_EMISSION_HELD === true, 'a tentativa preparada permanece bloqueada por padrão');
  const chargeActions = await import('../lib/charges/c6ChargeActions');
  const held = chargeActions.resolveC6ChargeActions({
    externalId: '',
    status: 'FAILED',
    installmentPaid: false,
    ownerReadOnly: false,
    uncertain: false,
    attemptLocked: true,
    preparedAttempt: true,
    rejectionMessage: 'O C6 recusou a cobrança (HTTP 400).',
  });
  assert(held.showGenerate === false, 'Gerar boleto fica desabilitado durante a espera');
  assert(
    held.notice === 'Nova tentativa preparada. Aguardando confirmação técnica do C6 Bank.',
    'a mensagem da nova tentativa substitui a recusa anterior',
  );
  assert(held.noticeTone === 'info', 'a espera não é apresentada como erro da nova tentativa');
  const emit = fs.readFileSync(path.join(process.cwd(), 'lib/banking/c6/c6InstallmentCharge.ts'), 'utf8');
  const holdAt = emit.indexOf('if (preparedAttempt && C6_BOLEPIX_PREPARED_EMISSION_HELD)');
  const liveHomologAt = emit.indexOf('liveHomolog');
  const postAt = emit.indexOf('postC6BolepixV2Charge(');
  assert(holdAt > 0 && liveHomologAt > holdAt && postAt > liveHomologAt, 'hold global permanece, com exceção só da allowlist');

  const shared = await import('../lib/finance/saleChargesShared');
  const context = {
    customerName: null,
    customerEmail: null,
    customerPhone: null,
    projectName: null,
    quadra: null,
    lote: null,
    lotLabel: null,
    contractNumber: null,
    financialAccountId: null,
  };
  const archived = shared.buildSaleChargesSummaryFromRows({
    saleId: 'sale-1',
    companyId: 'company-1',
    context,
    financialAccountName: null,
    hasFinancialAccount: true,
    financialAccountBlockReason: null,
    installments: [
      {
        id: 'r1',
        sale_id: 'sale-1',
        installment_number: 0,
        due_date: '2026-11-26',
        amount: 10,
        status: 'pendente',
      },
    ],
    charges: [
      {
        installmentId: 'r1',
        status: 'FAILED',
        asaasPaymentId: '',
        c6Attempt: { kind: 'rejected', message: 'HTTP 400', httpStatus: 400, prepared: true },
      } as never,
    ],
  });
  assert(
    archived.chargesCancelled === 0 && archived.chargesFailed === 0,
    'a reserva recusada não entra em canceladas nem em erro',
  );
  const cancelledCharge = shared.buildSaleChargesSummaryFromRows({
    saleId: 'sale-1',
    companyId: 'company-1',
    context,
    financialAccountName: null,
    hasFinancialAccount: true,
    financialAccountBlockReason: null,
    installments: [
      {
        id: 'r2',
        sale_id: 'sale-1',
        installment_number: 1,
        due_date: '2026-12-26',
        amount: 10,
        status: 'pendente',
      },
    ],
    charges: [{ installmentId: 'r2', status: 'CANCELLED', asaasPaymentId: 'pay-1' } as never],
  });
  assert(cancelledCharge.chargesCancelled === 1, 'cobrança realmente cancelada continua no contador');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
