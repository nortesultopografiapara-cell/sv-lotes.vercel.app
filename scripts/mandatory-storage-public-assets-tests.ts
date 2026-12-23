/**
 * Separação do Storage: imagens públicas (company-public-assets) × documentos privados.
 * Uso: npx tsx scripts/mandatory-storage-public-assets-tests.ts
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  COMPANY_PUBLIC_ASSETS_BUCKET,
  SAAS_CONTRACTS_BUCKET,
  companyPublicAssetUrl,
  isCompanyVisualAssetPath,
  legacyCompanyAssetImagePath,
  rewriteLegacyCompanyAssetImageUrls,
} from '../lib/storage/companyStorageBuckets';
import { createHash } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  LEGACY_PRIVATE_COPY_BUCKET,
  legacyCopyBucketForKind,
  readLegacySourceViaPublicUrl,
} from '../lib/legacyDocuments/legacyPublicDocuments';
import { BROKER_AVATAR_BUCKET, extractCompanyAssetsObjectPath } from '../lib/brokerAvatar';
import { COMPANY_EXPORT_ALLOWED_BUCKETS } from '../lib/master/companyExport/storageRegistry';

const root = path.join(__dirname, '..');
const read = (p: string) => fs.readFileSync(path.join(root, p), 'utf8');

const PROJECT = 'https://abcdefghijklmnopqrst.supabase.co';
const CO = '59d38b25-1111-4222-8333-944445555666';
let passed = 0;
function test(name: string, fn: () => void) {
  fn();
  passed += 1;
  console.log(`ok ${name}`);
}

test('caminho de imagem de empresa', () => {
  assert.equal(isCompanyVisualAssetPath(`${CO}/logo-1779835557694.png`), true);
  assert.equal(isCompanyVisualAssetPath(`${CO}/brokers/abc/avatar.webp`), true);
  assert.equal(isCompanyVisualAssetPath(`contracts/sale-signed/${CO}/1_2026.pdf`), false);
  assert.equal(isCompanyVisualAssetPath(`${CO}/contrato.pdf`), false);
  assert.equal(isCompanyVisualAssetPath(`${CO}/../x.png`), false);
  assert.equal(isCompanyVisualAssetPath(`sem-uuid/logo.png`), false);
});

test('URL antiga de imagem → caminho; PDF e outro projeto recusados', () => {
  const logo = `${PROJECT}/storage/v1/object/public/company-assets/${CO}/logo-1.png`;
  assert.equal(legacyCompanyAssetImagePath(logo, PROJECT), `${CO}/logo-1.png`);
  assert.equal(legacyCompanyAssetImagePath(`${PROJECT}/storage/v1/object/public/company-assets/contracts/saas/${CO}/1.pdf`, PROJECT), null);
  assert.equal(legacyCompanyAssetImagePath(logo.replace('abcdefghij', 'zzzzzzzzzz'), PROJECT), null);
  assert.equal(legacyCompanyAssetImagePath(logo.replace('/public/', '/sign/'), PROJECT), null);
});

test('reescrita só troca imagens copiadas e preserva PDFs e query', () => {
  const logo = `${PROJECT}/storage/v1/object/public/company-assets/${CO}/logo-1.png`;
  const other = `${PROJECT}/storage/v1/object/public/company-assets/${CO}/signature-2.png`;
  const pdf = `${PROJECT}/storage/v1/object/public/company-assets/contracts/sale-signed/${CO}/1_2026.pdf`;
  const html = `<img src="${logo}?t=1"><img src='${other}'><a href="${pdf}">pdf</a>`;
  const out = rewriteLegacyCompanyAssetImageUrls(html, PROJECT, new Set([`${CO}/logo-1.png`]));
  assert.deepEqual(out.replaced, [`${CO}/logo-1.png`]);
  assert.ok(out.text.includes(`${companyPublicAssetUrl(PROJECT, `${CO}/logo-1.png`)}?t=1`));
  assert.ok(out.text.includes(other), 'imagem não copiada permanece');
  assert.ok(out.text.includes(pdf), 'PDF nunca é reescrito');
  const all = rewriteLegacyCompanyAssetImageUrls(html, PROJECT, null);
  assert.equal(all.replaced.length, 2);
  assert.ok(all.text.includes(pdf));
});

test('URL pública nova usa o bucket público dedicado', () => {
  assert.equal(
    companyPublicAssetUrl(`${PROJECT}/`, `${CO}/logo 1.png`),
    `${PROJECT}/storage/v1/object/public/${COMPANY_PUBLIC_ASSETS_BUCKET}/${CO}/logo%201.png`,
  );
});

test('cópia legada: SaaS em saas-contracts, vendas em sale-documents', () => {
  assert.equal(legacyCopyBucketForKind('saas'), SAAS_CONTRACTS_BUCKET);
  for (const kind of ['sale-signed', 'sale-physical', 'sale-signed-archive']) {
    assert.equal(legacyCopyBucketForKind(kind), LEGACY_PRIVATE_COPY_BUCKET);
  }
});

test('avatar de corretor no bucket público novo; URL antiga ainda reconhecida', () => {
  assert.equal(BROKER_AVATAR_BUCKET, COMPANY_PUBLIC_ASSETS_BUCKET);
  assert.equal(
    extractCompanyAssetsObjectPath(`${PROJECT}/storage/v1/object/public/company-assets/${CO}/brokers/b/a.png`),
    `${CO}/brokers/b/a.png`,
  );
  assert.equal(
    extractCompanyAssetsObjectPath(`${PROJECT}/storage/v1/object/public/company-public-assets/${CO}/brokers/b/a.png`),
    `${CO}/brokers/b/a.png`,
  );
});

test('exportação aceita os buckets novos', () => {
  const allowed = COMPANY_EXPORT_ALLOWED_BUCKETS as readonly string[];
  assert.ok(allowed.includes(COMPANY_PUBLIC_ASSETS_BUCKET));
  assert.ok(allowed.includes(SAAS_CONTRACTS_BUCKET));
});

test('contrato SaaS: bucket privado, sem URL pública, assinado sem sobrescrita', () => {
  const service = read('lib/saasContractService.ts');
  const signature = read('lib/saasContractSignatureService.ts');
  for (const src of [service, signature]) {
    assert.ok(src.includes('const SAAS_CONTRACT_BUCKET = SAAS_CONTRACTS_BUCKET;'));
    assert.ok(!/getPublicUrl\(/.test(src), 'sem getPublicUrl para contrato SaaS');
  }
  const signedUpload = signature.slice(signature.indexOf('async function uploadSignedContractPdf'));
  assert.match(signedUpload.slice(0, 2500), /upsert:\s*false/);
});

test('logo da empresa gravado no bucket público dedicado', () => {
  const form = read('components/settings/useCompanySettingsForm.ts');
  assert.ok(!form.includes(".from('company-assets')"));
  assert.ok(form.includes('COMPANY_PUBLIC_ASSETS_BUCKET'));
});

test('PDF de contrato renderiza imagens antigas pelo bucket público, sem alterar o HTML gravado', () => {
  const pdf = read('lib/saleContractPdf.ts');
  assert.ok(pdf.includes('withPublicCompanyAssetImages(htmlFragment)'));
});

test('migração de referências não toca contrato assinado', () => {
  const mig = read('lib/storage/publicAssetsMigration.ts');
  assert.ok(mig.includes("'IGNORADO_ASSINADO'"));
  assert.ok(mig.includes("from('contract_signatures')"));
  assert.ok(mig.includes("from('contract_signature_documents')"));
  assert.ok(mig.includes('admin.rpc(STORAGE_REFERENCE_SWAP_RPC'), 'troca condicional e auditada no banco');
  assert.ok(mig.includes('p_old_md5: md5Hex(candidate.oldValue)'));
  assert.ok(mig.includes('upsert: false'));
  const sep = read('supabase/proposals/20261223120000_company_public_assets_saas_contracts.sql');
  assert.match(sep, /md5\(v_old\) <> p_old_md5/);
  assert.match(sep, /RETURN 'IGNORADO_ASSINADO'/);
  assert.match(sep, /FROM public, anon, authenticated/);
});

test('migrations: buckets, separação SaaS e bucket legado privado', () => {
  const sep = read('supabase/proposals/20261223120000_company_public_assets_saas_contracts.sql');
  assert.match(sep, /'company-public-assets', 'company-public-assets', true/);
  assert.match(sep, /'saas-contracts', 'saas-contracts', false/);
  assert.match(sep, /source_kind = 'saas' AND dest_bucket = 'saas-contracts'/);
  assert.match(sep, /saas_contracts_no_client/);
  assert.ok(!/TO anon[^;]*company-public-assets/.test(sep.replace(/saas_contracts_no_client[\s\S]*?;/, '')),
    'sem política anon no bucket público');
  const priv = read('supabase/proposals/20261223121000_company_assets_private.sql');
  assert.match(priv, /SET public = false\s+WHERE id IN \('company-assets', 'contracts'\)/);
  assert.ok(!/DELETE FROM storage\.objects/i.test(priv));
});

async function testAsync(name: string, fn: () => Promise<void>) {
  await fn();
  passed += 1;
  console.log(`ok ${name}`);
}

const LEGACY_PATH = `contracts/sale-signed/${CO}/000000100_2026.pdf`;
const PDF_BYTES = new Uint8Array(Buffer.from('%PDF-1.7\nconteudo de teste\n%%EOF'));
const md5 = (b: Uint8Array) => createHash('md5').update(b).digest('hex');

function fakeAdmin(meta: { size: number; eTag: string } | null) {
  const calls: string[] = [];
  const admin = {
    storage: {
      from: (bucket: string) => ({
        list: async (folder: string, opts: { search?: string }) => {
          calls.push(`${bucket}:${folder}:${opts.search}`);
          if (!meta) return { data: [], error: null };
          return { data: [{ name: opts.search, id: 'obj', metadata: meta }], error: null };
        },
      }),
    },
  } as unknown as SupabaseClient;
  return { admin, calls };
}

function fakeFetch(status: number, body: Uint8Array) {
  const urls: string[] = [];
  const impl = (async (input: RequestInfo | URL) => {
    urls.push(String(input));
    return new Response(new Uint8Array(body).buffer, { status });
  }) as typeof fetch;
  return { impl, urls };
}

async function legacyPublicReadTests() {
  const okMeta = { size: PDF_BYTES.byteLength, eTag: `"${md5(PDF_BYTES)}"` };

  await testAsync('original legado lido pela URL pública só com tamanho e MD5 iguais ao Storage', async () => {
    const { admin, calls } = fakeAdmin(okMeta);
    const f = fakeFetch(200, PDF_BYTES);
    const bytes = await readLegacySourceViaPublicUrl(admin, LEGACY_PATH, PROJECT, f.impl);
    assert.ok(bytes && bytes.byteLength === PDF_BYTES.byteLength);
    assert.deepEqual(f.urls, [`${PROJECT}/storage/v1/object/public/company-assets/${LEGACY_PATH}`]);
    assert.deepEqual(calls, [`company-assets:contracts/sale-signed/${CO}:000000100_2026.pdf`]);
  });

  await testAsync('bytes divergentes do MD5 do Storage são recusados', async () => {
    const tampered = new Uint8Array(PDF_BYTES);
    tampered[tampered.length - 2] = 0x41;
    const f = fakeFetch(200, tampered);
    assert.equal(await readLegacySourceViaPublicUrl(fakeAdmin(okMeta).admin, LEGACY_PATH, PROJECT, f.impl), null);
  });

  await testAsync('conteúdo que não é PDF é recusado', async () => {
    const html = new Uint8Array(Buffer.from('<html>erro</html>'));
    const f = fakeFetch(200, html);
    const meta = { size: html.byteLength, eTag: md5(html) };
    assert.equal(await readLegacySourceViaPublicUrl(fakeAdmin(meta).admin, LEGACY_PATH, PROJECT, f.impl), null);
  });

  await testAsync('bucket já privado (400) mantém o item indisponível', async () => {
    const f = fakeFetch(400, new Uint8Array(Buffer.from('{"error":"not found"}')));
    assert.equal(await readLegacySourceViaPublicUrl(fakeAdmin(okMeta).admin, LEGACY_PATH, PROJECT, f.impl), null);
  });

  await testAsync('sem metadados no Storage nada é baixado', async () => {
    const f = fakeFetch(200, PDF_BYTES);
    assert.equal(await readLegacySourceViaPublicUrl(fakeAdmin(null).admin, LEGACY_PATH, PROJECT, f.impl), null);
    assert.equal(f.urls.length, 0);
  });

  await testAsync('URL de outro host ou caminho inválido não gera requisição', async () => {
    const f = fakeFetch(200, PDF_BYTES);
    const { admin } = fakeAdmin(okMeta);
    assert.equal(await readLegacySourceViaPublicUrl(admin, LEGACY_PATH, 'https://exemplo.com', f.impl), null);
    assert.equal(await readLegacySourceViaPublicUrl(admin, LEGACY_PATH, 'http://abcdefghijklmnopqrst.supabase.co', f.impl), null);
    assert.equal(await readLegacySourceViaPublicUrl(admin, `contracts/sale-signed/${CO}/../x.pdf`, PROJECT, f.impl), null);
    assert.equal(await readLegacySourceViaPublicUrl(admin, `${CO}/logo.png`, PROJECT, f.impl), null);
    assert.equal(f.urls.length, 0);
  });

  test('cópia legada tenta a service role antes da URL pública', () => {
    const src = read('lib/legacyDocuments/legacyPublicDocuments.ts');
    const fn = src.slice(src.indexOf('async function readLegacySourceBytes'));
    assert.ok(fn.indexOf('downloadBytes(admin, LEGACY_PUBLIC_SOURCE_BUCKET, path)') < fn.indexOf('readLegacySourceViaPublicUrl(admin, path)'));
    assert.ok(src.includes('const read = await readLegacySourceBytes(admin, path);'));
  });
}

legacyPublicReadTests()
  .then(() => console.log(`\n${passed} testes ok`))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
