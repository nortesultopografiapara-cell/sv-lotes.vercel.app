/**
 * Testes — conclusão da assinatura e documento assinado imutável (banco e Storage simulados).
 * npx tsx scripts/mandatory-signed-document-completion-tests.ts
 */

import fs from 'node:fs';
import path from 'node:path';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  assertContractVersionAcceptsSignature,
  assertSignatureContentUnchanged,
  buildFinalSignedPdfPath,
  buildSignatureDocumentHtmlPath,
  claimSignatureCompletion,
  COMPLETION_CLAIM_STALE_MS,
  CONTENT_CHANGED_AFTER_SEND_MESSAGE,
  freezeSignatureDocument,
  readStoredSignedPdf,
  SIGNED_DOCUMENTS_BUCKET,
  storeFinalSignedPdf,
  SUPERSEDED_VERSION_SIGNATURE_MESSAGE,
  sha256Hex,
  type SignedArtifactRow,
} from '../lib/saleContractSignedDocument';
import {
  completeSaleContractSignature,
  type ContractSignatureRow,
} from '../lib/saleContractSignatureService';
import {
  isSaleSignatureCompletionInProgress,
  SALE_SIGNATURE_COMPLETION_IN_PROGRESS_CODE,
  SALE_SIGNATURE_COMPLETION_IN_PROGRESS_MESSAGE,
  SaleContractSignatureError,
  saleSignatureErrorHttpStatus,
} from '../lib/saleContractSignatureErrors';
import { toPublicVendorSignError, type VendorSignExecuteResult } from '../lib/saleContractVendorSignAuth';
import { fetchPdfBytesFromUrl } from '../lib/saasContractPdfHttp';
import { downloadContractStorageObject, parseProjectStorageUrl } from '../lib/storage/contractStorageRead';

const ROOT = process.cwd();
let passed = 0;
let failed = 0;

function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(msg);
}

