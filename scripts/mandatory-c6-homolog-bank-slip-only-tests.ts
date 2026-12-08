/**
 * Homologação Bolepix V2 — modalidade BOLEPIX_PIX (simulado).
 * Mantém cobertura do corpo BANK_SLIP_ONLY (histórico) e do corpo com EVP.
 * npx tsx scripts/mandatory-c6-homolog-bank-slip-only-tests.ts
 */
import assert from 'node:assert/strict';
import {
  C6_BOLEPIX_V2_HOMOLOG_MODALITY,
  C6_BOLEPIX_V2_HOMOLOG_RECEIPT_PLACEHOLDER,
  C6_BOLEPIX_V2_URL,
  isC6BolepixV2ArchivedReceipt,
  isC6BolepixV2BlockedReference,
  isC6BolepixV2HomologBankSlipOnly,
  isC6BolepixV2LiveReceipt,
} from '../lib/banking/c6/c6BolepixV2OpenApi';
import { buildC6BolepixV2BankSlipOnlyBody, buildC6BolepixV2EmissionBody } from '../lib/banking/c6/c6BolepixV2Emission';
import { c6BolepixV2Endpoint } from '../lib/banking/c6/c6BolepixV2Issue';
import { planC6BolepixV2Request } from '../lib/banking/c6/c6BolepixV2Transport';

const COMPANY = 'f26f2331-1885-4ac6-8d0e-4131cc8a8014';
const INTEGRATION = 'b5cc1de3-172b-4926-a528-36cebc14db51';
const NOW = new Date('2026-12-08T15:00:00-03:00');

const payer = {
  name: 'Pagador Homologacao',
  taxId: '52998224725',
  address: 'Rua Homolog 10',
  neighborhood: 'Centro',
  city: 'Parauapebas',
  state: 'PA',
  zipCode: '68515000',
};

async function main() {
  assert.equal(C6_BOLEPIX_V2_HOMOLOG_MODALITY, 'BOLEPIX_PIX');
  assert.equal(isC6BolepixV2HomologBankSlipOnly(), false);
  assert.equal(C6_BOLEPIX_V2_HOMOLOG_RECEIPT_PLACEHOLDER, 'aa35f316-d8bc-4efc-ba09-bebad1684782');
  assert.equal(C6_BOLEPIX_V2_URL.PRODUCTION, 'https://baas-api.c6bank.info/v2/bank_slips');
  assert.equal(c6BolepixV2Endpoint('PRODUCTION'), C6_BOLEPIX_V2_URL.PRODUCTION);

  assert.equal(
    isC6BolepixV2ArchivedReceipt(COMPANY, '693281b1-4d61-4209-adcc-0b378968aed3'),
    true,
  );
  assert.equal(isC6BolepixV2BlockedReference('979ED9478CCAFCE5B66C4B3FAD'), true);
  assert.equal(isC6BolepixV2BlockedReference('20D87A0A8846E31CB72FF4D9FB'), true);
  assert.equal(
    isC6BolepixV2LiveReceipt(COMPANY, INTEGRATION, '693281b1-4d61-4209-adcc-0b378968aed3'),
    false,
  );
  assert.equal(
    isC6BolepixV2LiveReceipt(COMPANY, INTEGRATION, C6_BOLEPIX_V2_HOMOLOG_RECEIPT_PLACEHOLDER),
    true,
  );
  // Comercial: LiveReceipt sincrona nao isola companyId; o POST real valida a integracao da empresa.
  assert.equal(
    isC6BolepixV2LiveReceipt(COMPANY, INTEGRATION, '693281b1-4d61-4209-adcc-0b378968aed3'),
    false,
  );

  const withoutPix = buildC6BolepixV2BankSlipOnlyBody(
    {
      environment: 'PRODUCTION',
      externalReferenceId: 'A1B2C3D4E5F6G7H8I9J0K1L2M3',
      amount: 10,
      dueDate: '2026-12-18',
      description: 'Homologacao sem Pix',
      payer: { ...payer, email: 'SEVERINO@NORTESULTOPOGRAFIA.COM.BR' },
    },
    NOW,
  );
  const payment = withoutPix.payment_method as { pix?: unknown; bank_slip: { billing_scheme: string } };
  assert.equal(payment.pix, undefined);
  assert.equal(payment.bank_slip.billing_scheme, '15');
  assert.equal(withoutPix.amount, 10);
  assert.equal((withoutPix.payer as { email?: string }).email, 'severino@nortesultopografia.com.br');

  assert.throws(
    () =>
      buildC6BolepixV2EmissionBody(
        {
          environment: 'PRODUCTION',
          externalReferenceId: 'A1B2C3D4E5F6G7H8I9J0K1L2M3',
          amount: 5,
          dueDate: '2026-12-15',
          description: 'Bolepix sem EVP',
          payer,
        },
        NOW,
      ),
    /chave Pix|EVP/i,
    'Bolepix sem EVP não cai para boleto sem Pix',
  );

  const withPix = buildC6BolepixV2EmissionBody(
    {
      environment: 'PRODUCTION',
      externalReferenceId: 'A1B2C3D4E5F6G7H8I9J0K1L2M3',
      amount: 5,
      dueDate: '2026-12-15',
      description: 'Homologacao com Pix',
      payer,
      pixKey: '123e4567-e89b-12d3-a456-426614174000',
    },
    NOW,
  );
  const pixPayment = withPix.payment_method as { pix?: { type: string; key: string }; bank_slip: { billing_scheme: string } };
  assert.equal(pixPayment.pix?.type, 'EVP');
  assert.equal(pixPayment.pix?.key, '123e4567-e89b-12d3-a456-426614174000');
  assert.equal(pixPayment.bank_slip.billing_scheme, '15');
  assert.equal(withPix.amount, 5);

  const plan = planC6BolepixV2Request({
    companyId: COMPANY,
    integrationId: INTEGRATION,
    creds: { companyId: COMPANY, integrationId: INTEGRATION, environment: 'PRODUCTION' },
    operation: 'create',
    accessToken: 'token-teste',
    body: withoutPix,
  });
  assert.equal(plan.url, 'https://baas-api.c6bank.info/v2/bank_slips');
  assert.equal(plan.method, 'POST');
  assert.equal(plan.headers['partner-software-name'], 'SV LOTES');
  assert.ok(!JSON.stringify(plan.redactedBody).includes('"pix"'));

  const getPlan = planC6BolepixV2Request({
    companyId: COMPANY,
    integrationId: INTEGRATION,
    creds: { companyId: COMPANY, integrationId: INTEGRATION, environment: 'PRODUCTION' },
    operation: 'get',
    accessToken: 'token-teste',
    externalReferenceId: 'A1B2C3D4E5F6G7H8I9J0K1L2M3',
  });
  assert.equal(getPlan.url, 'https://baas-api.c6bank.info/v2/bank_slips/A1B2C3D4E5F6G7H8I9J0K1L2M3');

  console.log('C6_HOMOLOG_BANK_SLIP_ONLY_OK');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
