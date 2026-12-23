/**
 * Homologação (somente DEVELOP, dados sintéticos) da separação do Storage:
 * company-public-assets (imagens públicas) × company-assets (legado privado) × saas-contracts (privado).
 *
 * Uso: node --env-file=.env.local node_modules/tsx/dist/cli.mjs scripts/develop/homolog-storage-public-private.ts
 *
 * Resíduo sintético: o PDF SaaS assinado sintético em saas-contracts é imutável por desenho e permanece.
 */
import { randomUUID, createHash } from 'node:crypto';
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
  COMPANY_ASSETS_BUCKET,
  COMPANY_PUBLIC_ASSETS_BUCKET,
  SAAS_CONTRACTS_BUCKET,
  companyPublicAssetUrl,
  withPublicCompanyAssetImages,
} from '../../lib/storage/companyStorageBuckets';
import { copyCompanyVisualAsset, migrateCompanyVisualAssets } from '../../lib/storage/publicAssetsMigration';
import { fetchPdfBytesFromUrl } from '../../lib/saasContractPdfHttp';

const url = String(process.env.NEXT_PUBLIC_SUPABASE_URL || '').trim();
const anonKey = String(process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || '').trim();
const serviceKey = String(process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
const ref = resolveSupabaseProjectRef(url);
if (ref === PRODUCTION_PROJECT_REF || ref === RETIRED_DEVELOP_PROJECT_REF || ref !== DEVELOP_PROJECT_REF) {
  throw new Error(`ABORT: alvo não é DEVELOP (${ref || 'null'}).`);
}
if (!anonKey || !serviceKey) throw new Error('ABORT: variáveis do Develop ausentes.');

const opts = { auth: { persistSession: false, autoRefreshToken: false } };
const admin = createClient(url, serviceKey, opts);
const anon = createClient(url, anonKey, opts);

type Check = { id: string; ok: boolean; detail?: string };
const checks: Check[] = [];
function check(id: string, ok: boolean, detail?: string) {
  checks.push({ id, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${id}${detail ? ` — ${detail}` : ''}`);
}

const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

// PNG 1x1 válido com um trecho textual próprio (bytes únicos por execução).
function syntheticPng(label: string): Buffer {
  const base = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082',
    'hex',
  );
  return Buffer.concat([base, Buffer.from(`SVLOTES-HOMOLOG-${label}-${randomUUID()}`, 'latin1')]);
}

function syntheticPdf(label: string): Buffer {
  return Buffer.from(`%PDF-1.4\n% SV LOTES HOMOLOG STORAGE ${label} ${randomUUID()}\ntrailer<<>>\n%%EOF\n`, 'latin1');
}

async function anonHttp(target: string): Promise<{ status: number; bytes: Uint8Array | null }> {
  const res = await fetch(target, { cache: 'no-store' });
  const bytes = res.ok ? new Uint8Array(await res.arrayBuffer()) : null;
  if (!res.ok) await res.body?.cancel().catch(() => undefined);
  return { status: res.status, bytes };
}

async function bucketPublic(client: SupabaseClient, id: string): Promise<boolean | null> {
  const { data } = await client.storage.getBucket(id);
  return data ? Boolean(data.public) : null;
}

async function main() {
  const run = new Date().toISOString().replace(/\D/g, '').slice(0, 14);
  const company = randomUUID();
  const legacyPrivate = (await bucketPublic(admin, COMPANY_ASSETS_BUCKET)) === false;

  // 1. Buckets.
  check('bucket_publico_dedicado', (await bucketPublic(admin, COMPANY_PUBLIC_ASSETS_BUCKET)) === true);
  check('bucket_saas_privado', (await bucketPublic(admin, SAAS_CONTRACTS_BUCKET)) === false);

  // 2. Cópia de imagem byte a byte para o bucket público.
  const logoPath = `${company}/logo-homolog-${run}.png`;
  const logo = syntheticPng('LOGO');
  const up = await admin.storage.from(COMPANY_ASSETS_BUCKET).upload(logoPath, logo, { contentType: 'image/png' });
  if (up.error) throw new Error(`preparo logo: ${up.error.message}`);
  const dry = await copyCompanyVisualAsset(admin, logoPath, true);
  const afterDry = await admin.storage.from(COMPANY_PUBLIC_ASSETS_BUCKET).download(logoPath);
  check('simulacao_sem_escrita', dry.outcome === 'SIMULADO' && Boolean(afterDry.error));
  const copied = await copyCompanyVisualAsset(admin, logoPath, false);
  const again = await copyCompanyVisualAsset(admin, logoPath, false);
  check('copia_imagem', copied.outcome === 'COPIADO' && copied.sha256 === sha(logo), copied.outcome);
  check('copia_idempotente', again.outcome === 'JA_COPIADO');

  const conflictPath = `${company}/signature-homolog-${run}.png`;
  const original = syntheticPng('ASSINATURA');
  const intruder = syntheticPng('INTRUSO');
  await admin.storage.from(COMPANY_ASSETS_BUCKET).upload(conflictPath, original, { contentType: 'image/png' });
  await admin.storage.from(COMPANY_PUBLIC_ASSETS_BUCKET).upload(conflictPath, intruder, { contentType: 'image/png' });
  const conflict = await copyCompanyVisualAsset(admin, conflictPath, false);
  const kept = await admin.storage.from(COMPANY_PUBLIC_ASSETS_BUCKET).download(conflictPath);
  check('conflito_sem_sobrescrita', conflict.outcome === 'CONFLITO_DESTINO'
    && kept.data != null && sha(new Uint8Array(await kept.data.arrayBuffer())) === sha(intruder));

  // 3. Leitura anônima real da imagem no bucket público novo.
  const publicLogo = await anonHttp(companyPublicAssetUrl(url, logoPath));
  check('anon_le_logo_publico', publicLogo.status === 200 && publicLogo.bytes != null && sha(publicLogo.bytes) === sha(logo),
    `HTTP ${publicLogo.status}`);
  const legacyLogoUrl = admin.storage.from(COMPANY_ASSETS_BUCKET).getPublicUrl(logoPath).data.publicUrl;
  check('html_antigo_renderiza_pelo_bucket_novo',
    withPublicCompanyAssetImages(`<img src="${legacyLogoUrl}">`).includes(companyPublicAssetUrl(url, logoPath)));

  // 4. Cliente não lista nem grava no bucket público.
  const anonList = await anon.storage.from(COMPANY_PUBLIC_ASSETS_BUCKET).list(company);
  const anonUpload = await anon.storage.from(COMPANY_PUBLIC_ASSETS_BUCKET)
    .upload(`${company}/anon-${run}.png`, syntheticPng('ANON'), { contentType: 'image/png' });
  check('anon_nao_lista_bucket_publico', (anonList.data || []).length === 0);
  check('anon_nao_grava_bucket_publico', Boolean(anonUpload.error));
  const pdfInPublic = await admin.storage.from(COMPANY_PUBLIC_ASSETS_BUCKET)
    .upload(`${company}/documento-${run}.pdf`, syntheticPdf('NO-PUBLICO'), { contentType: 'application/pdf' });
  check('bucket_publico_recusa_pdf', Boolean(pdfInPublic.error), pdfInPublic.error?.message);

  // 5. Contrato SaaS: privado, link assinado funciona, assinado imutável.
  const saasSigned = `contracts/saas/${company}/HOMOLOG_${run}_signed.pdf`;
  const saasDraft = `contracts/saas/${company}/HOMOLOG_${run}.pdf`;
  const signedBytes = syntheticPdf('SAAS-ASSINADO');
  const s1 = await admin.storage.from(SAAS_CONTRACTS_BUCKET).upload(saasSigned, signedBytes, { contentType: 'application/pdf', upsert: false });
  const d1 = await admin.storage.from(SAAS_CONTRACTS_BUCKET).upload(saasDraft, syntheticPdf('SAAS-RASCUNHO'), { contentType: 'application/pdf', upsert: true });
  const d2 = await admin.storage.from(SAAS_CONTRACTS_BUCKET).upload(saasDraft, syntheticPdf('SAAS-RASCUNHO-2'), { contentType: 'application/pdf', upsert: true });
  check('saas_gravacao_servidor', !s1.error && !d1.error, s1.error?.message || d1.error?.message);
  check('saas_rascunho_regravavel', !d2.error, d2.error?.message);
  const overwrite = await admin.storage.from(SAAS_CONTRACTS_BUCKET).upload(saasSigned, syntheticPdf('SOBRESCRITA'), { contentType: 'application/pdf', upsert: true });
  await admin.storage.from(SAAS_CONTRACTS_BUCKET).remove([saasSigned]);
  const stillSigned = await admin.storage.from(SAAS_CONTRACTS_BUCKET).download(saasSigned);
  check('saas_assinado_imutavel', Boolean(overwrite.error) && stillSigned.data != null
    && sha(new Uint8Array(await stillSigned.data.arrayBuffer())) === sha(signedBytes));
  const anonSaas = await anon.storage.from(SAAS_CONTRACTS_BUCKET).download(saasSigned);
  const anonSaasHttp = await anonHttp(`${url}/storage/v1/object/public/${SAAS_CONTRACTS_BUCKET}/${saasSigned}`);
  check('anon_sem_acesso_saas', Boolean(anonSaas.error) && anonSaasHttp.status >= 400, `HTTP ${anonSaasHttp.status}`);
  const link = await admin.storage.from(SAAS_CONTRACTS_BUCKET).createSignedUrl(saasSigned, 120);
  const viaLink = link.data?.signedUrl ? await anonHttp(link.data.signedUrl) : { status: 0, bytes: null };
  check('saas_link_assinado_funciona', viaLink.status === 200 && viaLink.bytes != null && sha(viaLink.bytes) === sha(signedBytes));
  const viaServer = link.data?.signedUrl ? await fetchPdfBytesFromUrl(link.data.signedUrl.replace(/\?.*$/, ''), admin) : null;
  check('saas_leitura_servidor', viaServer != null && sha(viaServer) === sha(signedBytes));

  const email = `homolog-storage-${run}@example.invalid`;
  const password = `Hs-${randomUUID()}`;
  const created = await admin.auth.admin.createUser({ email, password, email_confirm: true });
  if (created.error || !created.data.user) throw new Error(`usuário sintético: ${created.error?.message}`);
  try {
    const authed = createClient(url, anonKey, opts);
    const login = await authed.auth.signInWithPassword({ email, password });
    if (login.error) throw new Error(login.error.message);
    const uSaas = await authed.storage.from(SAAS_CONTRACTS_BUCKET).download(saasSigned);
    const uSaasUp = await authed.storage.from(SAAS_CONTRACTS_BUCKET).upload(`contracts/saas/${company}/intruso-${run}.pdf`, syntheticPdf('U'));
    const uPublic = await authed.storage.from(COMPANY_PUBLIC_ASSETS_BUCKET)
      .upload(`${company}/intruso-${run}.png`, syntheticPng('U'), { contentType: 'image/png' });
    check('autenticado_sem_acesso_saas', Boolean(uSaas.error) && Boolean(uSaasUp.error));
    check('autenticado_nao_grava_pasta_de_outra_empresa', Boolean(uPublic.error));
  } finally {
    await admin.auth.admin.deleteUser(created.data.user.id);
  }

  // 6. Bucket legado: PDF por URL pública só deixa de baixar quando company-assets é privado.
  const legacyPdfPath = `contracts/sale-signed/${company}/HOMOLOG_${run}.pdf`;
  const legacyPdf = syntheticPdf('LEGADO');
  await admin.storage.from(COMPANY_ASSETS_BUCKET).upload(legacyPdfPath, legacyPdf, { contentType: 'application/pdf' });
  const legacyPdfUrl = admin.storage.from(COMPANY_ASSETS_BUCKET).getPublicUrl(legacyPdfPath).data.publicUrl;
  const anonLegacy = await anonHttp(legacyPdfUrl);
  const serverLegacy = await fetchPdfBytesFromUrl(legacyPdfUrl, admin);
  if (legacyPrivate) {
    check('legado_privado_pdf_sem_download_anonimo', anonLegacy.status >= 400, `HTTP ${anonLegacy.status}`);
    const anonOldLogo = await anonHttp(legacyLogoUrl);
    check('legado_privado_logo_antigo_sem_download', anonOldLogo.status >= 400, `HTTP ${anonOldLogo.status}`);
  } else {
    check('legado_ainda_publico_registrado', anonLegacy.status === 200, `HTTP ${anonLegacy.status} (bucket ainda público)`);
  }
  check('legado_leitura_servidor', serverLegacy != null && sha(serverLegacy) === sha(legacyPdf));

  // 7. Migração de referências em simulação (lê o Develop, não grava).
  const sim = await migrateCompanyVisualAssets(admin, { runId: randomUUID(), actor: 'homolog', dryRun: true, projectUrl: url });
  check('migracao_referencias_simulada', sim.dryRun === true, JSON.stringify(sim.summary));

  // Limpeza do que não é imutável.
  await admin.storage.from(COMPANY_ASSETS_BUCKET).remove([logoPath, conflictPath, legacyPdfPath]);
  await admin.storage.from(COMPANY_PUBLIC_ASSETS_BUCKET).remove([logoPath, conflictPath]);
  await admin.storage.from(SAAS_CONTRACTS_BUCKET).remove([saasDraft]);

  const failed = checks.filter((c) => !c.ok);
  const report = {
    run,
    projeto: ref,
    companyAssetsPrivado: legacyPrivate,
    aprovado: failed.length === 0,
    total: checks.length,
    falhas: failed.map((c) => c.id),
    checks,
    residuo_sintetico: { bucket: SAAS_CONTRACTS_BUCKET, caminho: saasSigned },
  };
  const outDir = path.join(__dirname, '..', '..', 'auditoria-publicacao-integridade-2026-12-23');
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(
    path.join(outDir, `homolog-storage-${legacyPrivate ? 'privado' : 'publico'}-${run}.json`),
    JSON.stringify(report, null, 2),
  );
  console.log(`RESULTADO ${report.aprovado ? 'APROVADO' : 'REPROVADO'} ${checks.length - failed.length}/${checks.length}`);
  if (failed.length) process.exitCode = 1;
}

main().catch((err) => {
  console.error('ERRO', err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
