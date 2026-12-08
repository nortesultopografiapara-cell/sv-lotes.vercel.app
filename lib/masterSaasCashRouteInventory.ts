/**
 * Inventário das rotas do Caixa / Financeiro Master SaaS (Fase 06).
 * Fonte única para testes e plano WAF — não aplica exceções por si só.
 */

export type MasterSaasCashRouteSpec = {
  path: string;
  methods: Array<'GET' | 'POST' | 'PATCH'>;
  uiAction: string;
  sessionGate: true;
  /** Necessário para restabelecer Caixa SaaS completo após emissão. */
  wafExceptProposed: boolean;
  notes?: string;
};

export const MASTER_SAAS_CASH_ROUTE_INVENTORY: MasterSaasCashRouteSpec[] = [
  {
    path: '/api/master/saas-cash/sync-asaas',
    methods: ['POST'],
    uiAction: 'Sincronizar Asaas',
    sessionGate: true,
    wafExceptProposed: true,
    notes: 'Bloqueado SEC06C em Production (causa do Forbidden pós-emissão).',
  },
  {
    path: '/api/master/saas-cash/reprocess-paid',
    methods: ['POST'],
    uiAction: 'Reprocessar pagas',
    sessionGate: true,
    wafExceptProposed: true,
  },
  {
    path: '/api/master/saas-cash/manual-income',
    methods: ['POST', 'PATCH'],
    uiAction: 'Receita extraordinária',
    sessionGate: true,
    wafExceptProposed: true,
  },
  {
    path: '/api/master/saas-cash/start-at',
    methods: ['GET', 'POST'],
    uiAction: 'Definir marco financeiro (consulta/gravação)',
    sessionGate: true,
    wafExceptProposed: true,
    notes:
      'POST exige confirmation=ZERAR CAIXA no servidor. Não alterar o marco 23/07/2026 nesta fase.',
  },
  {
    path: '/api/master/saas-cash',
    methods: ['GET'],
    uiAction: 'Consulta API alternativa do caixa',
    sessionGate: true,
    wafExceptProposed: false,
    notes: 'UI Atualizar usa Supabase browser (loadSaasCashPanelView); API opcional.',
  },
  {
    path: '/api/master/saas-payments',
    methods: ['GET', 'POST'],
    uiAction: 'Registrar pagamento manual Master',
    sessionGate: true,
    wafExceptProposed: true,
    notes: 'Modal RegisterSaasPaymentModal; ainda sob SEC06C deny.',
  },
  {
    path: '/api/master/saas-charges',
    methods: ['GET', 'POST'],
    uiAction: 'Cobranças / geração',
    sessionGate: true,
    wafExceptProposed: false,
    notes: 'Já exceptado no WAF (Fase 05).',
  },
  {
    path: '/api/master/saas-integrations-status',
    methods: ['GET'],
    uiAction: 'Indicadores gateway',
    sessionGate: true,
    wafExceptProposed: false,
    notes: 'Já exceptado no WAF (Fase 05).',
  },
  {
    path: '/api/master/saas-invoices',
    methods: ['GET', 'POST'],
    uiAction: 'Faturas / geração mensal',
    sessionGate: true,
    wafExceptProposed: false,
    notes: 'Já exceptado no WAF (Fase 05).',
  },
  {
    path: '/api/payments/webhook',
    methods: ['POST', 'GET'],
    uiAction: 'Webhook Asaas plataforma (mensalidades)',
    sessionGate: false,
    wafExceptProposed: false,
    notes: 'Rota pública autenticada por ASAAS_WEBHOOK_TOKEN; fora do deny /api/master.',
  },
];

export function proposedWafExceptionsForCaixaSaas(): string[] {
  return MASTER_SAAS_CASH_ROUTE_INVENTORY.filter((r) => r.wafExceptProposed).map((r) => r.path);
}

/** Funcionalidades UI que NÃO dependem de API Master (não precisam de except WAF). */
export const MASTER_SAAS_CASH_CLIENT_ONLY_FEATURES = [
  'Atualizar (loadSaasCashPanelView via Supabase)',
  'Filtros período/empresa/tipo',
  'Indicadores resultado/entradas/despesas/transferências',
  'Exportar Excel (client)',
  'Exportar PDF (client)',
  'Banner do marco financeiro (leitura Supabase)',
] as const;
