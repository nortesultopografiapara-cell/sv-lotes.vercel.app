/**
 * HTML do Termo Aditivo de Alteração de Vencimentos.
 * Apenas formata o plano já aprovado; não calcula valores.
 * O HTML é congelado no aditivo (hash SHA-256) e nunca reconstruído.
 */

import { formatCurrencyBRL } from '@/lib/currencyBrl';
import { formatCpfCnpj } from '@/lib/inputMasks';
import type { DueDateAmendmentPlan } from '@/lib/saleDueDateAmendment/types';
import { DUE_DATE_AMENDMENT_TITLE } from '@/lib/saleDueDateAmendment/types';

export type DueDateAmendmentDocumentParty = {
  role: string;
  roleLabel: string;
  name: string;
  document: string;
};

export type DueDateAmendmentDocumentData = {
  documentNumber: string;
  issuedAt: string;
  contractNumber: string;
  contractSignedAt: string | null;
  company: {
    name: string;
    razaoSocial: string;
    cnpj: string;
    address: string;
    city: string;
    state: string;
    email: string;
    phone: string;
    logoDataUrl: string | null;
  };
  projectName: string;
  quadra: string;
  lote: string;
  parties: DueDateAmendmentDocumentParty[];
  reason: string;
  plan: DueDateAmendmentPlan;
};

function esc(value?: string | null): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function money(value: number | null | undefined): string {
  return formatCurrencyBRL(Number(value) || 0) || 'R$ 0,00';
}

