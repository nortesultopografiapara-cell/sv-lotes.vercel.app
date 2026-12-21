/**
 * Assinatura interna (painel, com reautenticação do administrador principal)
 * de vendedor ou interveniente no aditivo de vencimentos.
 * Nunca grava no contrato original: só marca a party do processo do aditivo.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { onlyDigits } from '@/lib/inputMasks';
import { buildSignatureHashPayload, computeSignatureHash } from '@/lib/saasContractSignaturePdf';
import { SaleContractSignatureError } from '@/lib/saleContractSignatureErrors';
import {
  assertVendorCanSignWithParties,
  markIntervenientPartySigned,
  markVendorPartySigned,
  syncAggregateSignatureStatus,
} from '@/lib/saleContractSignaturePartyFlow';
import type { ContractSignatureRow } from '@/lib/saleContractSignatureService';
import { logSignatureEvent } from '@/lib/signatureEventService';
import { assertOriginalContractAllowsElectronicSignature } from '@/lib/termination-documents/signatureGate';

export async function signDueDateAmendmentAsInternalParty(
  admin: SupabaseClient,
  signatureRow: ContractSignatureRow,
  input: {
    vendorEmail?: string | null;
    vendorDocument?: string | null;
    partyId?: string | null;
    ipAddress?: string | null;
    userAgent?: string | null;
  },
): Promise<{ signature: ContractSignatureRow; pdfSignedUrl: string | null }> {
  const { data: contract } = await admin
    .from('contracts')
    .select('id, contract_number, status')
    .eq('id', signatureRow.contract_id)
    .maybeSingle();
  if (!contract) throw new SaleContractSignatureError('Contrato não encontrado.');
  await assertOriginalContractAllowsElectronicSignature(
    admin,
    signatureRow,
    String((contract as { status?: string }).status || '').toLowerCase(),
  );

  const parties = await assertVendorCanSignWithParties(admin, signatureRow);
  if (parties.length === 0) {
    throw new SaleContractSignatureError('Participantes do aditivo não encontrados.');
  }
  const partyId = String(input.partyId || '').trim();
  const target = parties.find((p) => p.id === partyId);
  const role = String(target?.role || '').toUpperCase();
  if (!target || (role !== 'VENDOR' && role !== 'INTERVENIENT')) {
    throw new SaleContractSignatureError('Selecione o participante interno que vai assinar o aditivo.');
  }
  if (String(target.status).toUpperCase() === 'SIGNED') {
    throw new SaleContractSignatureError('Este participante já assinou o aditivo.');
  }
  if (target.signature_url) {
    throw new SaleContractSignatureError(
      'Este participante assina pelo link individual enviado a ele, não pelo painel.',
    );
  }

  const registeredDoc = onlyDigits(String(target.signer_cpf || ''));
  const informedDoc = onlyDigits(String(input.vendorDocument || ''));
  if (informedDoc && registeredDoc && informedDoc !== registeredDoc) {
    throw new SaleContractSignatureError('O documento informado não corresponde ao signatário do aditivo.');
  }
  const signerName = String(target.signer_name || '').trim();
  if (!signerName || !registeredDoc) {
    throw new SaleContractSignatureError('Signatário do aditivo sem nome ou documento registrado.');
  }

  const signedAt = new Date().toISOString();
  const hash = await computeSignatureHash(
    buildSignatureHashPayload({
      contractId: String(signatureRow.contract_id),
      contractNumber: String((contract as { contract_number?: string }).contract_number || ''),
      signerName,
      signerDocument: registeredDoc,
      signerEmail: String(input.vendorEmail || target.signer_email || '').trim(),
      signedAt,
      ipAddress: input.ipAddress || '',
      party: 'PROVIDER',
    }),
  );

  if (role === 'INTERVENIENT') {
    const data = (target.signature_data || {}) as Record<string, unknown>;
    await markIntervenientPartySigned(admin, parties, {
      companyName: String(data.company_name || signerName),
      companyCnpj: String(data.company_cnpj || registeredDoc),
      representativeName: String(data.representative_name || ''),
      representativeCpf: String(data.representative_cpf || ''),
      representativeEmail: String(input.vendorEmail || '').trim() || null,
      ipAddress: input.ipAddress,
      userAgent: input.userAgent,
      signatureHash: hash,
      signedAt,
      partyId: target.id,
    });
  } else {
    await markVendorPartySigned(admin, parties, {
      vendorName: signerName,
      vendorDocument: registeredDoc,
      vendorEmail: String(input.vendorEmail || target.signer_email || '').trim(),
      ipAddress: input.ipAddress,
      userAgent: input.userAgent,
      signatureHash: hash,
      signedAt,
      partyId: target.id,
    });
  }

  const synced = await syncAggregateSignatureStatus(admin, signatureRow);
  await logSignatureEvent(admin, {
    signatureToken: signatureRow.signature_token,
    signatureSource: 'SALE',
    signatureRecordId: signatureRow.id,
    eventType: 'VENDOR_SIGNED',
    personName: signerName,
    eventDescription: `Participante ${role} assinou o termo aditivo de vencimentos pelo painel, com autorização do administrador principal.`,
    occurredAt: signedAt,
    metadata: { role, partyId: target.id },
  });

  const signature = synced.signature as ContractSignatureRow;
  if (synced.aggregate === 'SIGNED') {
    await logSignatureEvent(admin, {
      signatureToken: signatureRow.signature_token,
      signatureSource: 'SALE',
      signatureRecordId: signatureRow.id,
      eventType: 'SIGNATURE_COMPLETED',
      personName: signerName,
      eventDescription: 'Todas as assinaturas do termo aditivo foram concluídas.',
      occurredAt: signedAt,
    });
    const { finalizeSignedDueDateAmendment } = await import('@/lib/saleDueDateAmendment/service');
    await finalizeSignedDueDateAmendment(admin, signature.id);
  }
  return { signature, pdfSignedUrl: null };
}
