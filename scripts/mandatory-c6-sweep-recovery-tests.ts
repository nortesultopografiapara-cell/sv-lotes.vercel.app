/**
 * Sweep de recuperação C6: planejado, desligado, idempotente com webhook.
 * npx tsx scripts/mandatory-c6-sweep-recovery-tests.ts
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  C6_BOLEPIX_V2_ALLOWLIST_SWEEP_ENABLED,
  C6_BOLEPIX_V2_BLOCK_QUERY_SETTLEMENT,
  C6_BOLEPIX_V2_HOMOLOG_RECEIPT_PLACEHOLDER,
  C6_BOLEPIX_V2_SWEEP_INTERVAL_MINUTES,
} from '../lib/banking/c6/c6BolepixV2OpenApi';
import {
  planC6AllowlistSettlementSweep,
  planC6SingleReceiptRecovery,
} from '../lib/banking/c6/c6AllowlistSettlementSweep';

function assert(cond: boolean, msg: string) {
  if (!cond) throw new Error(msg);
}

assert(C6_BOLEPIX_V2_BLOCK_QUERY_SETTLEMENT === true, 'consulta GET não liquida');
assert(C6_BOLEPIX_V2_ALLOWLIST_SWEEP_ENABLED === true, 'sweep allowlist periódico habilitado');
assert(C6_BOLEPIX_V2_SWEEP_INTERVAL_MINUTES === 5, 'intervalo-alvo 5 minutos');

const plan = planC6AllowlistSettlementSweep({ settle: true });
assert(plan.enabled === true, 'plano reporta sweep ligado');
assert(
  plan.receipts.some((row) => row.receiptId === C6_BOLEPIX_V2_HOMOLOG_RECEIPT_PLACEHOLDER),
  'plano lista o recebível 018 da allowlist',
);

const recovery = planC6SingleReceiptRecovery(C6_BOLEPIX_V2_HOMOLOG_RECEIPT_PLACEHOLDER);
assert(recovery.authorizedInAllowlist === true, '018 está na allowlist');
assert(recovery.sweepEnabled === true, 'sweep periódico ligado para allowlist');
assert(recovery.oneShotExecutable === true, 'one-shot allowlist disponível sem flag periódico');
assert(recovery.blockers.length === 0, '018 sem blockers de allowlist');
assert(recovery.operation.includes("settlementSource=sweep"), 'usa origem sweep');

const foreign = planC6SingleReceiptRecovery('5b3c6f69-db38-4d97-95b4-fecf102a2036');
assert(foreign.authorizedInAllowlist === false, '016 fora da allowlist de recuperação');
assert(foreign.oneShotExecutable === false, '016 não executa one-shot');
assert(foreign.blockers.length > 0, '016 com blockers');

const root = process.cwd();
const installment = fs.readFileSync(
  path.join(root, 'lib/banking/c6/c6InstallmentCharge.ts'),
  'utf8',
);
assert(
  installment.includes("settlementSource === 'webhook'") &&
    installment.includes("settlementSource === 'sweep'"),
  'webhook e sweep autorizados; query bloqueada',
);

const webhookRoute = fs.readFileSync(
  path.join(root, 'app/api/banking/c6/webhook/[receiptToken]/route.ts'),
  'utf8',
);
assert(webhookRoute.includes("settlementSource: 'webhook'"), 'receptor marca origem webhook');

const sweepLib = fs.readFileSync(
  path.join(root, 'lib/banking/c6/c6AllowlistSettlementSweep.ts'),
  'utf8',
);
assert(sweepLib.includes("settlementSource: 'sweep'"), 'sweep marca origem sweep');

const cron = fs.readFileSync(
  path.join(root, 'app/api/cron/c6-allowlist-settlement-sweep/route.ts'),
  'utf8',
);
assert(cron.includes('C6_BOLEPIX_V2_ALLOWLIST_SWEEP_ENABLED'), 'cron respeita flag');
assert(cron.includes('skipped: true'), 'cron responde skipped quando desligado');
assert(cron.includes('oneShotReceiptId'), 'cron aceita recuperação pontual allowlist');
assert(cron.includes('runC6SingleReceiptRecovery'), 'cron chama recuperação pontual');

const vercel = fs.readFileSync(path.join(root, 'vercel.json'), 'utf8');
assert(vercel.includes('c6-allowlist-settlement-sweep') && vercel.includes('*/5 * * * *'), 'cron C6 cadastrado a cada 5 minutos');

const charges = fs.readFileSync(
  path.join(root, 'app/api/banking/c6/charges/route.ts'),
  'utf8',
);
assert(charges.includes("purpose === 'settle'"), 'GET só liquida com purpose=settle explícito');

console.log('C6_SWEEP_RECOVERY_OK');


