/**
 * Validação pública de documentos (/validar) — código, registro, consulta e página.
 * npx tsx scripts/mandatory-document-validation-tests.ts
 */

import fs from 'node:fs';
import path from 'node:path';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  classifyDocumentValidationCode,
  generateDocumentValidationCode,
  normalizeDocumentValidationCode,
} from '../lib/documentValidation/code';
import {
  canIssueDocumentValidation,
  checkDocumentFile,
  computeFinancialFingerprint,
  DOCUMENT_VALIDATION_TYPES,
  DocumentValidationIssueError,
  FILE_HASH_REGISTRATION_WINDOW_MS,
  getFinancialFingerprintSecret,
  hashDocumentValidationCode,
  issueDocumentValidation,
  lookupDocumentValidation,
  normalizeSha256,
  registerDocumentFileHash,
  resolveDocumentType,
} from '../lib/documentValidation/service';

let failures = 0;
let passes = 0;
function assert(condition: unknown, label: string) {
  if (condition) {
    passes++;
  } else {
    failures++;
    console.error(`FALHOU: ${label}`);
  }
}

type Row = Record<string, unknown>;
type Tables = Record<string, Row[]>;
type FakeOptions = { failTables?: string[]; throwTables?: string[] };

type Filter = (row: Row) => boolean;

function likeToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*').replace(/_/g, '.');
  return new RegExp(`^${escaped}$`, 's');
}

function fakeAdmin(tables: Tables, options: FakeOptions = {}): SupabaseClient {
  const from = (table: string) => {
    if (options.throwTables?.includes(table)) throw new Error('conexão recusada');
    const filters: Filter[] = [];
    let pendingInsert: Row | null = null;
    let pendingUpdate: Row | null = null;
    const fail = options.failTables?.includes(table);
    const matches = () => (tables[table] || []).filter((r) => filters.every((f) => f(r)));
    const run = () => {
      if (fail) return { data: null, error: { message: 'timeout' } };
      if (pendingInsert) {
        const row = { issued_at: new Date().toISOString(), status: 'valid', ...pendingInsert };
        (tables[table] ||= []).push(row);
        return { data: [row], error: null };
      }
      const rows = matches();
      if (pendingUpdate) for (const r of rows) Object.assign(r, pendingUpdate);
      return { data: rows, error: null };
    };
    const single = () => {
      const res = run();
      return { data: res.data ? res.data[0] ?? null : null, error: res.error };
    };
    const chain = {
      select: () => chain,
      eq: (k: string, v: unknown) => {
        filters.push((r) => String(r[k]) === String(v));
        return chain;
      },
      is: (k: string, v: unknown) => {
        filters.push((r) => (r[k] ?? null) === v);
        return chain;
      },
      gte: (k: string, v: unknown) => {
        filters.push((r) => r[k] != null && new Date(String(r[k])).getTime() >= new Date(String(v)).getTime());
        return chain;
      },
      like: (k: string, v: string) => {
        filters.push((r) => likeToRegExp(v).test(String(r[k] ?? '')));
        return chain;
      },
      limit: () => chain,
      insert: (row: Row) => {
        pendingInsert = row;
        return chain;
      },
      update: (patch: Row) => {
        pendingUpdate = patch;
        return chain;
      },
      maybeSingle: async () => single(),
      single: async () => single(),
      then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
        Promise.resolve(run()).then(resolve, reject),
    };
    return chain;
  };
  return { from } as unknown as SupabaseClient;
}

const COMPANY_A = '11111111-1111-4111-8111-111111111111';
const COMPANY_B = '22222222-2222-4222-8222-222222222222';
const RECEIPT_A = '33333333-3333-4333-8333-333333333333';
const RECEIPT_A_CANCELLED = '44444444-4444-4444-8444-444444444444';
const RECEIPT_B = '55555555-5555-4555-8555-555555555555';
const USER_A = '66666666-6666-4666-8666-666666666666';
const SALE_A = '88888888-8888-4888-8888-888888888888';
const SALE_B = '99999999-9999-4999-8999-999999999999';
const USER_A2 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

process.env.DOCUMENT_VALIDATION_HMAC_SECRET = 'segredo-de-teste-'.padEnd(48, 'x');

function reversalLog(receipt: Row, createdAt: string): Row {
  return {
    action: 'payment_reversed',
    tenant_id: receipt.tenant_id,
    reference_id: receipt.sale_id,
    description: `Cliente pediu | parcela=${receipt.id} | anterior={"status":"pago"} | novo={"status":"pendente"}`,
    created_at: createdAt,
  };
}

