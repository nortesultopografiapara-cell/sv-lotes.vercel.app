/**
 * Financeiro e Cobranças não varrem o banco inteiro quando não há empresa.
 * O super administrador escolhe a empresa no console master antes da leitura.
 */
export function financeModuleLoadDecision(input: {
  isSuperAdmin: boolean;
  tenantId: string | null;
}): { action: 'load' | 'stop'; message: string | null } {
  if (input.tenantId) return { action: 'load', message: null };
  if (input.isSuperAdmin) {
    return {
      action: 'stop',
      message: 'Selecione uma empresa no console master para carregar este módulo.',
    };
  }
  return { action: 'stop', message: null };
}