export function formatIsoDateBr(iso: string | null | undefined): string {
  const raw = String(iso || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return '—';
  const [y, m, d] = raw.split('-');
  return `${d}/${m}/${y}`;
}

function known(value: string | null | undefined): string {
  const v = String(value || '').trim();
  return v && v !== 'Não informado' ? v : '';
}

function companyHeader(data: DueDateAmendmentDocumentData): string {
  const c = data.company;
  const lines = [
    known(c.razaoSocial) || known(c.name),
    known(c.cnpj) ? `CNPJ ${formatCpfCnpj(c.cnpj)}` : '',
    [known(c.address), [known(c.city), known(c.state)].filter(Boolean).join(' - ')]
      .filter(Boolean)
      .join(', '),
    [known(c.phone), known(c.email)].filter(Boolean).join(' · '),
  ].filter(Boolean);
  const logo = c.logoDataUrl
    ? `<img class="logo" src="${esc(c.logoDataUrl)}" alt="${esc(c.name)}" />`
    : '';
  return `<div class="company">
  ${logo}
  <div class="company-id">${lines.map((l, i) => (i === 0 ? `<strong>${esc(l)}</strong>` : `<span>${esc(l)}</span>`)).join('<br/>')}</div>
</div>`;
}

function partiesBlock(parties: DueDateAmendmentDocumentParty[]): string {
  return parties
    .map(
      (p) =>
        `<p><strong>${esc(p.roleLabel)}:</strong> ${esc(p.name)}${
          p.document ? ` — ${p.document.replace(/\D/g, '').length > 11 ? 'CNPJ' : 'CPF'} ${esc(formatCpfCnpj(p.document))}` : ''
        }</p>`,
    )
    .join('\n');
}

function preservedLabel(kind: string, n: number): string {
  if (kind === 'ENTRY') return 'Entrada';
  if (kind === 'SIGNAL') return `Sinal ${n}`;
  return `Parcela ${n}`;
}

function preservedTable(plan: DueDateAmendmentPlan): string {
  if (plan.preserved.length === 0) {
    return '<p>Não há entrada ou sinal registrado separadamente nesta venda.</p>';
  }
  const rows = plan.preserved
    .map(
      (p) =>
        `<tr><td>${esc(preservedLabel(p.kind, p.installment_number))}</td><td>${esc(formatIsoDateBr(p.due_date))}</td><td>${p.paid ? 'Paga' : 'Pendente'}</td><td>${money(p.amount)}</td></tr>`,
    )
    .join('');
  return `<table class="grid">
  <thead><tr><th>Item</th><th>Vencimento</th><th>Situação</th><th>Valor</th></tr></thead>
  <tbody>${rows}</tbody>
</table>`;
}

function scheduleTable(plan: DueDateAmendmentPlan): string {
  const rows = plan.updates
    .map(
      (u) =>
        `<tr><td>${u.installment_number}/${plan.updates[plan.updates.length - 1].installment_number}</td><td>${esc(formatIsoDateBr(u.old_due_date))}</td><td><strong>${esc(formatIsoDateBr(u.new_due_date))}</strong></td><td>${money(u.amount)}</td></tr>`,
    )
    .join('');
  return `<table class="grid schedule">
  <thead><tr><th>Parcela</th><th>Vencimento anterior</th><th>Novo vencimento</th><th>Valor</th></tr></thead>
  <tbody>${rows}</tbody>
</table>`;
}

export function buildDueDateAmendmentHtml(data: DueDateAmendmentDocumentData): string {
  const { plan } = data;
  const residual =
    plan.residualLastAmount != null
      ? ` A última parcela mantém o valor residual de <strong>${money(plan.residualLastAmount)}</strong>, com a mesma identificação.`
      : '';
  const entryText =
    plan.totals.entryAmount > 0
      ? `Entrada de <strong>${money(plan.totals.entryAmount)}</strong> (${plan.totals.entryPaid ? 'já paga' : 'pendente'}), mantida sem alteração.`
      : 'Não há entrada registrada separadamente.';
  const signedAt = data.contractSignedAt ? `, assinado em ${esc(formatIsoDateBr(data.contractSignedAt))}` : '';

  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8" />
  <title>${esc(DUE_DATE_AMENDMENT_TITLE)} ${esc(data.documentNumber)}</title>
  <style>
    body { font-family: "Times New Roman", Times, serif; color: #111; font-size: 12pt; line-height: 1.45; margin: 0; }
    .term-wrap { max-width: 820px; margin: 0 auto; padding: 16px 28px 40px; }
    .company { display: flex; align-items: center; gap: 16px; border-bottom: 2px solid #1e293b; padding-bottom: 10px; margin-bottom: 14px; }
    .company .logo { max-height: 64px; max-width: 180px; object-fit: contain; }
    .company-id { font-size: 10pt; line-height: 1.35; }
    h1 { font-size: 14pt; text-align: center; letter-spacing: .03em; margin: 6px 0 14px; text-transform: uppercase; }
    h2 { font-size: 11.5pt; margin: 16px 0 6px; text-transform: uppercase; }
    p { margin: 0 0 8px; text-align: justify; }
    .term-meta { font-size: 10.5pt; margin-bottom: 12px; border: 1px solid #94a3b8; padding: 8px 12px; }
    .term-meta p { margin: 0 0 3px; }
    table.grid { width: 100%; border-collapse: collapse; margin: 8px 0 12px; font-size: 10pt; }
    table.grid th { background: #1e293b; color: #fff; text-align: left; padding: 5px 8px; }
    table.grid td { border: 1px solid #94a3b8; padding: 4px 8px; }
    table.grid td:last-child { text-align: right; white-space: nowrap; }
    table.grid tr { page-break-inside: avoid; }
    table.summary td:first-child { width: 60%; }
    .signs { display: grid; grid-template-columns: 1fr 1fr; gap: 28px 24px; margin-top: 32px; page-break-inside: avoid; }
    .sign-line { border-top: 1px solid #111; margin-top: 38px; padding-top: 5px; font-size: 10pt; text-align: center; }
  </style>
</head>
<body>
  <div class="term-wrap">
    ${companyHeader(data)}
    <h1>${esc(DUE_DATE_AMENDMENT_TITLE)}</h1>
    <div class="term-meta">
      <p><strong>Aditivo nº:</strong> ${esc(data.documentNumber)}</p>
      <p><strong>Contrato original:</strong> ${esc(data.contractNumber || '—')}${signedAt}</p>
      <p><strong>Data de emissão:</strong> ${esc(formatIsoDateBr(data.issuedAt))}</p>
      <p><strong>Empreendimento:</strong> ${esc(data.projectName || '—')}</p>
      <p><strong>Unidade:</strong> Quadra ${esc(data.quadra || '—')} · Lote ${esc(data.lote || '—')}</p>
    </div>

    <h2>1. Partes</h2>
    ${partiesBlock(data.parties)}

    <h2>2. Considerandos</h2>
    <p>Considerando que as partes celebraram o contrato nº ${esc(data.contractNumber || '—')}${signedAt}, referente à unidade acima identificada, que permanece válido e vigente;</p>
    <p>Considerando a justificativa apresentada para a alteração das datas de vencimento: “${esc(data.reason)}”;</p>
    <p>Resolvem as partes celebrar o presente Termo Aditivo, que se regerá pelas cláusulas seguintes.</p>

    <h2>3. Objeto</h2>
    <p>O presente aditivo tem por objeto exclusivo a alteração das datas de vencimento das <strong>${plan.installmentsCount}</strong> parcelas do saldo do preço. A primeira parcela passa de <strong>${esc(formatIsoDateBr(plan.oldFirstDueDate))}</strong> para <strong>${esc(formatIsoDateBr(plan.newFirstDueDate))}</strong> e a última, de <strong>${esc(formatIsoDateBr(plan.oldLastDueDate))}</strong> para <strong>${esc(formatIsoDateBr(plan.newLastDueDate))}</strong>, mantida a periodicidade mensal.</p>
    <p>Permanecem inalterados o preço, a quantidade de parcelas, o valor de cada parcela, a forma de reajuste e os encargos contratuais.${residual}</p>

    <h2>4. Condições financeiras</h2>
    <table class="grid summary">
      <tbody>
        <tr><td>Valor da venda</td><td>${money(plan.totals.saleValue)}</td></tr>
        <tr><td>Entrada / sinal preservados</td><td>${money(plan.totals.preservedAmount)}</td></tr>
        <tr><td>Saldo a pagar nas parcelas reprogramadas</td><td>${money(plan.totals.balanceDue)}</td></tr>
        <tr><td>Quantidade de parcelas</td><td>${plan.installmentsCount}</td></tr>
        <tr><td>Valor da parcela</td><td>${money(plan.installmentAmount)}</td></tr>
      </tbody>
    </table>
    <p>${entryText}</p>

    <h2>5. Entrada e sinal</h2>
    <p>A entrada e o sinal permanecem com as mesmas datas, valores e situação de pagamento já registrados:</p>
    ${preservedTable(plan)}

    <h2>6. Cronograma anterior e novo cronograma</h2>
    ${scheduleTable(plan)}

    <h2>7. Eficácia</h2>
    <p>O novo cronograma passa a vigorar depois da assinatura eletrônica deste aditivo por todas as partes e do seu registro no sistema de gestão da vendedora. Até esse registro, prevalece o cronograma anterior. Este aditivo não implica novação, quitação, perdão de dívida ou renúncia de direitos.</p>

    <h2>8. Ratificação</h2>
    <p>Ficam ratificadas todas as demais cláusulas e condições do contrato original nº ${esc(data.contractNumber || '—')}, que permanecem inalteradas e em pleno vigor, integrando este aditivo o referido contrato para todos os fins.</p>

    <h2>9. Assinatura eletrônica</h2>
    <p>As partes reconhecem a validade da assinatura eletrônica deste instrumento, com registro de data, hora, IP e identificação de cada signatário. O certificado de assinatura e o endereço de validação pública acompanham a via assinada.</p>

    <div class="signs">
      ${data.parties
        .map((p) => `<div class="sign-line">${esc(p.name)}<br/>${esc(p.roleLabel)}</div>`)
        .join('\n      ')}
    </div>
  </div>
</body>
</html>`;
}
