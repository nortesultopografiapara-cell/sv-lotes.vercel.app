import type { SupabaseClient } from '@supabase/supabase-js';
import { resolveChargePayer } from '@/lib/buyerLegalEntity';
import { assertC6BoletoPayer } from '@/lib/banking/c6/c6BoletoValidation';

function clean(value: unknown): string {
  return String(value ?? '').trim();
}

/** Monta o pagador com os mesmos campos do cadastro que `emitC6InstallmentBoleto` envia ao C6. */
export function c6PayerInputFromCustomer(customer: Record<string, unknown>) {
  const payer = resolveChargePayer(customer);
  return {
    name: payer.name,
    tax_id: payer.documentDigits,
    email: clean(customer.email).toLowerCase() || undefined,
    address: {
      street: clean(customer.address),
      number: clean(customer.address_number),
      city: clean(customer.city),
      state: clean(customer.state_uf || customer.state).toUpperCase(),
      zip_code: clean(customer.cep || customer.zip_code).replace(/\D/g, ''),
    },
  };
}

/**
 * Confere o cadastro dos pagadores antes de iniciar um lote C6.
 * Somente leitura: não cria reserva nem chama o banco. Lança `C6BoletoValidationError`
 * com a mesma mensagem que a emissão individual daria.
 */
export async function assertC6PayersReadyForInstallments(
  admin: SupabaseClient,
  companyId: string,
  installmentIds: string[],
): Promise<void> {
  if (installmentIds.length === 0) return;
  const { data: receipts, error: receiptsError } = await admin
    .from('finance_receipts')
    .select('id, customer_id')
    .in('id', installmentIds);
  if (receiptsError) throw new Error(receiptsError.message);
  const customerIds = [
    ...new Set((receipts || []).map((row) => clean(row.customer_id)).filter(Boolean)),
  ];
  if (customerIds.length === 0) return;
  const { data: customers, error: customersError } = await admin
    .from('customers')
    .select('id, company_id, name, cpf_cnpj, document, email, address, address_number, neighborhood, city, state, state_uf, cep, zip_code')
    .in('id', customerIds)
    .eq('company_id', companyId);
  if (customersError) throw new Error(customersError.message);
  for (const customer of customers || []) {
    assertC6BoletoPayer(c6PayerInputFromCustomer(customer as Record<string, unknown>));
  }
}
