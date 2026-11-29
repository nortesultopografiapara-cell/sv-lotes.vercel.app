# SEC.AUTH.07B.4 — propostas separadas, sem execução

Nada neste arquivo foi aplicado em Develop ou Production.

## Coluna `contracts.needs_regenerar`

A migration `supabase/migrations/20260608120000_sale_edit_contract_needs_regenerate.sql`
cria a coluna com `ADD COLUMN IF NOT EXISTS`. As funções SQL de troca de lote e
transferência já consultam `information_schema` antes de gravá-la. A lista de
contratos do super administrador sem empresa selecionada pedia a coluna direto
e o Develop respondeu que ela não existe.

A interface passou a não consultar contratos sem empresa. Quando há empresa, o
fallback já retira a coluna ausente e a regeneração continua disponível para
ambientes em que a coluna existe. A funcionalidade não foi removida.

### Leitura manual posterior

```sql
SELECT column_name, data_type, column_default, is_nullable
FROM information_schema.columns
WHERE table_schema = 'public'
  AND table_name = 'contracts'
  AND column_name = 'needs_regenerar';
```

Executar primeiro em Develop e, só com autorização, em Production. Não altera dados.

### Proposta de criação, se a leitura vier vazia

```sql
ALTER TABLE public.contracts
  ADD COLUMN IF NOT EXISTS needs_regenerar boolean NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS idx_contracts_needs_regenerar
  ON public.contracts (needs_regenerar)
  WHERE needs_regenerar = true;
```

Pré-verificação: a consulta de metadados acima. Impacto: contratos existentes
nascem com `needs_regenerar=false`, então nenhum PDF é regenerado sozinho.
Compatibilidade: o fallback da lista continua válido antes e depois. Recuperação:
`ALTER TABLE public.contracts DROP COLUMN IF EXISTS needs_regenerar;` somente se
a coluna tiver sido criada por esta proposta e nenhuma edição de venda tiver
dependurado dela. Pós-verificação: repetir a consulta de metadados e abrir a
lista de uma empresa de homologação.

## Empresas de homologação inativas

O workspace bloqueia quando `companies.status_operacional` está em
`Suspensa`, `Bloqueada`, `Inativa` ou `Inadimplente`. A sessão autenticada
exibiu `Inativa`. O inventário de criação registra `bloqueada`. As duas
grafias estão no conjunto bloqueado do layout ou do faturamento. A leitura
abaixo decide o valor atual antes de qualquer alteração. O faturamento SaaS
também fica desligado quando `active=false`.

Pré-verificação, sem executar agora:

```sql
SELECT id, status_operacional, active, is_test_company
FROM public.companies
WHERE id IN (
  'a1a1a1a1-a1a1-41a1-81a1-a1a1a1a1a1a1',
  'b2b2b2b2-b2b2-42b2-82b2-b2b2b2b2b2b2'
);
```

Proposta futura, só para os dois ids, depois dessa leitura:

```sql
UPDATE public.companies
SET status_operacional = 'Ativa'
WHERE id IN (
  'a1a1a1a1-a1a1-41a1-81a1-a1a1a1a1a1a1',
  'b2b2b2b2-b2b2-42b2-82b2-b2b2b2b2b2b2'
)
  AND is_test_company IS TRUE
  AND active IS FALSE
  AND status_operacional IN ('Inativa', 'Bloqueada', 'bloqueada');
```

`active` permanece `false`. `is_test_company` permanece `true`. Não criar
assinatura, fatura, cobrança SaaS, boleto ou Pix. A recuperação é voltar
`status_operacional` para `Inativa` nos mesmos dois ids.

## Auditoria financeira do incidente

Janela: 29/11/2026, 06:39:00 até 09:59:04, horário de Brasília.
Somente leitura, em autorização separada. Filtro de tempo em UTC:
`2026-11-29 09:39:00+00` até `2026-11-29 12:59:04+00`.

| Família | Fonte | Idempotência |
|---|---|---|
| Baixa ausente | eventos do provedor e `finance_receipts` | id do pagamento no provedor |
| Webhook | `bank_webhook_events` e eventos Asaas | id do evento |
| Inter pendente | ciclos `inter-sale-charges-resume` | id da cobrança Inter |
| Asaas divergente | situação remota e situação local | id da cobrança Asaas |
| Exportação | `process-company-exports` | id da exportação |
| Lembrete de parcela | registros de envio do cron | id da parcela e data do lembrete |
| Lembrete SaaS | registros de envio do cron | id da cobrança SaaS e data |

Não reprocessar, não baixar, não conciliar e não reenviar.