function baseTables(): Tables {
  return {
    companies: [
      { id: COMPANY_A, name: 'Empresa A', razao_social: 'EMPRESA A LTDA', cnpj: '00.000.000/0001-00' },
      { id: COMPANY_B, name: 'Empresa B', razao_social: 'EMPRESA B LTDA' },
    ],
    finance_receipts: [
      { id: RECEIPT_A, tenant_id: COMPANY_A, sale_id: SALE_A, installment_number: 3, due_date: '2027-01-10', status: 'pendente', amount: 100 },
      { id: RECEIPT_A_CANCELLED, tenant_id: COMPANY_A, sale_id: SALE_A, installment_number: 4, due_date: '2027-02-10', status: 'CANCELADO', amount: 100 },
      { id: RECEIPT_B, tenant_id: COMPANY_B, sale_id: SALE_B, installment_number: 1, due_date: '2027-01-10', status: 'pago', amount: 250 },
    ],
    document_validations: [],
    audit_logs: [],
  };
}

async function issueOrError(admin: SupabaseClient, input: Parameters<typeof issueDocumentValidation>[1]) {
  try {
    return await issueDocumentValidation(admin, input);
  } catch (err) {
    return err as DocumentValidationIssueError;
  }
}

async function main() {
  // Formato e entropia
  const codes = new Set<string>();
  for (let i = 0; i < 2000; i++) codes.add(generateDocumentValidationCode());
  assert(codes.size === 2000, 'códigos gerados não se repetem');
  const sample = generateDocumentValidationCode();
  assert(/^SVD-[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}$/.test(sample), 'formato SVD-XXXX-XXXX-XXXX-XXXX');
  assert(!/[ILOU]/.test(sample.slice(4)), 'alfabeto Crockford sem I, L, O, U');
  assert(classifyDocumentValidationCode(sample) === 'current', 'código novo classificado como atual');
  assert(classifyDocumentValidationCode('A1B2C3D4-E5F6') === 'legacy', 'código antigo classificado como legado');
  assert(classifyDocumentValidationCode('') === 'invalid', 'vazio é inválido');
  assert(classifyDocumentValidationCode('<script>') === 'invalid', 'malformado é inválido');
  assert(classifyDocumentValidationCode("SVD-0000-0000-0000-000' OR 1=1") === 'invalid', 'injeção é inválida');
  assert(normalizeDocumentValidationCode(` ${sample.toLowerCase()} `) === sample, 'normaliza caixa e espaços');
  assert(normalizeDocumentValidationCode('x'.repeat(65)) === '', 'recusa entrada longa');
  assert(normalizeDocumentValidationCode(undefined) === '', 'recusa entrada ausente');
  assert(hashDocumentValidationCode(sample) !== sample && hashDocumentValidationCode(sample).length === 64, 'hash sha256');
  assert(resolveDocumentType('Fluxo de Caixa') === 'Fluxo de Caixa', 'tipo conhecido aceito');
  for (const bad of ['', 'Contrato', 'Certidão de Quitação', '<b>Fluxo de Caixa</b>', 'fluxo de caixa', 'toString', null, 1]) {
    assert(resolveDocumentType(bad) === null, `tipo desconhecido recusado: ${String(bad)}`);
  }

  // Perfis autorizados a emitir em nome da empresa
  for (const role of ['ADMIN', 'admin', 'COMPANY_ADMIN', 'ADMIN_EMPRESA', 'SUPER_ADMIN', 'USER']) {
    assert(canIssueDocumentValidation({ role, status: 'ACTIVE' }), `perfil ${role} emite`);
  }
  for (const role of ['BROKER', 'CORRETOR', 'corretor', 'OWNER', 'owner']) {
    assert(!canIssueDocumentValidation({ role, status: 'ACTIVE' }), `perfil ${String(role)} não emite`);
  }
  for (const status of ['INACTIVE', 'inativo', 'BLOCKED', 'SUSPENDED']) {
    assert(!canIssueDocumentValidation({ role: 'ADMIN', status }), `usuário ${status} não emite`);
  }
  assert(canIssueDocumentValidation({ role: 'ADMIN', status: null }), 'usuário sem status registrado emite');
  assert(!canIssueDocumentValidation(null), 'sem perfil não emite');

  // 1. Código legítimo
  const tables = baseTables();
  const admin = fakeAdmin(tables);
  const issued = await issueOrError(admin, {
    companyId: COMPANY_A,
    issuedBy: USER_A,
    documentType: 'Fluxo de Caixa',
  });
  assert(!(issued instanceof Error), 'emissão sem referência');
  const code = (issued as { code: string }).code;
  const stored = tables.document_validations[0];
  assert(stored && stored.code_hash === hashDocumentValidationCode(code), 'grava o hash do código');
  assert(!JSON.stringify(tables.document_validations).includes(code), 'não grava o código em texto');
  assert(stored.company_id === COMPANY_A, 'empresa vem do emissor');
  const ok = await lookupDocumentValidation(admin, code);
  assert(ok.status === 'valid', 'código legítimo é válido');
  if (ok.status === 'valid') {
    assert(ok.companyName === 'EMPRESA A LTDA', 'mostra razão social da empresa emissora');
    assert(ok.documentType === 'Fluxo de Caixa', 'mostra tipo registrado');
    const keys = Object.keys(ok).sort().join(',');
    assert(keys === 'companyName,documentType,fileRegistered,issuedAt,status', `resposta mínima (${keys})`);
    assert(!JSON.stringify(ok).includes('00.000.000'), 'não expõe CNPJ');
  }
  assert((await lookupDocumentValidation(admin, code.toLowerCase())).status === 'valid', 'aceita código em minúsculas');

  // 2. Código inexistente
  assert((await lookupDocumentValidation(admin, generateDocumentValidationCode())).status === 'not_found', 'inexistente não é válido');

  // 3. Código adulterado (um caractere trocado)
  const last = code.slice(-1);
  const tampered = code.slice(0, -1) + (last === '0' ? '1' : '0');
  assert((await lookupDocumentValidation(admin, tampered)).status === 'not_found', 'adulterado não é válido');

  // 4. Vazio e malformado
  for (const bad of ['', '   ', 'abc', 'SVD-ILOU-0000-0000-0000', '../../etc', '%00', null, 12345]) {
    assert((await lookupDocumentValidation(admin, bad)).status === 'invalid_format', `malformado recusado: ${String(bad)}`);
  }

  // 5. Documento antigo (código nunca registrado)
  assert((await lookupDocumentValidation(admin, 'A1B2C3D4-E5F6')).status === 'legacy_unverifiable', 'antigo não é dado como válido');
  assert((await lookupDocumentValidation(null, 'A1B2C3D4-E5F6')).status === 'legacy_unverifiable', 'antigo sem banco também não é válido');

  // 6. Cancelado e revogado
  const forCancelled = await issueOrError(admin, {
    companyId: COMPANY_A,
    issuedBy: USER_A,
    documentType: 'Recibo/Carnê',
    referenceType: 'finance_receipt',
    referenceId: RECEIPT_A,
  });
  const cancelCode = (forCancelled as { code: string }).code;
  assert((await lookupDocumentValidation(admin, cancelCode)).status === 'valid', 'carnê de parcela ativa é válido');
  tables.finance_receipts[0].status = 'pago';
  assert((await lookupDocumentValidation(admin, cancelCode)).status === 'valid', 'pagamento posterior mantém o registro');
  tables.finance_receipts[0].status = 'pendente';
  tables.audit_logs.push(reversalLog(tables.finance_receipts[0], new Date(Date.now() + 1000).toISOString()));
  const afterReversal = await lookupDocumentValidation(admin, cancelCode);
  assert(
    afterReversal.status === 'valid' && afterReversal.financial?.alerts.includes('payment_reversed') === true,
    'estorno do Financeiro (parcela volta a pendente): registro confirmado com alerta de estorno',
  );
  tables.audit_logs.length = 0;
  tables.finance_receipts[0].status = 'estornado';
  const legacyReversed = await lookupDocumentValidation(admin, cancelCode);
  assert(
    legacyReversed.status === 'valid' && legacyReversed.financial?.alerts.includes('payment_reversed') === true,
    'parcela com situação "estornado" gera alerta de estorno',
  );
  tables.finance_receipts[0].status = 'pendente';
  tables.finance_receipts.splice(0, 1);
  assert((await lookupDocumentValidation(admin, cancelCode)).status === 'cancelled', 'carnê de parcela excluída aparece cancelado');
  const forCancelledAtIssue = await issueOrError(admin, {
    companyId: COMPANY_A,
    issuedBy: USER_A,
    documentType: 'Recibo/Carnê',
    referenceType: 'finance_receipt',
    referenceId: RECEIPT_A_CANCELLED,
  });
  assert(
    (await lookupDocumentValidation(admin, (forCancelledAtIssue as { code: string }).code)).status === 'cancelled',
    'carnê de parcela já cancelada aparece cancelado',
  );
  const revokedCode = generateDocumentValidationCode();
  tables.document_validations.push({
    code_hash: hashDocumentValidationCode(revokedCode),
    company_id: COMPANY_A,
    document_type: 'Fluxo de Caixa',
    issued_at: '2026-12-20T10:00:00Z',
    status: 'revoked',
  });
  assert((await lookupDocumentValidation(admin, revokedCode)).status === 'revoked', 'revogado aparece revogado');

  // 7. Outra empresa
  const cross = await issueOrError(admin, {
    companyId: COMPANY_A,
    issuedBy: USER_A,
    documentType: 'Recibo/Carnê',
    referenceType: 'finance_receipt',
    referenceId: RECEIPT_B,
  });
  assert(cross instanceof DocumentValidationIssueError && cross.status === 403, 'não emite com parcela de outra empresa');
  const badRef = await issueOrError(admin, {
    companyId: COMPANY_A,
    issuedBy: USER_A,
    documentType: 'Recibo/Carnê',
    referenceType: 'sales',
    referenceId: RECEIPT_A,
  });
  assert(badRef instanceof DocumentValidationIssueError && badRef.status === 400, 'recusa tipo de referência desconhecido');
  const badId = await issueOrError(admin, {
    companyId: COMPANY_A,
    issuedBy: USER_A,
    documentType: 'Recibo/Carnê',
    referenceType: 'finance_receipt',
    referenceId: "1' OR '1'='1",
  });
  assert(badId instanceof DocumentValidationIssueError && badId.status === 400, 'recusa id de referência malformado');
  const unknownType = await issueOrError(admin, { companyId: COMPANY_A, issuedBy: USER_A, documentType: 'Contrato' });
  assert(unknownType instanceof DocumentValidationIssueError && unknownType.status === 400, 'recusa tipo de documento inventado');
  const carneWithoutRef = await issueOrError(admin, { companyId: COMPANY_A, issuedBy: USER_A, documentType: 'Recibo/Carnê' });
  assert(carneWithoutRef instanceof DocumentValidationIssueError && carneWithoutRef.status === 400, 'carnê exige parcela');
  const reportWithRef = await issueOrError(admin, {
    companyId: COMPANY_A,
    issuedBy: USER_A,
    documentType: 'Fluxo de Caixa',
    referenceType: 'finance_receipt',
    referenceId: RECEIPT_A_CANCELLED,
  });
  assert(reportWithRef instanceof DocumentValidationIssueError && reportWithRef.status === 400, 'relatório não aceita parcela');
  const missingReceipt = await issueOrError(admin, {
    companyId: COMPANY_A,
    issuedBy: USER_A,
    documentType: 'Recibo/Carnê',
    referenceType: 'finance_receipt',
    referenceId: '77777777-7777-4777-8777-777777777777',
  });
  assert(missingReceipt instanceof DocumentValidationIssueError && missingReceipt.status === 403, 'parcela inexistente no banco é recusada');
  const movedCode = generateDocumentValidationCode();
  tables.document_validations.push({
    code_hash: hashDocumentValidationCode(movedCode),
    company_id: COMPANY_A,
    document_type: 'Recibo/Carnê',
    issued_at: '2026-12-20T10:00:00Z',
    status: 'valid',
    reference_type: 'finance_receipt',
    reference_id: RECEIPT_B,
  });
  assert((await lookupDocumentValidation(admin, movedCode)).status === 'cancelled', 'registro apontando para parcela de outra empresa não é válido');

  // 9. Integridade financeira (proposta B)
  {
    const t = baseTables();
    const db = fakeAdmin(t);
    const R = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    t.finance_receipts.push({ id: R, tenant_id: COMPANY_A, sale_id: SALE_A, installment_number: 7, due_date: '2027-03-15', status: 'pendente', amount: 1234.56 });
    const receipt = t.finance_receipts.at(-1)!;
    const issue = async () =>
      (await issueOrError(db, { companyId: COMPANY_A, issuedBy: USER_A, documentType: 'Recibo/Carnê', referenceType: 'finance_receipt', referenceId: R })) as { code: string };
    const look = async (c: string) => lookupDocumentValidation(db, c);

    const pend = await issue();
    const row = t.document_validations.at(-1)!;
    assert(row.receipt_status_at_issue === 'pendente', 'grava a situação da parcela na emissão');
    assert(/^v1:[0-9a-f]{64}$/.test(String(row.financial_fingerprint)), 'grava a fotografia financeira assinada');
    assert(!/1234|123456|2027-03-15/.test(JSON.stringify(row)), 'registro não guarda valor nem vencimento em texto');
    let r = await look(pend.code);
    assert(r.status === 'valid' && r.financial?.paymentStatus === 'pendente' && r.financial.alerts.length === 0, 'pendente: válido sem alerta');
    assert(r.status === 'valid' && r.financial?.dataComparison === 'verified', 'valor e vencimento comparados');
    assert(!/1234|123456|2027-03-15|SALE|88888888/.test(JSON.stringify(r)), 'resposta não expõe valor, vencimento nem venda');

    receipt.status = 'pago';
    r = await look(pend.code);
    assert(r.status === 'valid' && r.financial?.paymentStatus === 'pago' && r.financial.alerts.length === 0, 'pendente → pago: autêntico com situação atualizada');

    const paidDoc = await issue();
    assert(t.document_validations.at(-1)!.receipt_status_at_issue === 'pago', 'recibo emitido com a parcela paga');
    receipt.status = 'pendente';
    r = await look(paidDoc.code);
    assert(r.status === 'valid' && r.financial?.alerts.includes('payment_reversed') === true, 'pago → estornado (sem auditoria): alerta de estorno');
    assert(r.status === 'valid' && r.financial?.paymentStatus === 'pendente', 'estorno mostra a parcela em aberto');
    r = await look(pend.code);
    assert(r.status === 'valid' && r.financial?.alerts.length === 0, 'carnê emitido pendente não acusa estorno sem registro de estorno');
    t.audit_logs.push(reversalLog(receipt, new Date(Date.now() + 1000).toISOString()));
    r = await look(pend.code);
    assert(r.status === 'valid' && r.financial?.alerts.includes('payment_reversed') === true, 'pendente → pago → estornado: alerta de estorno pela auditoria');
    t.audit_logs.length = 0;
    t.audit_logs.push(reversalLog(receipt, '2020-01-01T00:00:00Z'));
    r = await look(pend.code);
    assert(r.status === 'valid' && r.financial?.alerts.length === 0, 'estorno anterior à emissão não gera alerta');
    t.audit_logs.length = 0;
    t.audit_logs.push(reversalLog({ ...receipt, id: RECEIPT_A }, new Date(Date.now() + 1000).toISOString()));
    r = await look(pend.code);
    assert(r.status === 'valid' && r.financial?.alerts.length === 0, 'estorno de outra parcela da mesma venda não gera alerta');
    t.audit_logs.length = 0;

    receipt.amount = 1300;
    r = await look(pend.code);
    assert(r.status === 'valid' && r.financial?.alerts.includes('financial_data_changed') === true, 'valor alterado: dados financeiros alterados');
    receipt.amount = 1234.56;
    receipt.due_date = '2027-04-15';
    r = await look(pend.code);
    assert(r.status === 'valid' && r.financial?.alerts.includes('financial_data_changed') === true, 'vencimento alterado: dados financeiros alterados');
    receipt.due_date = '2027-03-15T00:00:00';
    r = await look(pend.code);
    assert(r.status === 'valid' && r.financial?.alerts.length === 0, 'mesmos dados em outro formato não geram alerta');
    receipt.amount = '1234.560';
    r = await look(pend.code);
    assert(r.status === 'valid' && r.financial?.alerts.length === 0, 'valor como texto equivalente não gera alerta');

    receipt.status = 'cancelado';
    assert((await look(pend.code)).status === 'cancelled', 'parcela cancelada: documento cancelado ou substituído');
    receipt.status = 'pendente';
    t.finance_receipts.splice(t.finance_receipts.indexOf(receipt), 1);
    assert((await look(pend.code)).status === 'cancelled', 'parcela substituída (excluída): documento cancelado ou substituído');
    t.finance_receipts.push(receipt);

    row.status = 'revoked';
    assert((await look(pend.code)).status === 'revoked', 'revogado prevalece sobre a situação financeira');
    row.status = 'valid';

    assert(
      (await lookupDocumentValidation(fakeAdmin(t, { failTables: ['audit_logs'] }), pend.code)).status === 'unavailable',
      'falha ao ler a auditoria: indisponível',
    );

    const savedSecret = process.env.DOCUMENT_VALIDATION_HMAC_SECRET;
    process.env.DOCUMENT_VALIDATION_HMAC_SECRET = '';
    const noSecret = await issue();
    assert(t.document_validations.at(-1)!.financial_fingerprint === null, 'sem segredo a emissão segue sem fotografia');
    process.env.DOCUMENT_VALIDATION_HMAC_SECRET = 'curto';
    assert(getFinancialFingerprintSecret() === null, 'segredo curto é recusado');
    process.env.DOCUMENT_VALIDATION_HMAC_SECRET = savedSecret;
    r = await look(noSecret.code);
    assert(r.status === 'valid' && r.financial?.dataComparison === 'not_available', 'sem fotografia: comparação indisponível, sem falso alerta');
    process.env.DOCUMENT_VALIDATION_HMAC_SECRET = '';
    r = await look(pend.code);
    assert(r.status === 'valid' && r.financial?.dataComparison === 'not_available' && r.financial.alerts.length === 0, 'segredo ausente na consulta: sem falso alerta');
    process.env.DOCUMENT_VALIDATION_HMAC_SECRET = savedSecret;

    const legacyRow = generateDocumentValidationCode();
    t.document_validations.push({
      code_hash: hashDocumentValidationCode(legacyRow), company_id: COMPANY_A, document_type: 'Recibo/Carnê',
      issued_at: '2026-12-20T10:00:00Z', status: 'valid', reference_type: 'finance_receipt', reference_id: R,
    });
    r = await look(legacyRow);
    assert(r.status === 'valid' && r.financial?.dataComparison === 'not_available' && r.financial.alerts.length === 0, 'registro anterior à fotografia continua válido sem alerta');

    const fp1 = computeFinancialFingerprint({ id: R, tenant_id: COMPANY_A, sale_id: SALE_A, installment_number: 7, amount: 10, due_date: '2027-01-01' }, 'k'.repeat(40));
    const fp2 = computeFinancialFingerprint({ id: R, tenant_id: COMPANY_A, sale_id: SALE_A, installment_number: 7, amount: 10, due_date: '2027-01-01' }, 'j'.repeat(40));
    assert(fp1 !== fp2, 'fotografia depende do segredo do servidor');
  }

  // 10. Impressão digital do arquivo (proposta A)
  {
    const t = baseTables();
    const db = fakeAdmin(t);
    const reg = async (input: Partial<Parameters<typeof registerDocumentFileHash>[1]>) => {
      try {
        await registerDocumentFileHash(db, { companyId: COMPANY_A, issuedBy: USER_A, code: '', sha256: '', ...input });
        return 200;
      } catch (err) {
        return err instanceof DocumentValidationIssueError ? err.status : 500;
      }
    };
    const doc = (await issueOrError(db, { companyId: COMPANY_A, issuedBy: USER_A, documentType: 'Fluxo de Caixa' })) as { code: string };
    const sha = 'a'.repeat(64);
    const other = 'b'.repeat(64);
    assert((await checkDocumentFile(db, doc.code, sha)).status === 'no_file_record', 'antes do registro: sem impressão digital');
    assert((await lookupDocumentValidation(db, doc.code)).status === 'valid', 'documento sem arquivo registrado continua válido');
    assert((await reg({ code: doc.code, sha256: 'xyz' })) === 400, 'recusa impressão digital malformada');
    assert((await reg({ code: 'A1B2C3D4-E5F6', sha256: sha })) === 400, 'recusa código antigo');
    assert((await reg({ code: doc.code, sha256: sha, issuedBy: USER_A2 })) === 409, 'outro usuário não anexa arquivo');
    assert((await reg({ code: doc.code, sha256: sha, companyId: COMPANY_B })) === 409, 'outra empresa não anexa arquivo');
    assert((await reg({ code: doc.code, sha256: sha.toUpperCase() })) === 200, 'emissor anexa a impressão digital');
    assert(t.document_validations[0].file_sha256 === sha, 'impressão digital normalizada em minúsculas');
    assert((await reg({ code: doc.code, sha256: other })) === 409, 'impressão digital não pode ser substituída');
    assert(t.document_validations[0].file_sha256 === sha, 'impressão digital original preservada');
    const look = await lookupDocumentValidation(db, doc.code);
    assert(look.status === 'valid' && look.fileRegistered === true, 'consulta informa que há arquivo registrado');
    assert(!JSON.stringify(look).includes(sha), 'consulta não expõe a impressão digital');
    assert((await checkDocumentFile(db, doc.code, sha)).status === 'identical', 'arquivo idêntico');
    assert((await checkDocumentFile(db, doc.code, other)).status === 'different', 'arquivo adulterado: diferente do registrado');
    assert((await checkDocumentFile(db, generateDocumentValidationCode(), sha)).status === 'not_found', 'conferência com código inexistente');
    assert((await checkDocumentFile(db, 'A1B2C3D4-E5F6', sha)).status === 'legacy_unverifiable', 'conferência com código antigo');
    assert((await checkDocumentFile(db, 'abc', sha)).status === 'invalid_format', 'conferência com código malformado');
    assert((await checkDocumentFile(db, doc.code, 'zz')).status === 'invalid_hash', 'conferência com impressão malformada');
    assert((await checkDocumentFile(null, doc.code, sha)).status === 'unavailable', 'conferência sem banco: indisponível');
    assert(
      (await checkDocumentFile(fakeAdmin(t, { failTables: ['document_validations'] }), doc.code, sha)).status === 'unavailable',
      'conferência com erro no banco: indisponível',
    );

    const late = (await issueOrError(db, { companyId: COMPANY_A, issuedBy: USER_A, documentType: 'Fluxo de Caixa' })) as { code: string };
    t.document_validations.at(-1)!.issued_at = new Date(Date.now() - FILE_HASH_REGISTRATION_WINDOW_MS - 60_000).toISOString();
    assert((await reg({ code: late.code, sha256: sha })) === 409, 'fora da janela não anexa arquivo');
    const revoked = (await issueOrError(db, { companyId: COMPANY_A, issuedBy: USER_A, documentType: 'Fluxo de Caixa' })) as { code: string };
    t.document_validations.at(-1)!.status = 'revoked';
    assert((await reg({ code: revoked.code, sha256: sha })) === 409, 'documento revogado não recebe arquivo');
    assert(normalizeSha256(` ${'C'.repeat(64)} `) === 'c'.repeat(64), 'normaliza impressão digital');
    assert(normalizeSha256('c'.repeat(63)) === null && normalizeSha256(null) === null, 'recusa impressão digital incompleta');
  }

  // 8. Banco ou API indisponível
  assert((await lookupDocumentValidation(null, code)).status === 'unavailable', 'sem cliente: indisponível');
  assert(
    (await lookupDocumentValidation(fakeAdmin(baseTables(), { failTables: ['document_validations'] }), code)).status === 'unavailable',
    'erro na consulta: indisponível',
  );
  assert(
    (await lookupDocumentValidation(fakeAdmin(tables, { failTables: ['companies'] }), code)).status === 'unavailable',
    'erro ao ler empresa: indisponível',
  );
  assert(
    (await lookupDocumentValidation(fakeAdmin(tables, { throwTables: ['document_validations'] }), code)).status === 'unavailable',
    'exceção de rede: indisponível',
  );
  assert(
    (await lookupDocumentValidation(fakeAdmin(tables, { failTables: ['finance_receipts'] }), (forCancelledAtIssue as { code: string }).code)).status === 'unavailable',
    'erro ao ler parcela: indisponível',
  );
  const failInsert = await issueOrError(fakeAdmin(baseTables(), { failTables: ['document_validations'] }), {
    companyId: COMPANY_A,
    issuedBy: USER_A,
    documentType: 'Fluxo de Caixa',
  });
  assert(failInsert instanceof DocumentValidationIssueError && failInsert.status === 503, 'falha ao gravar não devolve código');

  // Página, rotas e PDF (leitura do código-fonte)
  const root = process.cwd();
  const read = (p: string) => fs.readFileSync(path.join(root, p), 'utf8');
  const page = read('app/validar/page.tsx');
  assert(!/searchParams\.get\(["'](empresa|tipo|emitido)["']\)/.test(page), 'página ignora empresa/tipo/emitido da URL');
  assert(page.includes('/api/validar?codigo='), 'página consulta a API');
  assert(/catch\s*\{[\s\S]{0,80}unavailable/.test(page), 'falha de rede na página vira indisponível');
  assert(/in MESSAGES \? json\.status : "unavailable"/.test(page), 'resposta desconhecida vira indisponível');
  assert(
    page.includes(
      'Documento emitido pelo sistema anterior de validação. Não foi possível verificar automaticamente sua autenticidade. Para confirmação, entre em contato com a empresa emissora. Esta mensagem não significa que o documento esteja cancelado ou seja inválido.',
    ),
    'mensagem aprovada para documento antigo',
  );
  assert(page.includes('Esta consulta confirma apenas o registro de emissão'), 'página explicita que não confere o conteúdo');
  assert(!page.includes('"Documento válido"'), 'página não afirma que o conteúdo é válido');
  const footerTypes = [
    ...read('app/finance/page.tsx').matchAll(/addProfessionalFooterAndSignature\([\s\S]{0,80}?'([^']+)'/g),
    ...read('app/dashboard/brokers/page.tsx').matchAll(/addProfessionalFooterAndSignature\([\s\S]{0,80}?'([^']+)'/g),
    ...read('lib/finance/reports/renderFinanceReportPdf.ts').matchAll(/withFooter\(doc, [^,]+, '([^']+)'\)/g),
  ].map((m) => m[1]);
  assert(footerTypes.length === 5, `cinco emissões com rodapé (${footerTypes.join(' | ')})`);
  for (const t of footerTypes) assert(t in DOCUMENT_VALIDATION_TYPES, `tipo emitido reconhecido pelo servidor: ${t}`);
  const route = read('app/api/validar/route.ts');
  assert(route.includes('recordMemoryRateLimitHit') && route.includes('429'), 'rota pública com limite de consultas');
  assert(route.includes("'Cache-Control': 'no-store'"), 'rota pública sem cache');
  const issueRoute = read('app/api/document-validations/route.ts');
  assert(issueRoute.includes('getRequestAuthUser') && issueRoute.includes("status: 401"), 'emissão exige sessão');
  assert(!/body\.(companyId|tenantId|company_id|tenant_id)/.test(issueRoute), 'empresa nunca vem do corpo do pedido');
  assert(issueRoute.includes('canIssueDocumentValidation(profile)'), 'emissão confere o perfil do usuário');
  const pdf = read('lib/pdfUtils.ts');
  assert(!pdf.includes('createDocumentValidationCode'), 'rodapé do PDF não sorteia código local');
  assert(pdf.includes('registerDocumentValidation'), 'rodapé do PDF registra no servidor');
  const middleware = read('middleware.ts');
  assert(middleware.includes("'/api/validar',"), 'API de validação é pública');
  assert(!middleware.includes("'/api/document-validations'"), 'API de emissão não é pública');
  assert(read('components/Layout.tsx').includes("pathname === '/validar' ||"), 'página pública sem a moldura do sistema');
  const migration = read('supabase/migrations/20261220120000_document_validations.sql');
  assert(/ENABLE ROW LEVEL SECURITY/.test(migration) && /REVOKE ALL ON public\.document_validations FROM anon/.test(migration), 'tabela fechada para anon');
  assert(!/CREATE POLICY/i.test(migration), 'tabela sem políticas públicas');

  // Integridade: fontes
  const saves = [
    ...read('app/finance/page.tsx').matchAll(/saveRegisteredPdf\(doc,/g),
    ...read('app/dashboard/brokers/page.tsx').matchAll(/saveRegisteredPdf\(doc,/g),
    ...read('lib/finance/reports/renderFinanceReportPdf.ts').matchAll(/saveRegisteredPdf\(doc,/g),
  ];
  assert(saves.length === 5, `os cinco documentos salvam pelo fluxo com impressão digital (${saves.length})`);
  for (const file of ['app/dashboard/brokers/page.tsx', 'lib/finance/reports/renderFinanceReportPdf.ts']) {
    assert(!/doc\.save\(/.test(read(file)), `sem doc.save direto em ${file}`);
  }
  const financePage = read('app/finance/page.tsx');
  assert(!/doc\.save\(`(Carne_|fluxo_caixa_)/.test(financePage), 'carnê e fluxo de caixa não usam doc.save direto');
  const client = read('lib/documentValidation/client.ts');
  assert(/const bytes = doc\.output\('arraybuffer'\)[\s\S]*sha256Hex\(bytes\)[\s\S]*downloadBytes\(bytes, filename\)/.test(client), 'hash calculado sobre os mesmos bytes baixados');
  assert(/if \(!registered[\s\S]{0,60}doc\.save\(filename\)/.test(client), 'sem código registrado mantém o download original');
  assert(read('lib/pdfUtils.ts').includes('rememberDocumentValidation(doc, registered)'), 'rodapé associa o código ao documento');
  const fileRoute = read('app/api/validar/arquivo/route.ts');
  assert(fileRoute.includes('recordMemoryRateLimitHit') && fileRoute.includes("'Cache-Control': 'no-store'"), 'conferência pública com limite e sem cache');
  assert(fileRoute.includes('content-length') && fileRoute.includes('413'), 'conferência pública recusa corpo grande');
  assert(!/formData|arrayBuffer|request\.blob/.test(fileRoute), 'conferência pública não recebe o arquivo');
  const attachRoute = read('app/api/document-validations/file/route.ts');
  assert(attachRoute.includes('getRequestAuthUser') && attachRoute.includes('canIssueDocumentValidation(profile)'), 'anexar arquivo exige sessão e perfil emissor');
  assert(!/body\.(companyId|tenantId|company_id|tenant_id|issuedBy|issued_by)/.test(attachRoute), 'empresa e emissor nunca vêm do corpo');
  assert(page.includes('crypto.subtle.digest("SHA-256"') && page.includes('o arquivo não é enviado'), 'página calcula o hash no navegador');
  assert(!/FormData|body: file|body: buffer/.test(page), 'página não envia o PDF');
  assert(page.includes('Arquivo diferente do registrado'), 'mensagem de arquivo adulterado');
  assert(page.includes('Dados financeiros alterados após a emissão') && page.includes('Pagamento estornado'), 'mensagens de alerta financeiro');
  assert(!middleware.includes("'/api/document-validations/file'"), 'API de anexar arquivo não é pública');
  const integrity = read('supabase/migrations/20261221090000_document_validations_integrity.sql');
  assert(/BEFORE UPDATE ON public\.document_validations/.test(integrity), 'trava de atualização no banco');
  assert(/OLD\.file_sha256 IS NOT NULL/.test(integrity), 'banco impede trocar a impressão digital');
  assert(/NEW\.financial_fingerprint IS DISTINCT FROM OLD\.financial_fingerprint/.test(integrity), 'banco impede trocar a fotografia financeira');
  assert(/OLD\.status = 'revoked'/.test(integrity), 'banco impede desfazer revogação');
  assert(!/finance_receipts|cash_movements|sales|contracts/.test(integrity.replace(/--[^\n]*/g, '')), 'migration não toca tabelas financeiras');

  console.log(`document-validation: ${passes} ok, ${failures} falhas`);
  if (failures > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
