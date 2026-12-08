/**
 * Prontidão comercial individual C6 sem ativar empresa.
 * npx tsx scripts/mandatory-c6-commercial-readiness-tests.ts
 */

import fs from 'node:fs';
import path from 'node:path';
import { C6_BOLEPIX_V2_COMMERCIAL_MODE } from '../lib/banking/c6/c6BolepixV2OpenApi';
import { assessC6CompanyCommercialReadiness } from '../lib/banking/c6/c6CommercialActivation';

function assert(cond: boolean, msg: string) {
  if (!cond) throw new Error(msg);
}

assert(C6_BOLEPIX_V2_COMMERCIAL_MODE === false, 'modo comercial permanece desligado');

const admin = {
  from(table: string) {
    if (table === 'bank_integrations') {
      return {
        select() {
          return {
            eq() {
              return {
                eq() {
                  return Promise.resolve({
                    data: [
                      {
                        id: 'int-1',
                        company_id: 'co-1',
                        provider: 'C6',
                        client_id: 'client-1',
                        status: 'ACTIVE',
                        metadata: {
                          c6: {
                            emission_enabled: false,
                            webhook_enabled: false,
                            settlement_enabled: false,
                            bolepix_activation_requested: true,
                          },
                        },
                      },
                    ],
                    error: null,
                  });
                },
              };
            },
          };
        },
      };
    }
    if (table === 'bank_integration_secrets' || table === 'company_financial_accounts') {
      return {
        select() {
          return {
            eq() {
              return {
                eq() {
                  return {
                    maybeSingle: () => Promise.resolve({ data: null, error: null }),
                    limit: () => Promise.resolve({ data: [], error: null }),
                  };
                },
              };
            },
          };
        },
      };
    }
    if (table === 'c6_bolepix_pix_keys') {
      return {
        select() {
          return {
            eq() {
              return {
                eq() {
                  return {
                    maybeSingle: () => Promise.resolve({ data: null, error: null }),
                  };
                },
              };
            },
          };
        },
      };
    }
    if (table === 'bank_webhook_events') {
      return {
        select() {
          return {
            eq() {
              return {
                eq() {
                  return {
                    order() {
                      return {
                        limit: () => Promise.resolve({ data: [], error: null }),
                      };
                    },
                  };
                },
              };
            },
          };
        },
      };
    }
    throw new Error(`unexpected table ${table}`);
  },
};

async function main() {
  const readiness = await assessC6CompanyCommercialReadiness(admin as never, 'co-1');
  assert(readiness.integrationId === 'int-1', 'integração identificada');
  assert(readiness.commercialModeCompiled === false, 'commercial mode off');
  assert(readiness.readyForIndividualActivationGate === false, 'não libera sem emissão/pix');
  assert(readiness.blockers.length > 0, 'blockers listados');
  assert(
    readiness.notes.some((n) => /COMMERCIAL_MODE=true/.test(n)),
    'nota explica o único publish necessário para modo multiempresa',
  );

  const src = fs.readFileSync(
    path.join(process.cwd(), 'lib/banking/c6/c6CommercialActivation.ts'),
    'utf8',
  );
  assert(!/f26f2331-1885-4ac6-8d0e-4131cc8a8014/.test(src), 'prontidão não hardcoda S.V Topografia');
  assert(!/aa35f316-d8bc-4efc-ba09-bebad1684782/.test(src), 'prontidão não hardcoda receipt 018');

  console.log('C6_COMMERCIAL_READINESS_OK');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
