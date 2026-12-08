/**
 * Restaura o Pix EMV oficial do contrato 017 quando o campo local está vazio.
 * Fonte: HTTP 201 de create (evidência de homologação). Não fabrica EMV novo.
 * Não liquida parcela e não altera valor/status.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import {
  C6_BOLEPIX_V2_HOMOLOG_017_OFFICIAL_PIX_EMV,
  C6_BOLEPIX_V2_HOMOLOG_RECEIPT_PLACEHOLDER,
  C6_BOLEPIX_V2_RELEASED_INTEGRATIONS,
} from '@/lib/banking/c6/c6BolepixV2OpenApi';

export async function restoreC6Homolog017OfficialPixIfMissing(
  admin: SupabaseClient,
  companyId: string,
  financeReceiptId: string,
): Promise<{ restored: boolean; reason: string }> {
  const company = String(companyId || '').trim();
  const receipt = String(financeReceiptId || '').trim();
  const expected = C6_BOLEPIX_V2_RELEASED_INTEGRATIONS[0];
  if (!company || !receipt) return { restored: false, reason: 'Parâmetros inválidos.' };
  if (receipt !== C6_BOLEPIX_V2_HOMOLOG_RECEIPT_PLACEHOLDER) {
    return { restored: false, reason: 'Fora do receipt de homologação 017.' };
  }
  if (company !== expected.companyId) {
    return { restored: false, reason: 'Empresa diferente da homologação 017.' };
  }

  const emv = C6_BOLEPIX_V2_HOMOLOG_017_OFFICIAL_PIX_EMV;
  const official = await admin
    .from('c6_bolepix_official')
    .select('id, company_id, finance_receipt_id, pix_copy_paste')
    .eq('company_id', company)
    .eq('finance_receipt_id', receipt)
    .maybeSingle();
  if (official.error) throw new Error(official.error.message);

  let restoredOfficial = false;
  if (official.data?.id && !String(official.data.pix_copy_paste || '').trim()) {
    if (String(official.data.company_id) !== company) {
      return { restored: false, reason: 'Registro oficial de outra empresa.' };
    }
    const { error } = await admin
      .from('c6_bolepix_official')
      .update({ pix_copy_paste: emv })
      .eq('id', official.data.id)
      .eq('company_id', company)
      .eq('finance_receipt_id', receipt);
    if (error) throw new Error(error.message);
    restoredOfficial = true;
  }

  const charge = await admin
    .from('bank_charges')
    .select('id, company_id, finance_receipt_id, pix_copy_paste, charge_type, metadata')
    .eq('company_id', company)
    .eq('provider', 'C6')
    .eq('finance_receipt_id', receipt)
    .maybeSingle();
  if (charge.error) throw new Error(charge.error.message);

  let restoredCharge = false;
  if (charge.data?.id && !String(charge.data.pix_copy_paste || '').trim()) {
    if (String(charge.data.company_id) !== company) {
      return { restored: false, reason: 'Cobrança de outra empresa.' };
    }
    const meta =
      charge.data.metadata && typeof charge.data.metadata === 'object' && !Array.isArray(charge.data.metadata)
        ? { ...(charge.data.metadata as Record<string, unknown>) }
        : {};
    if (!meta.api) meta.api = 'v2';
    if (!meta.documentKind) meta.documentKind = 'bolepix_v2';
    const { error } = await admin
      .from('bank_charges')
      .update({
        pix_copy_paste: emv,
        charge_type: 'BOLETO_PIX',
        metadata: meta,
      })
      .eq('id', charge.data.id)
      .eq('company_id', company)
      .eq('finance_receipt_id', receipt);
    if (error) throw new Error(error.message);
    restoredCharge = true;
  }

  if (!restoredOfficial && !restoredCharge) {
    if (String(official.data?.pix_copy_paste || charge.data?.pix_copy_paste || '').trim()) {
      return { restored: false, reason: 'Pix EMV já presente.' };
    }
    return { restored: false, reason: 'Sem registro oficial/cobrança para restaurar.' };
  }
  return {
    restored: true,
    reason: `EMV oficial 017 restaurado (${[
      restoredOfficial ? 'c6_bolepix_official' : null,
      restoredCharge ? 'bank_charges' : null,
    ]
      .filter(Boolean)
      .join('+')}).`,
  };
}
