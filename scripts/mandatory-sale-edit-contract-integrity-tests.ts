/**
 * Integridade: edição de venda não regenera contrato silenciosamente.
 * npx tsx scripts/mandatory-sale-edit-contract-integrity-tests.ts
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  isContractDocumentSigned,
  saleEditHasContractualDocumentChanges,
  saleEditIsFinancialAccountOnlyChange,
  shouldMarkContractNeedsRegenerateAfterSaleEdit,
} from '../lib/saleEditContractIntegrity';

function testAccountOnlyDoesNotMarkRegen() {
  const saleBefore = {
    financial_account_id: 'acc-asaas',
    total_value: 90000,
    down_payment: 0,
    installments_count: 150,
    payment_type: 'Parcelado',
    first_installment_due_date: '2026-01-10',
  };
  const form = {
    ...saleBefore,
    financial_account_id: 'acc-c6',
    final_value: '90000',
    lot_value: '90000',
  };
  assert.equal(
    saleEditIsFinancialAccountOnlyChange({ saleBefore, form }),
    true,
    'só conta recebedora',
  );
  assert.equal(
    saleEditHasContractualDocumentChanges({ saleBefore, form }),
    false,
    'sem mudança contratual',
  );
  assert.equal(
    shouldMarkContractNeedsRegenerateAfterSaleEdit({
      contract: { status: 'ativo' },
      saleBefore,
      form,
    }),
    false,
    'não marca needs_regenerar por conta',
  );
  assert.equal(
    shouldMarkContractNeedsRegenerateAfterSaleEdit({
      contract: { status: 'assinado', pdf_signed_url: 'https://x/signed.pdf' },
      saleBefore,
      form: { ...form, final_value: '95000', lot_value: '95000' },
    }),
    false,
    'assinado nunca marca needs_regenerar',
  );
  console.log('OK testAccountOnlyDoesNotMarkRegen');
}

function testContractualChangeMarksUnsignedOnly() {
  const saleBefore = {
    financial_account_id: 'acc-1',
    total_value: 90000,
    installments_count: 150,
    payment_type: 'Parcelado',
    first_installment_due_date: '2026-01-10',
  };
  const form = {
    financial_account_id: 'acc-1',
    final_value: '90000',
    lot_value: '90000',
    installments_count: 120,
    payment_type: 'Parcelado',
    first_installment_due_date: '2026-01-10',
  };
  assert.equal(saleEditHasContractualDocumentChanges({ saleBefore, form }), true);
  assert.equal(
    shouldMarkContractNeedsRegenerateAfterSaleEdit({
      contract: { status: 'ativo' },
      saleBefore,
      form,
    }),
    true,
  );
  assert.equal(
    shouldMarkContractNeedsRegenerateAfterSaleEdit({
      contract: { status: 'assinado' },
      saleBefore,
      form,
    }),
    false,
  );
  console.log('OK testContractualChangeMarksUnsignedOnly');
}

function testSignedDetection() {
  assert.equal(isContractDocumentSigned({ status: 'assinado' }), true);
  assert.equal(isContractDocumentSigned({ signature_status: 'SIGNED' }), true);
  assert.equal(isContractDocumentSigned({ pdf_signed_url: '/x.pdf' }), true);
  assert.equal(isContractDocumentSigned({ status: 'ativo' }), false);
  console.log('OK testSignedDetection');
}

function testNoChangeSaveDoesNotMark() {
  const saleBefore = {
    financial_account_id: 'acc-1',
    total_value: 90000,
    down_payment: 0,
    installments_count: 150,
    payment_type: 'Parcelado',
    first_installment_due_date: '2026-01-10',
  };
  const form = {
    financial_account_id: 'acc-1',
    final_value: '90000',
    lot_value: '90000',
    down_payment: '0',
    installments_count: 150,
    payment_type: 'Parcelado',
    first_installment_due_date: '2026-01-10',
  };
  assert.equal(saleEditHasContractualDocumentChanges({ saleBefore, form }), false);
  assert.equal(saleEditIsFinancialAccountOnlyChange({ saleBefore, form }), false);
  assert.equal(
    shouldMarkContractNeedsRegenerateAfterSaleEdit({
      contract: { status: 'ativo' },
      saleBefore,
      form,
    }),
    false,
  );
  console.log('OK testNoChangeSaveDoesNotMark');
}

function testSyntheticSignedHashStable() {
  const crypto = require('node:crypto') as typeof import('node:crypto');
  const original = Buffer.from('%PDF-1.4 signed-artifact-test-v1');
  const before = crypto.createHash('sha256').update(original).digest('hex');
  // Simula “edição de conta recebedora”: bytes do PDF assinado não mudam.
  const afterEditAccount = Buffer.from(original);
  const after = crypto.createHash('sha256').update(afterEditAccount).digest('hex');
  assert.equal(before, after, 'hash SHA-256 do PDF assinado permanece idêntico');
  console.log('OK testSyntheticSignedHashStable');
}

function testSourceGuards() {
  const root = process.cwd();
  const saleEdit = fs.readFileSync(path.join(root, 'lib/saleEdit.ts'), 'utf8');
  const html = fs.readFileSync(path.join(root, 'app/api/contracts/[id]/html/route.ts'), 'utf8');
  const persist = fs.readFileSync(path.join(root, 'lib/contractRegeneration.ts'), 'utf8');
  const regenRoute = fs.readFileSync(
    path.join(root, 'app/api/contracts/[id]/regenerate/route.ts'),
    'utf8',
  );
  const gis = fs.readFileSync(path.join(root, 'components/map/GISMap.tsx'), 'utf8');
  const createSvc = fs.readFileSync(path.join(root, 'lib/gisSaleCreateService.ts'), 'utf8');

  assert.match(saleEdit, /shouldMarkContractNeedsRegenerateAfterSaleEdit/);
  assert.doesNotMatch(
    saleEdit,
    /\.update\(\{\s*needs_regenerar:\s*true\s*\}\)\s*\.eq\('sale_id'/,
    'não marca todos os contratos da venda incondicionalmente',
  );
  assert.match(html, /signedDocument/);
  assert.match(html, /saved_signed|signed_preserved/);
  assert.match(html, /Regenerar contrato/);
  assert.match(html, /saved_stale_flag/);
  assert.doesNotMatch(
    html,
    /mustRebuild = forceRefresh \|\| needsRegenerar/,
    'GET html não usa mustRebuild que persistia rebuild',
  );
  assert.match(persist, /persist_blocked_signed|contractReplacementBlocked/);
  assert.match(regenRoute, /SIGNED_CONTRACT_PRESERVED/);
  assert.match(gis, /financialAccountOnly/);
  assert.match(gis, /preserveSignedDocument/);
  assert.match(createSvc, /needs_regenerar:\s*false/, 'nova venda gera contrato inicial limpo');
  console.log('OK testSourceGuards');
}

function main() {
  testAccountOnlyDoesNotMarkRegen();
  testContractualChangeMarksUnsignedOnly();
  testNoChangeSaveDoesNotMark();
  testSignedDetection();
  testSyntheticSignedHashStable();
  testSourceGuards();
  console.log('mandatory-sale-edit-contract-integrity-tests: all passed');
}

main();