async function test(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  FALHA  ${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

type Row = Record<string, unknown>;

const UNIQUE_BY_SIGNATURE = new Set(['contract_signed_artifacts', 'contract_signature_documents']);

class FakeDb {
  tables = new Map<string, Row[]>();
  missing = new Set<string>();
  failUpdate = new Map<string, string>();
  objects = new Map<string, Uint8Array>();
  uploads: Array<{ path: string; upsert: boolean }> = [];
  updates: Array<{ table: string; patch: Row }> = [];
  seq = 0;

  rows(table: string): Row[] {
    if (!this.tables.has(table)) this.tables.set(table, []);
    return this.tables.get(table)!;
  }

  client(): SupabaseClient {
    const db = this;
    return {
      from: (table: string) => new FakeQuery(db, table),
      storage: {
        from: (bucket: string) => ({
          upload: async (p: string, body: Buffer, opts: { upsert?: boolean }) => {
            await tick();
            const key = `${bucket}/${p}`;
            db.uploads.push({ path: key, upsert: Boolean(opts?.upsert) });
            if (db.objects.has(key) && !opts?.upsert) {
              return { data: null, error: { message: 'The resource already exists', statusCode: '409' } };
            }
            db.objects.set(key, new Uint8Array(body));
            return { data: { path: p }, error: null };
          },
          download: async (p: string) => {
            await tick();
            const bytes = db.objects.get(`${bucket}/${p}`);
            if (!bytes) return { data: null, error: { message: 'Object not found' } };
            return { data: { arrayBuffer: async () => bytes.slice().buffer }, error: null };
          },
          createSignedUrl: async (p: string) => ({
            data: { signedUrl: `https://storage.test/${bucket}/${p}?token=x` },
            error: null,
          }),
        }),
      },
    } as unknown as SupabaseClient;
  }
}

function tick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

class FakeQuery {
  private op: 'select' | 'insert' | 'update' = 'select';
  private payload: Row | Row[] | null = null;
  private filters: Array<(r: Row) => boolean> = [];
  private returning = false;
  private limitN: number | null = null;
  private orderBy: { col: string; asc: boolean } | null = null;
  private mode: 'many' | 'single' | 'maybe' = 'many';

  constructor(private db: FakeDb, private table: string) {}

  select(_cols?: string) {
    if (this.op === 'select') this.op = 'select';
    else this.returning = true;
    return this;
  }
  insert(payload: Row | Row[]) {
    this.op = 'insert';
    this.payload = payload;
    return this;
  }
  update(patch: Row) {
    this.op = 'update';
    this.payload = patch;
    return this;
  }
  eq(col: string, val: unknown) {
    this.filters.push((r) => String(r[col] ?? '') === String(val ?? ''));
    return this;
  }
  is(col: string, val: null) {
    this.filters.push((r) => (r[col] ?? null) === val);
    return this;
  }
  in(col: string, vals: unknown[]) {
    this.filters.push((r) => vals.map(String).includes(String(r[col])));
    return this;
  }
  neq(col: string, val: unknown) {
    this.filters.push((r) => String(r[col] ?? '') !== String(val ?? ''));
    return this;
  }
  order(col: string, opts?: { ascending?: boolean }) {
    this.orderBy = { col, asc: opts?.ascending !== false };
    return this;
  }
  limit(n: number) {
    this.limitN = n;
    return this;
  }
  maybeSingle() {
    this.mode = 'maybe';
    return this;
  }
  single() {
    this.mode = 'single';
    return this;
  }

  then<T>(resolve: (v: { data: unknown; error: unknown }) => T, reject?: (e: unknown) => T) {
    return tick()
      .then(() => this.execute())
      .then(resolve, reject);
  }

  private shape(rows: Row[]): { data: unknown; error: unknown } {
    if (this.mode === 'many') return { data: rows, error: null };
    if (this.mode === 'single' && rows.length !== 1) {
      return { data: null, error: { message: 'JSON object requested, multiple (or no) rows returned' } };
    }
    return { data: rows[0] ?? null, error: null };
  }

  private execute(): { data: unknown; error: unknown } {
    if (this.db.missing.has(this.table)) {
      return { data: null, error: { message: `relation "public.${this.table}" does not exist` } };
    }
    const all = this.db.rows(this.table);
    const match = (r: Row) => this.filters.every((f) => f(r));

    if (this.op === 'insert') {
      const list = (Array.isArray(this.payload) ? this.payload : [this.payload]) as Row[];
      const inserted: Row[] = [];
      for (const raw of list) {
        if (
          UNIQUE_BY_SIGNATURE.has(this.table) &&
          all.some((r) => r.signature_id === raw.signature_id)
        ) {
          return { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint' } };
        }
        const row = { id: `${this.table}-${++this.db.seq}`, ...raw };
        all.push(row);
        inserted.push({ ...row });
      }
      return this.returning || this.mode !== 'many' ? this.shape(inserted) : { data: null, error: null };
    }

    if (this.op === 'update') {
      const forced = this.db.failUpdate.get(this.table);
      if (forced) return { data: null, error: { message: forced } };
      const hit = all.filter(match);
      for (const r of hit) Object.assign(r, this.payload);
      this.db.updates.push({ table: this.table, patch: { ...(this.payload as Row) } });
      return this.returning ? this.shape(hit.map((r) => ({ ...r }))) : { data: null, error: null };
    }

    let rows = all.filter(match).map((r) => ({ ...r }));
    if (this.orderBy) {
      const { col, asc } = this.orderBy;
      rows.sort((a, b) => String(a[col] ?? '').localeCompare(String(b[col] ?? '')) * (asc ? 1 : -1));
    }
    if (this.limitN != null) rows = rows.slice(0, this.limitN);
    return this.shape(rows);
  }
}

const TENANT = 'tenant-a';
const CONTRACT_ID = 'contract-1';
const SIGNATURE_ID = 'sig-1';
const HTML = '<html><body><h1>CONTRATO</h1><p>Cláusula 1</p></body></html>';
const PDF = new Uint8Array(Buffer.from('%PDF-1.7\nconteudo assinado\n%%EOF', 'latin1'));

function seed(opts: { contractStatus?: string; partiesSigned?: boolean } = {}): FakeDb {
  const db = new FakeDb();
  db.rows('contracts').push({
    id: CONTRACT_ID,
    tenant_id: TENANT,
    contract_number: '000000001/2026',
    version: 2,
    status: opts.contractStatus ?? 'ativo',
    signature_status: 'PENDING',
    pdf_signed_url: null,
    generated_html: HTML,
  });
  db.rows('contract_signatures').push({
    id: SIGNATURE_ID,
    contract_id: CONTRACT_ID,
    tenant_id: TENANT,
    signature_status: 'CLIENT_SIGNED',
    signed_document_type: 'SALE_CONTRACT',
  });
  const signed = opts.partiesSigned !== false;
  db.rows('contract_signature_parties').push(
    { id: 'p1', contract_signature_id: SIGNATURE_ID, role: 'BUYER', status: 'SIGNED', signed_at: '2026-12-22T10:00:00Z', created_at: '1' },
    { id: 'p2', contract_signature_id: SIGNATURE_ID, role: 'VENDOR', status: signed ? 'SIGNED' : 'PENDING', signed_at: signed ? '2026-12-22T11:00:00Z' : null, created_at: '2' },
  );
  return db;
}

async function freeze(db: FakeDb): Promise<void> {
  await freezeSignatureDocument(db.client(), {
    contractRow: db.rows('contracts')[0],
    signatureId: SIGNATURE_ID,
    html: HTML,
  });
}

function signatureRow(db: FakeDb): ContractSignatureRow {
  return { ...db.rows('contract_signatures')[0] } as unknown as ContractSignatureRow;
}

function artifact(db: FakeDb): Row | undefined {
  return db.rows('contract_signed_artifacts')[0];
}

async function main(): Promise<void> {
  console.log('Caminhos e mensagens');
  await test('caminhos exclusivos por empresa/contrato/versão/processo no bucket privado', () => {
    assert(SIGNED_DOCUMENTS_BUCKET === 'sale-documents', 'bucket privado sale-documents');
    assert(
      buildFinalSignedPdfPath({ tenantId: TENANT, contractId: CONTRACT_ID, version: 2, signatureId: SIGNATURE_ID }) ===
        'tenant-a/contracts/signed-final/contract-1/v2/sig-1.pdf',
      'caminho do PDF definitivo',
    );
    assert(
      buildSignatureDocumentHtmlPath({ tenantId: TENANT, contractId: CONTRACT_ID, version: 2, signatureId: SIGNATURE_ID }) ===
        'tenant-a/contracts/signing-documents/contract-1/v2/sig-1.html',
      'caminho do HTML congelado',
    );
  });
  await test('versão substituída bloqueia assinatura com a mensagem exata', () => {
    let msg = '';
    try {
      assertContractVersionAcceptsSignature('superseded', { signed_document_type: 'SALE_CONTRACT' });
    } catch (e) {
      msg = (e as Error).message;
    }
    assert(
      msg === 'Esta versão do contrato foi substituída. Entre em contato com a imobiliária responsável para obter a versão atualizada.',
      'mensagem exata',
    );
    assert(msg === SUPERSEDED_VERSION_SIGNATURE_MESSAGE, 'constante');
    assertContractVersionAcceptsSignature('ativo', { signed_document_type: 'SALE_CONTRACT' });
    assertContractVersionAcceptsSignature('superseded', { signed_document_type: 'TERMO' });
  });

  console.log('Congelamento do conteúdo no envio');
  await test('congela HTML, grava sem upsert e vincula ao processo', async () => {
    const db = seed();
    await freeze(db);
    const doc = db.rows('contract_signature_documents')[0];
    assert(doc && doc.html_sha256 === sha256Hex(HTML), 'sha do HTML');
    assert(db.uploads.every((u) => !u.upsert), 'nunca upsert');
    const sig = db.rows('contract_signatures')[0];
    assert(sig.document_id === doc.id && sig.document_html_sha256 === doc.html_sha256, 'vínculo');
  });
  await test('sem a tabela de preservação o envio é bloqueado', async () => {
    const db = seed();
    db.missing.add('contract_signature_documents');
    let msg = '';
    try {
      await freeze(db);
    } catch (e) {
      msg = (e as Error).message;
    }
    assert(/Envio bloqueado/.test(msg), `esperado bloqueio, veio: ${msg}`);
  });
  await test('conteúdo diferente já gravado no caminho não é sobrescrito', async () => {
    const db = seed();
    const p = buildSignatureDocumentHtmlPath({ tenantId: TENANT, contractId: CONTRACT_ID, version: 2, signatureId: SIGNATURE_ID });
    db.objects.set(`${SIGNED_DOCUMENTS_BUCKET}/${p}`, new TextEncoder().encode('<html>outro</html>'));
    let msg = '';
    try {
      await freeze(db);
    } catch (e) {
      msg = (e as Error).message;
    }
    assert(/Nada foi sobrescrito/.test(msg), msg);
    assert(new TextDecoder().decode(db.objects.get(`${SIGNED_DOCUMENTS_BUCKET}/${p}`)) === '<html>outro</html>', 'original intacto');
  });
  await test('conteúdo alterado depois do envio bloqueia a assinatura', async () => {
    const db = seed();
    await freeze(db);
    let msg = '';
    try {
      await assertSignatureContentUnchanged(db.client(), { signatureId: SIGNATURE_ID, currentHtml: `${HTML} ` });
    } catch (e) {
      msg = (e as Error).message;
    }
    assert(msg === CONTENT_CHANGED_AFTER_SEND_MESSAGE, msg);
    await assertSignatureContentUnchanged(db.client(), { signatureId: SIGNATURE_ID, currentHtml: HTML });
  });

  console.log('Reserva da conclusão e concorrência');
  const claimInput = { companyId: TENANT, contractId: CONTRACT_ID, signatureId: SIGNATURE_ID, documentId: null };
  await test('duas reservas simultâneas: só uma vence', async () => {
    const db = seed();
    const [a, b] = await Promise.all([
      claimSignatureCompletion(db.client(), claimInput),
      claimSignatureCompletion(db.client(), claimInput),
    ]);
    const kinds = [a.kind, b.kind].sort();
    assert(kinds.join(',') === 'busy,claimed', `kinds ${kinds}`);
    assert(db.rows('contract_signed_artifacts').length === 1, 'uma linha');
  });
  await test('reserva abandonada é retomada depois do prazo; FAILED é retomável', async () => {
    const db = seed();
    const first = await claimSignatureCompletion(db.client(), claimInput);
    assert(first.kind === 'claimed', 'primeira');
    const later = new Date(Date.now() + COMPLETION_CLAIM_STALE_MS + 1000);
    const again = await claimSignatureCompletion(db.client(), { ...claimInput, now: later });
    assert(again.kind === 'claimed', `retomada: ${again.kind}`);
    assert(Number(artifact(db)?.attempts) === 2, 'tentativas');
    artifact(db)!.status = 'FAILED';
    const third = await claimSignatureCompletion(db.client(), claimInput);
    assert(third.kind === 'claimed', 'retoma FAILED');
  });
  await test('sem a tabela de artefatos a reserva é indisponível (sem falso sucesso)', async () => {
    const db = seed();
    db.missing.add('contract_signed_artifacts');
    const c = await claimSignatureCompletion(db.client(), claimInput);
    assert(c.kind === 'unavailable', c.kind);
  });

  console.log('Gravação do PDF definitivo');
  await test('grava sem upsert, registra SHA-256 e conclui', async () => {
    const db = seed();
    const c = await claimSignatureCompletion(db.client(), claimInput);
    assert(c.kind === 'claimed', 'claim');
    if (c.kind !== 'claimed') return;
    const row = await storeFinalSignedPdf(db.client(), c, {
      tenantId: TENANT, contractId: CONTRACT_ID, contractVersion: 2, signatureId: SIGNATURE_ID,
      pdfBytes: PDF, htmlSha256: sha256Hex(HTML), contentFrozen: true,
    });
    assert(row.status === 'COMPLETED' && row.pdf_sha256 === sha256Hex(PDF), 'COMPLETED com sha');
    assert(db.uploads.length === 1 && !db.uploads[0].upsert, 'upload único sem upsert');
    const read = await readStoredSignedPdf(db.client(), row);
    assert(read.sha256 === row.pdf_sha256, 'leitura confere o hash');
  });
  await test('falha entre Storage e banco: nova tentativa adota o arquivo existente sem sobrescrever', async () => {
    const db = seed();
    const p = buildFinalSignedPdfPath({ tenantId: TENANT, contractId: CONTRACT_ID, version: 2, signatureId: SIGNATURE_ID });
    db.objects.set(`${SIGNED_DOCUMENTS_BUCKET}/${p}`, PDF);
    const c = await claimSignatureCompletion(db.client(), claimInput);
    if (c.kind !== 'claimed') throw new Error('claim');
    const other = new Uint8Array(Buffer.from('%PDF-1.7\nregerado\n%%EOF', 'latin1'));
    const row = await storeFinalSignedPdf(db.client(), c, {
      tenantId: TENANT, contractId: CONTRACT_ID, contractVersion: 2, signatureId: SIGNATURE_ID,
      pdfBytes: other, htmlSha256: 'x', contentFrozen: true,
    });
    assert(row.pdf_sha256 === sha256Hex(PDF), 'hash do existente');
    assert((row as Row).reused_existing_object === true, 'marcado como reaproveitado');
    assert(sha256Hex(db.objects.get(`${SIGNED_DOCUMENTS_BUCKET}/${p}`)!) === sha256Hex(PDF), 'arquivo intacto');
  });
  await test('arquivo existente que não é PDF não é aceito nem sobrescrito', async () => {
    const db = seed();
    const p = buildFinalSignedPdfPath({ tenantId: TENANT, contractId: CONTRACT_ID, version: 2, signatureId: SIGNATURE_ID });
    db.objects.set(`${SIGNED_DOCUMENTS_BUCKET}/${p}`, new TextEncoder().encode('lixo'));
    const c = await claimSignatureCompletion(db.client(), claimInput);
    if (c.kind !== 'claimed') throw new Error('claim');
    let msg = '';
    try {
      await storeFinalSignedPdf(db.client(), c, {
        tenantId: TENANT, contractId: CONTRACT_ID, contractVersion: 2, signatureId: SIGNATURE_ID,
        pdfBytes: PDF, htmlSha256: 'x', contentFrozen: true,
      });
    } catch (e) {
      msg = (e as Error).message;
    }
    assert(/não é um PDF/.test(msg), msg);
  });
  await test('reserva perdida durante a gravação gera erro explícito', async () => {
    const db = seed();
    const c = await claimSignatureCompletion(db.client(), claimInput);
    if (c.kind !== 'claimed') throw new Error('claim');
    artifact(db)!.claim_token = 'outro-executor';
    let msg = '';
    try {
      await storeFinalSignedPdf(db.client(), c, {
        tenantId: TENANT, contractId: CONTRACT_ID, contractVersion: 2, signatureId: SIGNATURE_ID,
        pdfBytes: PDF, htmlSha256: 'x', contentFrozen: true,
      });
    } catch (e) {
      msg = (e as Error).message;
    }
    assert(/reserva da conclusão foi perdida/.test(msg), msg);
  });
  await test('arquivo alterado no Storage é detectado na leitura', async () => {
    const db = seed();
    const c = await claimSignatureCompletion(db.client(), claimInput);
    if (c.kind !== 'claimed') throw new Error('claim');
    const row = await storeFinalSignedPdf(db.client(), c, {
      tenantId: TENANT, contractId: CONTRACT_ID, contractVersion: 2, signatureId: SIGNATURE_ID,
      pdfBytes: PDF, htmlSha256: 'x', contentFrozen: true,
    });
    db.objects.set(`${SIGNED_DOCUMENTS_BUCKET}/${row.pdf_storage_path}`, new Uint8Array(Buffer.from('%PDF-adulterado', 'latin1')));
    let msg = '';
    try {
      await readStoredSignedPdf(db.client(), row as SignedArtifactRow);
    } catch (e) {
      msg = (e as Error).message;
    }
    assert(/não confere com o hash/.test(msg), msg);
  });

  console.log('Conclusão completa (completeSaleContractSignature)');
  const gen = async () => PDF;
  await test('consulta de status em processo legado não reconstrói PDF', async () => {
    const db = seed();
    const r = await completeSaleContractSignature(db.client(), signatureRow(db), { trigger: 'STATUS_CHECK' });
    assert(r.documentStatus === 'LEGACY', r.documentStatus);
    assert(db.uploads.length === 0, 'nenhum upload');
    assert(!db.updates.some((u) => u.table === 'contracts'), 'contrato intocado');
  });
  await test('assinaturas pendentes: NOT_READY, nada gravado', async () => {
    const db = seed({ partiesSigned: false });
    await freeze(db);
    const uploadsBefore = db.uploads.length;
    const r = await completeSaleContractSignature(db.client(), signatureRow(db), { trigger: 'SIGNING_ACT', generatePdf: gen });
    assert(r.documentStatus === 'NOT_READY', r.documentStatus);
    assert(db.uploads.length === uploadsBefore, 'sem upload');
    assert(db.rows('contracts')[0].status === 'ativo', 'status mantido');
  });
  await test('conclusão grava o PDF, marca assinado e audita uma única vez', async () => {
    const db = seed();
    await freeze(db);
    const r = await completeSaleContractSignature(db.client(), signatureRow(db), { trigger: 'SIGNING_ACT', generatePdf: gen });
    assert(r.documentStatus === 'COMPLETED', `${r.documentStatus} ${r.message}`);
    const c = db.rows('contracts')[0];
    assert(c.status === 'assinado' && c.signature_status === 'SIGNED', 'contrato assinado');
    assert(String(c.pdf_signed_url).includes('/signed-final/'), 'link do arquivo definitivo');
    assert(!db.updates.some((u) => u.table === 'contracts' && 'updated_at' in u.patch), 'contracts sem updated_at');
    assert(db.rows('contract_signatures')[0].signature_status === 'SIGNED', 'processo SIGNED');
    const audits = () => db.rows('audit_logs').filter((a) => a.action === 'CONTRACT_SIGNED_DOCUMENT_STORED');
    assert(audits().length === 1, 'auditoria');
    const pdfUploads = db.uploads.filter((u) => u.path.endsWith('.pdf')).length;
    const again = await completeSaleContractSignature(db.client(), signatureRow(db), { trigger: 'STATUS_CHECK' });
    assert(again.documentStatus === 'COMPLETED', 'idempotente');
    assert(db.uploads.filter((u) => u.path.endsWith('.pdf')).length === pdfUploads, 'sem nova gravação');
    assert(audits().length === 1, 'auditoria não duplicada');
  });
  await test('versão substituída não volta a assinado', async () => {
    const db = seed({ contractStatus: 'superseded' });
    await freeze(db);
    const r = await completeSaleContractSignature(db.client(), signatureRow(db), { trigger: 'SIGNING_ACT', generatePdf: gen });
    assert(r.documentStatus === 'COMPLETED', r.documentStatus);
    assert(db.rows('contracts')[0].status === 'superseded', 'status preservado');
  });
  await test('falha na geração: FAILED, sem falso sucesso, retomada conclui', async () => {
    const db = seed();
    await freeze(db);
    const r = await completeSaleContractSignature(db.client(), signatureRow(db), {
      trigger: 'SIGNING_ACT',
      generatePdf: async () => {
        throw new Error('pdf indisponível');
      },
    });
    assert(r.documentStatus === 'FAILED', r.documentStatus);
    assert(artifact(db)?.status === 'FAILED', 'artefato FAILED');
    assert(db.rows('contracts')[0].status === 'ativo', 'contrato não marcado');
    const retry = await completeSaleContractSignature(db.client(), signatureRow(db), { trigger: 'MANUAL_RETRY', generatePdf: gen });
    assert(retry.documentStatus === 'COMPLETED', retry.documentStatus);
    assert(db.rows('contracts')[0].status === 'assinado', 'concluído na retomada');
  });
  await test('fluxo do vendedor: falha na geração não registra a assinatura', async () => {
    const db = seed();
    await freeze(db);
    let recorded = false;
    let threw = false;
    try {
      await completeSaleContractSignature(db.client(), signatureRow(db), {
        trigger: 'SIGNING_ACT',
        generatePdf: async () => {
          throw new Error('pdf indisponível');
        },
        beforeStore: async () => {
          recorded = true;
        },
      });
    } catch {
      threw = true;
    }
    assert(threw && !recorded, 'erro propagado antes de registrar');
  });
  await test('fluxo do vendedor: assinatura registrada antes da gravação do PDF', async () => {
    const db = seed();
    await freeze(db);
    const order: string[] = [];
    const r = await completeSaleContractSignature(db.client(), signatureRow(db), {
      trigger: 'SIGNING_ACT',
      generatePdf: async () => {
        order.push('pdf');
        return PDF;
      },
      beforeStore: async () => {
        order.push('assinatura');
      },
    });
    assert(r.documentStatus === 'COMPLETED', r.documentStatus);
    assert(order.join('>') === 'pdf>assinatura', order.join('>'));
  });
  await test('conteúdo alterado depois do envio: conclusão recusada', async () => {
    const db = seed();
    await freeze(db);
    db.rows('contracts')[0].generated_html = `${HTML}<p>alterado</p>`;
    const r = await completeSaleContractSignature(db.client(), signatureRow(db), { trigger: 'SIGNING_ACT', generatePdf: gen });
    assert(r.documentStatus === 'FAILED' && r.message === CONTENT_CHANGED_AFTER_SEND_MESSAGE, `${r.documentStatus} ${r.message}`);
    assert(db.rows('contracts')[0].status === 'ativo', 'não assinado');
  });
  await test('falha ao espelhar no contrato é explícita e reparada na consulta seguinte', async () => {
    const db = seed();
    await freeze(db);
    db.failUpdate.set('contracts', 'column "updated_at" of relation "contracts" does not exist');
    const r = await completeSaleContractSignature(db.client(), signatureRow(db), { trigger: 'SIGNING_ACT', generatePdf: gen });
    assert(r.documentStatus === 'COMPLETED' && /contrato:/.test(String(r.message)), `${r.documentStatus} ${r.message}`);
    assert(db.rows('contracts')[0].status === 'ativo', 'ainda não espelhado');
    db.failUpdate.delete('contracts');
    const again = await completeSaleContractSignature(db.client(), signatureRow(db), { trigger: 'STATUS_CHECK' });
    assert(again.documentStatus === 'COMPLETED' && !again.message, 'reparo');
    assert(db.rows('contracts')[0].status === 'assinado', 'espelhado na retomada');
  });
  await test('duas conclusões simultâneas gravam um único PDF', async () => {
    const db = seed();
    await freeze(db);
    const results = await Promise.all([
      completeSaleContractSignature(db.client(), signatureRow(db), { trigger: 'SIGNING_ACT', generatePdf: gen }),
      completeSaleContractSignature(db.client(), signatureRow(db), { trigger: 'SIGNING_ACT', generatePdf: gen }),
    ]);
    const statuses = results.map((r) => r.documentStatus).sort();
    assert(statuses.includes('COMPLETED'), statuses.join(','));
    assert(statuses.every((s) => s === 'COMPLETED' || s === 'IN_PROGRESS'), statuses.join(','));
    assert(db.uploads.filter((u) => u.path.endsWith('.pdf')).length === 1, 'um único PDF');
    assert(db.rows('audit_logs').filter((a) => a.action === 'CONTRACT_SIGNED_DOCUMENT_STORED').length === 1, 'uma auditoria');
  });

  await test('vendedor durante conclusão em andamento: conflito 409, nada registrado', async () => {
    const db = seed();
    await freeze(db);
    const held = await claimSignatureCompletion(db.client(), claimInput);
    assert(held.kind === 'claimed', held.kind);
    let recorded = false;
    let caught: unknown = null;
    try {
      await completeSaleContractSignature(db.client(), signatureRow(db), {
        trigger: 'SIGNING_ACT',
        generatePdf: gen,
        beforeStore: async () => {
          recorded = true;
        },
      });
    } catch (e) {
      caught = e;
    }
    assert(isSaleSignatureCompletionInProgress(caught), String(caught));
    assert(saleSignatureErrorHttpStatus(caught) === 409, 'HTTP 409');
    assert(!recorded, 'assinatura não registrada');
    assert(db.rows('contracts')[0].status === 'ativo', 'contrato intocado');
    const pub = toPublicVendorSignError({ ok: false, code: 'completion_in_progress' } as VendorSignExecuteResult);
    assert(pub.code === SALE_SIGNATURE_COMPLETION_IN_PROGRESS_CODE && pub.error === SALE_SIGNATURE_COMPLETION_IN_PROGRESS_MESSAGE, 'resposta pública');
  });
  await test('mapeamento HTTP: validação 400, conflito 409, falha interna 500', () => {
    assert(saleSignatureErrorHttpStatus(new SaleContractSignatureError('x', 'validation')) === 400, '400');
    assert(saleSignatureErrorHttpStatus(new SaleContractSignatureError('x', 'in_progress')) === 409, '409');
    assert(saleSignatureErrorHttpStatus(new SaleContractSignatureError('x', 'storage')) === 500, '500');
    assert(saleSignatureErrorHttpStatus(new Error('x')) === 500, 'erro genérico 500');
  });

  console.log('Acesso ao PDF sem depender do link temporário');
  const PROJECT = 'https://abcdefghijklmnopqrst.supabase.co';
  await test('URL do Storage do projeto: pública, assinada e autenticada', () => {
    const pub = parseProjectStorageUrl(`${PROJECT}/storage/v1/object/public/company-assets/contracts/sale-signed/t/000_1.pdf`, PROJECT);
    const sig = parseProjectStorageUrl(`${PROJECT}/storage/v1/object/sign/sale-documents/t/contracts/signed-final/a%20b.pdf?token=x`, PROJECT);
    const auth = parseProjectStorageUrl(`${PROJECT}/storage/v1/object/authenticated/sale-documents/t/x.pdf`, PROJECT);
    assert(pub?.bucket === 'company-assets' && pub.path === 'contracts/sale-signed/t/000_1.pdf', 'pública');
    assert(sig?.bucket === 'sale-documents' && sig.path === 't/contracts/signed-final/a b.pdf', 'assinada');
    assert(auth?.bucket === 'sale-documents', 'autenticada');
    assert(parseProjectStorageUrl('https://outro.supabase.co/storage/v1/object/public/b/x.pdf', PROJECT) === null, 'outro host');
    assert(parseProjectStorageUrl(`${PROJECT}/storage/v1/object/public/b/../x.pdf`, PROJECT) === null, 'travessia');
  });
  await test('link assinado vencido: PDF lido do Storage pelo servidor, mesmos bytes', async () => {
    const prev = process.env.NEXT_PUBLIC_SUPABASE_URL;
    process.env.NEXT_PUBLIC_SUPABASE_URL = PROJECT;
    try {
      const db = seed();
      db.objects.set(`${SIGNED_DOCUMENTS_BUCKET}/t/contracts/signed-final/c/1/s.pdf`, PDF);
      const expired = `${PROJECT}/storage/v1/object/sign/${SIGNED_DOCUMENTS_BUCKET}/t/contracts/signed-final/c/1/s.pdf?token=vencido`;
      const bytes = await fetchPdfBytesFromUrl(expired, db.client());
      assert(bytes && sha256Hex(bytes) === sha256Hex(PDF), 'bytes idênticos');
    } finally {
      process.env.NEXT_PUBLIC_SUPABASE_URL = prev;
    }
  });
  await test('original legado fora do bucket público: entregue pela cópia conferida', async () => {
    const prev = process.env.NEXT_PUBLIC_SUPABASE_URL;
    process.env.NEXT_PUBLIC_SUPABASE_URL = PROJECT;
    try {
      const db = seed();
      const source = 'contracts/sale-signed/t/000_1.pdf';
      const dest = `t/contracts/legacy-public/sale-signed/000_1/${sha256Hex(PDF)}.pdf`;
      db.objects.set(`sale-documents/${dest}`, PDF);
      db.rows('legacy_public_document_copies').push({
        source_bucket: 'company-assets', source_path: source, dest_bucket: 'sale-documents',
        dest_path: dest, dest_sha256: sha256Hex(PDF), copied_at: '2026-12-23T00:00:00Z',
      });
      const bytes = await fetchPdfBytesFromUrl(`${PROJECT}/storage/v1/object/public/company-assets/${source}`, db.client());
      assert(bytes && sha256Hex(bytes) === sha256Hex(PDF), 'cópia entregue');
      db.objects.set(`sale-documents/${dest}`, new Uint8Array(Buffer.from('%PDF-adulterado', 'latin1')));
      const tampered = await downloadContractStorageObject(db.client(), { bucket: 'company-assets', path: source });
      assert(tampered === null, 'cópia divergente não é entregue');
    } finally {
      process.env.NEXT_PUBLIC_SUPABASE_URL = prev;
    }
  });

  console.log('Fiação estática');
  await test('rotas de assinatura respondem 409 para conclusão em andamento', () => {
    const vendor = fs.readFileSync(path.join(ROOT, 'app/api/contracts/[id]/signature/sign-vendor/route.ts'), 'utf8');
    const pub = fs.readFileSync(path.join(ROOT, 'app/api/sign/sale/[token]/route.ts'), 'utf8');
    assert(vendor.includes("code === 'completion_in_progress') return 409"), 'rota do vendedor');
    assert(pub.includes('saleSignatureErrorHttpStatus(err)'), 'rota pública');
  });
  await test('edição cadastral consulta a proteção antes de marcar needs_regenerar', () => {
    const src = fs.readFileSync(path.join(ROOT, 'lib/saleCadastralEditService.ts'), 'utf8');
    const guard = src.indexOf('assessContractProtection(admin');
    const mark = src.indexOf('needs_regenerar: true');
    assert(guard > 0 && mark > guard, 'proteção antes da marca');
  });
  await test('tela de contratos não abre o link temporário gravado', () => {
    const page = fs.readFileSync(path.join(ROOT, 'app/contracts/page.tsx'), 'utf8');
    assert(!/window\.open\(\s*url/.test(page), 'window.open(url)');
    assert(page.includes('/pdf?inline=1'), 'rota autenticada');
  });
  await test('nenhum upsert no serviço de assinatura e no módulo do documento', () => {
    const service = fs.readFileSync(path.join(ROOT, 'lib/saleContractSignatureService.ts'), 'utf8');
    const doc = fs.readFileSync(path.join(ROOT, 'lib/saleContractSignedDocument.ts'), 'utf8');
    assert(!/upsert:\s*true/.test(service), 'serviço sem upsert:true');
    assert(!/upsert:\s*true/.test(doc), 'módulo sem upsert:true');
    assert(!service.includes('uploadSignedSaleContractPdf'), 'gravador antigo removido');
  });
  await test('nenhuma atualização de contracts envia updated_at no fluxo de assinatura', () => {
    for (const file of ['lib/saleContractSignatureService.ts', 'lib/saleContractSignaturePartyFlow.ts']) {
      const src = fs.readFileSync(path.join(ROOT, file), 'utf8');
      const blocks = src.split(/\.from\(['"]contracts['"]\)/).slice(1);
      for (const block of blocks) {
        const head = block.slice(0, 400);
        if (!/^\s*\.update\(/.test(head)) continue;
        const patch = head.slice(0, head.indexOf('.eq('));
        assert(!patch.includes('updated_at'), `${file}: update de contracts com updated_at`);
      }
    }
  });
  await test('fluxo de assinatura não seleciona colunas de HTML inexistentes em contracts', () => {
    // contracts só tem generated_html e html_content; listar as demais colunas derruba a consulta.
    for (const file of ['lib/saleContractSignaturePartyFlow.ts', 'lib/saleContractSignedDocument.ts', 'lib/saleContractSignatureService.ts']) {
      const src = fs.readFileSync(path.join(ROOT, file), 'utf8');
      assert(!src.includes('CONTRACT_HTML_READ_COLUMNS'), `${file}: select com CONTRACT_HTML_READ_COLUMNS`);
    }
  });
  await test('link de assinatura em versão substituída responde 410 com a mensagem', () => {
    const route = fs.readFileSync(path.join(ROOT, 'app/api/sign/sale/[token]/route.ts'), 'utf8');
    assert(route.includes('SUPERSEDED_VERSION_SIGNATURE_MESSAGE') && route.includes('status: 410'), 'rota');
  });

  console.log(`\n${passed} ok, ${failed} falha(s)`);
  if (failed > 0) process.exitCode = 1;
}

void main();
