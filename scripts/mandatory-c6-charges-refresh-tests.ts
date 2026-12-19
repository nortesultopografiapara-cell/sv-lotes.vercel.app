/**
 * Atualização de cobranças C6 na Central e no GIS.
 * npx tsx scripts/mandatory-c6-charges-refresh-tests.ts
 */
import fs from 'node:fs';
import path from 'node:path';

function assert(condition: boolean, message: string) {
  if (!condition) throw new Error(message);
}

const root = path.resolve(__dirname, '..');
const read = (file: string) => fs.readFileSync(path.join(root, file), 'utf8');

const page = read('components/charges/ChargesPageClient.tsx');
const sale = read('components/sales/SaleChargesPanel.tsx');
const route = read('app/api/banking/c6/charges/route.ts');
const cron = read('app/api/cron/c6-allowlist-settlement-sweep/route.ts');
const commercial = read('lib/banking/c6/c6CommercialSettlementSweep.ts');

assert(page.includes('refreshC6IssuedCharges'), 'Central tem refresh C6');
assert(page.includes("purpose=recover"), 'Central usa recover para conciliar C6');
assert(page.includes('c6Ids'), 'Central identifica cobranças C6 na lista');
assert(
  !/asaasIds\.length === 0 && interIds\.length === 0\) \{\s*showToast\('Nenhuma cobrança gerada na lista atual/.test(
    page.replace(/\n/g, ' '),
  ) || page.includes('c6Ids.length === 0'),
  'toast de lista vazia exige ausência também de C6',
);
assert(page.includes('Nenhuma cobrança gerada na lista atual.'), 'mensagem permanece para lista realmente vazia');
assert(sale.includes("purpose=recover"), 'aba Cobranças da venda usa recover');
assert(sale.includes('liquidadas ${recovered}'), 'aba reporta liquidadas');
assert(route.includes("purpose === 'recover'"), 'rota C6 expõe recover');
assert(route.includes("settlementSource: 'sweep'"), 'recover usa origem sweep');
assert(commercial.includes('listC6CommercialPendingReceipts'), 'sweep comercial lista pendentes');
assert(commercial.includes('settlement_enabled'), 'sweep comercial exige settlement_enabled');
assert(cron.includes('runC6CommercialSettlementSweep'), 'cron executa sweep comercial');
assert(cron.includes('commercial:'), 'cron devolve bloco commercial');

console.log('C6_CHARGES_REFRESH_OK');
