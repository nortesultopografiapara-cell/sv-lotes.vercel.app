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
  DOCUMENT_VALIDATION_TYPES,
  DocumentValidationIssueError,
  hashDocumentValidationCode,
  issueDocumentValidation,
  lookupDocumentValidation,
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

function fakeAdmin(tables: Tables, options: FakeOptions = {}): SupabaseClient {
  const from = (table: string) => {
    if (options.throwTables?.includes(table)) throw new Error('conexão recusada');
    const filters: Array<[string, unknown]> = [];
    let pendingInsert: Row | null = null;
    const fail = options.failTables?.includes(table);
    const result = () => {
      if (fail) return { data: null, error: { message: 'timeout' } };
      if (pendingInsert) {
        const row = { issued_at: '2026-12-20T15:00:00.000Z', status: 'valid', ...pendingInsert };
        (tables[table] ||= []).push(row);
        return { data: row, error: null };
      }
      const found = (tables[table] || []).find((r) => filters.every(([k, v]) => String(r[k]) === String(v)));
      return { data: found ?? null, error: null };
    };
    const chain = {
      select: () => chain,
      eq: (k: string, v: unknown) => {
        filters.push([k, v]);
        return chain;
      },
      insert: (row: Row) => {
        pendingInsert = row;
        return chain;
      },
      maybeSingle: async () => result(),
      single: async () => result(),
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

function baseTables(): Tables {
  return {
    companies: [
      { id: COMPANY_A, name: 'Empresa A', razao_social: 'EMPRESA A LTDA', cnpj: '00.000.000/0001-00' },
      { id: COMPANY_B, name: 'Empresa B', razao_social: 'EMPRESA B LTDA' },
    ],
    finance_receipts: [
      { id: RECEIPT_A, tenant_id: COMPANY_A, status: 'pendente', amount: 100 },
      { id: RECEIPT_A_CANCELLED, tenant_id: COMPANY_A, status: 'CANCELADO' },
      { id: RECEIPT_B, tenant_id: COMPANY_B, status: 'pago' },
    ],
    document_validations: [],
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
    assert(keys === 'companyName,documentType,issuedAt,status', `resposta mínima (${keys})`);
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
  assert(
    (await lookupDocumentValidation(admin, cancelCode)).status === 'valid',
    'estorno do Financeiro volta a parcela a pendente: registro continua confirmado (limitação documentada)',
  );
  tables.finance_receipts[0].status = 'estornado';
  assert((await lookupDocumentValidation(admin, cancelCode)).status === 'cancelled', 'carnê de parcela estornada aparece cancelado');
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

  console.log(`document-validation: ${passes} ok, ${failures} falhas`);
  if (failures > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
