/**
 * Compartilhamento do carnê C6. Não emite cobrança e não chama o banco.
 * O texto distingue carnê SV LOTES do PDF oficial do aplicativo C6.
 */

import type { CompanyAsaasChargeResponse } from '@/lib/finance/companyAsaasChargeTypes';
import type { SaleChargesSummary } from '@/lib/finance/saleChargesShared';
import { buildWhatsAppUrl } from '@/lib/whatsapp/clickToChat';

export function buildC6CarneWhatsAppMessage(input: {
  summary: SaleChargesSummary;
  charges: CompanyAsaasChargeResponse[];
  incomplete?: boolean;
}): string {
  const lines = [
    'Carnê C6 gerado pelo SV LOTES (não é o PDF oficial do aplicativo C6).',
    `Contrato: ${input.summary.contractNumber || '—'}`,
    `Empreendimento: ${input.summary.projectName || '—'}`,
    `Lote: ${input.summary.lotLabel || '—'}`,
    `Pagador: ${input.summary.customerName || '—'}`,
  ];
  if (input.incomplete) {
    lines.push('Atenção: carnê incompleto — só parcelas já emitidas pelo C6.');
  }
  for (const charge of input.charges) {
    const paid = String(charge.status || '').toUpperCase() === 'PAID';
    const parcel = charge.nossoNumero
      ? `Parcela / Nosso número ${charge.nossoNumero}`
      : `Parcela ${charge.installmentId.slice(0, 8)}`;
    lines.push('');
    lines.push(parcel);
    if (paid) lines.push('Situação: PAGA (sem QR/Pix ativo para pagamento).');
    lines.push(`Vencimento: ${charge.dueDate || '—'}`);
    lines.push(`Valor: R$ ${Number(charge.value || 0).toFixed(2).replace('.', ',')}`);
    if (charge.bankSlipIdentification) {
      lines.push(`Linha digitável: ${charge.bankSlipIdentification}`);
    }
    // Não reenviar EMV de cobrança já liquidada.
    if (!paid && charge.pixCopyPaste) {
      lines.push(`Pix Copia e Cola (EMV oficial): ${charge.pixCopyPaste}`);
    }
  }
  lines.push('');
  lines.push('Baixe o carnê PDF no SV LOTES para impressão (3 boletos por página A4).');
  return lines.join('\n');
}

export function buildC6CarneWhatsAppShareUrl(input: {
  phone: string;
  summary: SaleChargesSummary;
  charges: CompanyAsaasChargeResponse[];
  incomplete?: boolean;
}): { ok: true; url: string; message: string } | { ok: false; error: string } {
  const message = buildC6CarneWhatsAppMessage(input);
  const url = buildWhatsAppUrl(input.phone, message, 'desktop');
  if (!url) return { ok: false, error: 'Telefone WhatsApp inválido.' };
  return { ok: true, url, message };
}
