/**
 * Homologação (somente DEVELOP, dados sintéticos) da cópia privada dos PDFs legados públicos.
 *
 * Uso: node --env-file=.env.local node_modules/tsx/dist/cli.mjs scripts/develop/homolog-legacy-public-copy.ts
 *
 * Os originais sintéticos em company-assets são removidos no fim. As cópias em
 * sale-documents/{dono sintético}/contracts/legacy-public/ e o registro são imutáveis e
 * permanecem como resíduo sintético identificado no relatório.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import {
  DEVELOP_PROJECT_REF,
  PRODUCTION_PROJECT_REF,
  RETIRED_DEVELOP_PROJECT_REF,
  resolveSupabaseProjectRef,
} from '../../lib/homolog/env';
import {
  LEGACY_COPIES_TABLE,
  LEGACY_PRIVATE_COPY_BUCKET,
  LEGACY_PUBLIC_SOURCE_BUCKET,
  LEGACY_SAAS_COPY_BUCKET,
  buildLegacyCopyPath,
  copyLegacyPublicDocuments,
  parseLegacySourcePath,
  sha256Hex,
} from '../../lib/legacyDocuments/legacyPublicDocuments';
import { downloadContractStorageObject } from '../../lib/storage/contractStorageRead';
import { fetchPdfBytesFromUrl } from '../../lib/saasContractPdfHttp';

const url = String(process.env.NEXT_PUBLIC_SUPABASE_URL || '').trim();
const anonKey = String(process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || '').trim();
const serviceKey = String(process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
const ref = resolveSupabaseProjectRef(url);
if (ref === PRODUCTION_PROJECT_REF || ref === RETIRED_DEVELOP_PROJECT_REF || ref !== DEVELOP_PROJECT_REF) {
  throw new Error(`ABORT: alvo não é DEVELOP (${ref || 'null'}).`);
}
if (!anonKey || !serviceKey) throw new Error('ABORT: variáveis do Develop ausentes.');

const admin = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
const anon = createClient(url, anonKey, { auth: { persistSession: false, autoRefreshToken: false } });

type Check = { id: string; ok: boolean; detail?: string };
const checks: Check[] = [];
function check(id: string, ok: boolean, detail?: string) {
  checks.push({ id, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${id}${detail ? ` — ${detail}` : ''}`);
}

function syntheticPdf(label: string): Buffer {
  const body = `%PDF-1.4\n% SV LOTES HOMOLOG LEGADO ${label} ${randomUUID()}\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n`;
  return Buffer.from(body, 'latin1');
}

async function upload(client: SupabaseClient, bucket: string, p: string, bytes: Buffer, upsert = false) {
  return client.storage.from(bucket).upload(p, bytes, { contentType: 'application/pdf', upsert });
}

async function registryRows(paths: string[]) {
  const { data, error } = await admin
    .from(LEGACY_COPIES_TABLE)
    .select('source_path, source_kind, source_sha256, dest_bucket, dest_path, dest_sha256, owner_folder, link_status')
    .in('source_path', paths);
  if (error) throw new Error(error.message);
  return data || [];
}

async function main() {
  const run = new Date().toISOString().replace(/\D/g, '').slice(0, 14);
  const ownerA = randomUUID();
  const ownerB = randomUUID();
  const bytesA = syntheticPdf('A');
  const bytesB = syntheticPdf('B');
  const bytesC = syntheticPdf('C');
  const bytesS = syntheticPdf('S');
  const src = {
    a1: `contracts/sale-signed/${ownerA}/HOMOLOG_LEGADO_${run}_A1.pdf`,
    a2: `contracts/sale-physical/${ownerA}/HOMOLOG_LEGADO_${run}_A2.pdf`,
    b1: `contracts/sale-signed/${ownerB}/HOMOLOG_LEGADO_${run}_B1.pdf`,
    c1: `contracts/saas/${ownerB}/HOMOLOG_LEGADO_${run}_C1.pdf`,
    s1: `contracts/saas/${ownerA}/HOMOLOG_LEGADO_${run}_S1.pdf`,
    x1: `contracts/sale-signed/sem-uuid-${run}/HOMOLOG_LEGADO_${run}_X1.pdf`,
  };
  const all = Object.values(src);

  for (const [key, p] of Object.entries(src)) {
    const bytes = key === 'b1' ? bytesB : key === 'c1' ? bytesC : key === 's1' ? bytesS : bytesA;
    const { error } = await upload(admin, LEGACY_PUBLIC_SOURCE_BUCKET, p, bytes);
    if (error) throw new Error(`Falha ao preparar ${key}: ${error.message}`);
  }
  check('preparo_originais_sinteticos', true, `${all.length} arquivos (A1, A2 e X1 com bytes iguais)`);

  // 1. Simulação não grava nada.
  const dry = await copyLegacyPublicDocuments(admin, { runId: randomUUID(), actor: 'homolog', dryRun: true, paths: all });
  check('simulacao_sem_escrita', dry.results.every((r) => r.outcome === 'SIMULADO') && (await registryRows(all)).length === 0);

  // 2. Conflito: destino previsto de C1 ocupado por outro conteúdo.
  const c1Path = buildLegacyCopyPath(parseLegacySourcePath(src.c1)!, sha256Hex(bytesC));
  const intruder = syntheticPdf('INTRUSO');
  await upload(admin, LEGACY_SAAS_COPY_BUCKET, c1Path, intruder);

  // 3. Interrupção depois do upload de A1, antes do registro.
  let interrupted = false;
  try {
    await copyLegacyPublicDocuments(admin, { runId: randomUUID(), actor: 'homolog', paths: [src.a1], stopAfterUploadFor: src.a1 });
  } catch (err) {
    interrupted = err instanceof Error && err.message === 'INTERRUPCAO_SIMULADA';
  }
  const a1Dest = buildLegacyCopyPath(parseLegacySourcePath(src.a1)!, sha256Hex(bytesA));
  const orphan = await admin.storage.from(LEGACY_PRIVATE_COPY_BUCKET).download(a1Dest);
  check('interrupcao_simulada', interrupted && !orphan.error && (await registryRows([src.a1])).length === 0,
    'objeto gravado, registro ausente');

  // 4. Execução completa: retoma A1, copia os demais, recusa C1.
  const first = await copyLegacyPublicDocuments(admin, { runId: randomUUID(), actor: 'homolog', paths: all });
  const byPath = new Map(first.results.map((r) => [r.path, r]));
  check('retomada_apos_interrupcao', byPath.get(src.a1)?.outcome === 'RETOMADO');
  check('copia_a2_b1_s1_x1', [src.a2, src.b1, src.s1, src.x1].every((p) => byPath.get(p)?.outcome === 'COPIADO'));
  check('conflito_sem_sobrescrita', byPath.get(src.c1)?.outcome === 'CONFLITO_DESTINO');
  const occupied = await admin.storage.from(LEGACY_SAAS_COPY_BUCKET).download(c1Path);
  check('destino_ocupado_preservado', !occupied.error && occupied.data != null
    && sha256Hex(new Uint8Array(await occupied.data.arrayBuffer())) === sha256Hex(intruder));

  // 5. Hash origem = destino, isolamento por pasta do dono.
  const rows = await registryRows(all);
  let hashesOk = rows.length === 5;
  for (const row of rows) {
    const d = await admin.storage.from(row.dest_bucket).download(row.dest_path);
    const h = d.data ? sha256Hex(new Uint8Array(await d.data.arrayBuffer())) : '';
    hashesOk = hashesOk && h === row.source_sha256 && row.dest_sha256 === row.source_sha256;
  }
  check('hash_origem_igual_destino', hashesOk, `${rows.length} registros`);
  const folderOk = rows.every((r) => {
    const owner = parseLegacySourcePath(r.source_path)!.owner;
    const expected = /^[0-9a-f-]{36}$/i.test(owner) ? owner : '00000000-0000-0000-0000-000000000000';
    return r.owner_folder === expected && r.dest_path.startsWith(`${expected}/contracts/legacy-public/`);
  });
  check('isolamento_por_empresa', folderOk);
  check('saas_separado_das_vendas', rows.every((r) =>
    r.source_kind === 'saas' ? r.dest_bucket === LEGACY_SAAS_COPY_BUCKET : r.dest_bucket === LEGACY_PRIVATE_COPY_BUCKET));
  const mixed = await admin.from(LEGACY_COPIES_TABLE).insert({
    owner_folder: ownerA, source_bucket: LEGACY_PUBLIC_SOURCE_BUCKET, source_path: `contracts/saas/${ownerA}/MISTURA_${run}.pdf`,
    source_kind: 'saas', source_size: 1, source_sha256: sha256Hex(bytesS), dest_bucket: LEGACY_PRIVATE_COPY_BUCKET,
    dest_path: `${ownerA}/contracts/legacy-public/saas/MISTURA_${run}.pdf`, dest_sha256: sha256Hex(bytesS),
    link_status: 'SEM_VINCULO', run_id: 'homolog', copied_by: 'homolog',
  });
  check('banco_recusa_saas_em_sale_documents', Boolean(mixed.error), mixed.error?.message);
  check('bytes_iguais_caminhos_distintos', new Set(rows.filter((r) => r.source_sha256 === sha256Hex(bytesA)).map((r) => r.dest_path)).size === 3,
    'A1, A2 e X1 mantêm cópias próprias por origem');

  // 6. Reexecução idempotente.
  const again = await copyLegacyPublicDocuments(admin, { runId: randomUUID(), actor: 'homolog', paths: [src.a1, src.a2, src.b1, src.s1, src.x1] });
  check('reexecucao_sem_duplicidade', again.results.every((r) => r.outcome === 'JA_COPIADO') && (await registryRows(all)).length === 5);

  // 7. Imutabilidade (service role).
  const overwrite = await upload(admin, LEGACY_PRIVATE_COPY_BUCKET, a1Dest, syntheticPdf('SOBRESCRITA'), true);
  const afterOverwrite = await admin.storage.from(LEGACY_PRIVATE_COPY_BUCKET).download(a1Dest);
  const a1Hash = afterOverwrite.data ? sha256Hex(new Uint8Array(await afterOverwrite.data.arrayBuffer())) : '';
  check('upsert_bloqueado', Boolean(overwrite.error) && a1Hash === sha256Hex(bytesA));
  const removal = await admin.storage.from(LEGACY_PRIVATE_COPY_BUCKET).remove([a1Dest]);
  const stillThere = await admin.storage.from(LEGACY_PRIVATE_COPY_BUCKET).download(a1Dest);
  check('remocao_bloqueada', !stillThere.error, removal.error ? removal.error.message : 'remove sem erro, objeto preservado');
  const upd = await admin.from(LEGACY_COPIES_TABLE).update({ link_status: 'SEM_VINCULO' }).eq('source_path', src.a1);
  const del = await admin.from(LEGACY_COPIES_TABLE).delete().eq('source_path', src.a1);
  check('registro_imutavel', Boolean(upd.error) && Boolean(del.error) && (await registryRows([src.a1])).length === 1);

  // 8. Sem acesso de cliente às cópias e ao registro.
  const anonCopy = await anon.storage.from(LEGACY_PRIVATE_COPY_BUCKET).download(a1Dest);
  const anonReg = await anon.from(LEGACY_COPIES_TABLE).select('id').limit(1);
  check('anon_sem_acesso_copia', Boolean(anonCopy.error));
  check('anon_sem_acesso_registro', Boolean(anonReg.error) || (anonReg.data || []).length === 0);

  const email = `homolog-legado-${run}@example.invalid`;
  const password = `Hl-${randomUUID()}`;
  const created = await admin.auth.admin.createUser({ email, password, email_confirm: true });
  if (created.error || !created.data.user) throw new Error(`Usuário sintético: ${created.error?.message}`);
  try {
    const authed = createClient(url, anonKey, { auth: { persistSession: false, autoRefreshToken: false } });
    const login = await authed.auth.signInWithPassword({ email, password });
    if (login.error) throw new Error(login.error.message);
    const userCopy = await authed.storage.from(LEGACY_PRIVATE_COPY_BUCKET).download(a1Dest);
    const userList = await authed.storage.from(LEGACY_PRIVATE_COPY_BUCKET).list(`${ownerA}/contracts/legacy-public/sale-signed`);
    const userReg = await authed.from(LEGACY_COPIES_TABLE).select('id').limit(1);
    const userUpload = await upload(authed, LEGACY_PRIVATE_COPY_BUCKET, `${ownerB}/contracts/legacy-public/sale-signed/intruso-${run}.pdf`, syntheticPdf('U'));
    check('autenticado_sem_acesso_copia', Boolean(userCopy.error) && (userList.data || []).length === 0);
    check('autenticado_sem_acesso_registro', Boolean(userReg.error) || (userReg.data || []).length === 0);
    check('autenticado_sem_gravacao', Boolean(userUpload.error));
  } finally {
    await admin.auth.admin.deleteUser(created.data.user.id);
  }

  // 9. Leitura pelo servidor depois que o original sai do bucket público.
  await admin.storage.from(LEGACY_PUBLIC_SOURCE_BUCKET).remove([src.a2]);
  const gone = await anon.storage.from(LEGACY_PUBLIC_SOURCE_BUCKET).download(src.a2);
  const viaHelper = await downloadContractStorageObject(admin, { bucket: LEGACY_PUBLIC_SOURCE_BUCKET, path: src.a2 });
  const publicUrl = admin.storage.from(LEGACY_PUBLIC_SOURCE_BUCKET).getPublicUrl(src.a2).data.publicUrl;
  const viaUrl = await fetchPdfBytesFromUrl(publicUrl, admin);
  const viaUrlNoAdmin = await fetchPdfBytesFromUrl(publicUrl);
  check('original_indisponivel_publicamente', Boolean(gone.error));
  check('leitura_servidor_pela_copia', viaHelper != null && sha256Hex(viaHelper) === sha256Hex(bytesA)
    && viaUrl != null && sha256Hex(viaUrl) === sha256Hex(bytesA), 'mesmo hash do original');
  check('url_publica_sem_servidor_nao_entrega', viaUrlNoAdmin == null);

  // 10. Original alterado depois da cópia: nova cópia, histórica preservada.
  const bytesB2 = syntheticPdf('B2');
  const replaced = await upload(admin, LEGACY_PUBLIC_SOURCE_BUCKET, src.b1, bytesB2, true);
  // O Storage pode servir o conteúdo anterior em cache por até ~60 s depois da substituição.
  let rereadHash = 'sem-leitura';
  for (let i = 0; i < 24; i += 1) {
    const reread = await admin.storage.from(LEGACY_PUBLIC_SOURCE_BUCKET).download(src.b1);
    rereadHash = reread.data ? sha256Hex(new Uint8Array(await reread.data.arrayBuffer())) : 'sem-leitura';
    if (rereadHash === sha256Hex(bytesB2)) break;
    await new Promise((r) => setTimeout(r, 5000));
  }
  const changed = await copyLegacyPublicDocuments(admin, { runId: randomUUID(), actor: 'homolog', paths: [src.b1] });
  const bRows = await registryRows([src.b1]);
  check('versao_historica_preservada', changed.results[0]?.outcome === 'COPIADO' && bRows.length === 2
    && new Set(bRows.map((r) => r.source_sha256)).size === 2,
    JSON.stringify({
      upsertErro: replaced.error?.message || null,
      leituraNova: rereadHash === sha256Hex(bytesB2),
      leituraAntiga: rereadHash === sha256Hex(bytesB),
      resultado: changed.results[0]?.outcome,
      mensagem: changed.results[0]?.message || null,
      registros: bRows.length,
    }));

  // Limpeza dos originais sintéticos (as cópias são imutáveis por desenho).
  await admin.storage.from(LEGACY_PUBLIC_SOURCE_BUCKET).remove(all);

  const failed = checks.filter((c) => !c.ok);
  const report = {
    run,
    projeto: ref,
    aprovado: failed.length === 0,
    total: checks.length,
    falhas: failed.map((c) => c.id),
    checks,
    residuo_sintetico: {
      buckets: [LEGACY_PRIVATE_COPY_BUCKET, LEGACY_SAAS_COPY_BUCKET],
      pastas: [ownerA, ownerB, '00000000-0000-0000-0000-000000000000'].map((o) => `${o}/contracts/legacy-public/`),
      origem: `HOMOLOG_LEGADO_${run}_*`,
    },
  };
  const outDir = path.join(__dirname, '..', '..', 'auditoria-publicacao-integridade-2026-12-23');
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, `homolog-copia-legado-${run}.json`), JSON.stringify(report, null, 2));
  console.log(`RESULTADO ${report.aprovado ? 'APROVADO' : 'REPROVADO'} ${checks.length - failed.length}/${checks.length}`);
  if (failed.length) process.exitCode = 1;
}

main().catch((err) => {
  console.error('ERRO', err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
