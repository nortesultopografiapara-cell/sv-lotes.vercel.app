/**
 * Erros tipados da assinatura eletrônica de venda.
 */

export class SaleContractSignatureError extends Error {
  constructor(
    message: string,
    readonly step: 'validation' | 'db_save' | 'html' | 'storage' | 'in_progress' = 'validation',
  ) {
    super(message);
    this.name = 'SaleContractSignatureError';
  }
}

export const SALE_SIGNATURE_COMPLETION_IN_PROGRESS_CODE = 'SIGNATURE_COMPLETION_IN_PROGRESS';

export const SALE_SIGNATURE_COMPLETION_IN_PROGRESS_MESSAGE =
  'A conclusão desta assinatura já está em andamento. Aguarde alguns instantes.';

export function isSaleSignatureCompletionInProgress(err: unknown): boolean {
  return err instanceof SaleContractSignatureError && err.step === 'in_progress';
}

/** HTTP das rotas públicas: conclusão concorrente é conflito (409), não falha interna. */
export function saleSignatureErrorHttpStatus(err: unknown): number {
  if (isSaleSignatureCompletionInProgress(err)) return 409;
  return err instanceof SaleContractSignatureError && err.step === 'validation' ? 400 : 500;
}
