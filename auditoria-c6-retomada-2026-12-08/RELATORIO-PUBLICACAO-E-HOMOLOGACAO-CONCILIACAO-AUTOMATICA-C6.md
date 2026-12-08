# Relatório — publicação controlada e homologação da conciliação automática C6

**Data:** 08/12/2026  
**Worktree:** `sv-lotes-hotfix-master-saas-asaas-finance`  
**Branch:** `hotfix/master-saas-asaas-finance`  
**Documento-base:** `RELATORIO-CONSOLIDACAO-DEFINITIVA-C6-MULTIEMPRESA.md`

---

## 1. SHA e deployment efetivamente publicados

| Item | Valor |
|---|---|
| Rollback (Production anterior) | SHA `b48fd5b4` · Deployment `dpl_HyLpu6tbRshpa5tqNk2pHjwjtipx` |
| Publicação consolidação | SHA `fb5e1f5f742046c8722f8f780a2a84c113708c5a` · Deployment `dpl_6xXAwSuiY4oFEctgL1goWGeqNsyF` |
| Publicação endpoint recuperação | SHA `b8e49fe763edee3d3d69aa6384cb372ee63a5fe2` · Deployment **`dpl_BP5zmvkSsdLKRHNxNBESYRDzgPhG`** |
| Estado | **Ready** · target `production` |
| Domínio oficial | `https://www.svlotes.com.br` → host `sv-lotes-vercel-il8rjb2gm.vercel.app` |
| `/api/build-info` | `vercelEnv=production`, `vercelUrl=sv-lotes-vercel-il8rjb2gm.vercel.app` (`gitSha` continua `unknown` no build) |

### Flags publicadas (confirmadas)

| Flag | Valor |
|---|---|
| `C6_BOLEPIX_V2_COMMERCIAL_MODE` | `false` |
| `C6_BOLEPIX_V2_ALLOWLIST_SWEEP_ENABLED` | `false` |
| `C6_BOLEPIX_V2_BLOCK_QUERY_SETTLEMENT` | `true` |
| Emissão comercial global | desligada (`emissionEnabled=false`, status `DRAFT`) |
| Emissão em lote | bloqueada |
| Daniel | **não ativado** |
| Cron C6 em `vercel.json` | **ausente** |
| Credenciais / EVP | preservadas |

### Migrations

Nenhuma. Publicação não dependeu de migration.

---

## 2. Resultado dos testes

### 16 suítes C6 (pré-publish) — todas OK

`C6_EMISSION_SETTLEMENT_OK`, `C6_SETTLEMENT_GUARD_OK`, `C6_BOLEPIX_V2_OK`, `C6_SINGLE_FUTURE_DUE_DATE_OK`, `C6_SWEEP_RECOVERY_OK`, `C6_COMMERCIAL_READINESS_OK`, `C6_WEBHOOK_OK`, `C6_SALE_CARNE_OK`, `C6_PRODUCTION_PRESERVATION_OK`, `C6_COMPANY_EMISSION_AUTH_OK`, `C6_WEBHOOK_REGISTRATION_OK`, `C6_FINANCIAL_ACCOUNT_LINK_OK`, `C6_HOMOLOG_BANK_SLIP_ONLY_OK`, `C6_SALE_CHARGES_TAB_OK`, `C6_H11_DELETION_GUARD_OK`, `C6_FINANCIAL_UI_OK`.

### Regressões

| Suite | Resultado |
|---|---|
| Asaas multi-account / company reconciliation | OK |
| Inter fases A–D | OK |
| Finance installment calendar / sale-finance-pending | OK |
| `test:inter-fase-final` | **pré-existente**: assert `/wa.me/` vs `web.whatsapp.com` (não tocado pelo diff C6) |
| `test:charges-provider-routing` | **pré-existente**: ordem `loadC6ChargeMap` / `shouldSyncAsaas` em UI (não tocado pelo diff C6) |
| Build produção (`SV_NEXT_DIST_DIR=.next-c6-publish`) | OK |
| Concorrência/idempotência sintética (suites C6) | OK |
| Novo POST bancário real | **não realizado** |

---

## 3. Contrato 018 — antes e depois

### Antes (auditoria RO pós-publish, pré-liquidação)

| Campo | Valor |
|---|---|
| Contrato | `000000018/2026` |
| Receipt | `aa35f316-d8bc-4efc-ba09-bebad1684782` |
| Bank ID | `01M9BSR5TRQX5ATNXME6VSCCSD` |
| Referência | `A09E4BE3EE9F738DC859B936C3` |
| Status bancário | `PAID` |
| Pagamento oficial | `paymentAmount=5.00`, Pix `E18236120202612082146s10984ff2db` |
| Parcela SV | `pendente`, `paid_at=null`, `totalPaid=0` |
| Charge local | `REGISTERED`, `paidAt=null` |
| Conta financeira | Conta C6 `7b8663bb-8520-42d5-aa62-f2a30ec84464` |
| Empresa / integração | `f26f2331-…` / `b5cc1de3-…` |
| `settlement` em `purpose=status` | `null` (consulta sem baixa) |
| Pix EMV / linha / barras | presentes |

### Depois (recuperação automática controlada)

| Campo | Valor |
|---|---|
| Parcela | **`pago`**, `paid_at=2026-12-08`, amount R$ 5,00 |
| Charge | **`PAID`**, `paidAt=2026-12-08` |
| `totalPaid` | **5** · `totalPending=0` · `paidInstallments=1` |
| Conta financeira | Conta C6 (inalterada) |
| Linha digitável / código de barras / Pix EMV | **preservados** |
| PDF oficial | continua indisponível via API (406) — pendência separada |

---

## 4. Identificador do lançamento financeiro

| Campo | Valor |
|---|---|
| `cash_movement_id` | **`cc0fade5-5c3d-4fdd-9f94-73fbfffacb02`** |
| Valor | R$ 5,00 |
| Duplicata na reexecução | mesmo id |

---

## 5. Resultado da idempotência

Reexecução controlada do mesmo endpoint allowlist:

- `duplicate: true`
- mensagem: `Pagamento C6 já conciliado.`
- mesmo `cashMovementId` `cc0fade5-…`
- parcela permanece `pago` sem alteração indevida
- EMV / linha / barras preservados
- sem segundo lançamento

Concorrência webhook×sweep: coberta pelos testes sintéticos isolados (`C6_SETTLEMENT_GUARD_OK` / sweep-recovery). **Não** foi simulado webhook bancário em Production.

---

## 6. Origem real da liquidação

| Campo | Valor |
|---|---|
| Origem | **`settlementSource: sweep`** (conciliação automática controlada / one-shot allowlist) |
| Modo | `one_shot_allowlist` |
| Endpoint | `POST /api/banking/c6/settlement/recover-allowlist` |
| Motor | `runC6SingleReceiptRecovery` → `queryC6InstallmentBoleto(settle=true, settlementSource=sweep)` → `settleC6PaidSlip` |
| Webhook | **não** — não classificar como liquidação por webhook |
| Baixa manual / UPDATE direto | **não** |
| Sweep periódico global | **não habilitado** |

Observação: a tentativa de disparar o cron one-shot com `CRON_SECRET` via `vercel env pull` falhou porque o segredo Production é `[SENSITIVE]` no pull padrão. A recuperação usou o endpoint administrativo autenticado por sessão da empresa, restrito à allowlist — mesmo motor sweep.

---

## 7. Estado do agendamento periódico

| Item | Situação |
|---|---|
| Código cron | `app/api/cron/c6-allowlist-settlement-sweep` publicado |
| `ALLOWLIST_SWEEP_ENABLED` | `false` |
| Cadastro em `vercel.json` | **não** |
| Intervalo-alvo | 5 minutos (constante) |
| Capacidade do plano | crons existentes já usam `*/2 * * * *` (exports/Inter) → frequência de 5 min é suportável pelo ambiente atual |
| Homologação do agendador | **não** — nenhuma execução real pelo scheduler Vercel nesta etapa |
| Limitação registrada | execução desta homologação foi **manual/controlada** (one-shot admin), não cron |
| Desligamento imediato | flag compilada + ausência em `vercel.json` |

---

## 8. Situação do webhook

| Item | Evidência |
|---|---|
| Cadastro | `registeredAtBank=true` |
| Serviço documentado | `BANK_SLIP` |
| Último evento | `2026-12-08T20:21:07.716948+00:00` (**17:21 BRT**) |
| Último processamento | `2026-12-08T20:21:07.454+00:00` |
| `lastError` | `null` |
| Chegada tardia do 018 | **não** — nenhum evento após o pagamento 18:46 BRT |
| Cadastro alterado | **não** |

### Mensagem técnica consolidada ao suporte C6 (sem segredos)

> Homologação Bolepix V2 / Production SV LOTES.  
> Serviço: `BANK_SLIP`. Ambiente: Production.  
> Bank ID: `01M9BSR5TRQX5ATNXME6VSCCSD`.  
> Referência externa: `A09E4BE3EE9F738DC859B936C3`.  
> Transação Pix: `E18236120202612082146s10984ff2db`.  
> Pagamento: 08/12/2026 18:46:46 America/Sao_Paulo. Valor R$ 5,00. Status oficial `PAID`.  
> Nosso receptor não registrou evento após 17:21 BRT (UTC 20:21:07).  
> Solicitamos confirmação de tentativas de entrega (URL, HTTP de resposta, retries) e se liquidação Pix de Bolepix V2 dispara o serviço `BANK_SLIP`. Eventual reenvio do evento é bem-vindo; o cadastro atual não foi alterado.

---

## 9. Situação do PDF oficial

HTTP **406** `application/problem+json` no GET documentado `/v2/bank_slips/{reference}/pdf` (Accept `application/pdf`). Pendência **não impeditiva**. Carnê SV LOTES permanece o canal operacional com dados oficiais.

---

## 10. Estado das flags

Ver tabela da seção 1. Adicionalmente, painel config Production: `emissionEnabled=false`, `status=DRAFT`, `active=false`, certificados/secret presentes, conta financeira C6 vinculada.

---

## 11. Preservação 012, 016 e 017

| Contrato | Tratamento nesta etapa |
|---|---|
| 012 | não liquidado; fora da operação |
| 016 | consulta status sem settle; fora da allowlist; sem POST; sem baixa |
| 017 | não reprocessado; Bank ID próprio preservado; settle não repetido |
| 018 | único receipt liquidado (autorizado) |

Asaas e Banco Inter: não alterados no diff publicado.

---

## 12. Evidências de isolamento multiempresa

- Allowlist de liquidação limitada ao receipt 018 da S.V Topografia.  
- Endpoint de recuperação rejeita receipt fora da allowlist e empresa diferente da sessão.  
- Integração `b5cc1de3-…` e conta `7b8663bb-…` da S.V Topografia.  
- Credenciais da S.V Topografia não reutilizadas para Daniel.  
- `COMMERCIAL_MODE=false` mantém emissão comercial por UUID/allowlist, sem liberação global.

---

## 13. Procedimento definitivo de configuração do Daniel

**Não executar agora.** Checklist:

1. Conta C6 própria + APIs habilitadas pelo banco.  
2. Client ID, Client Secret, certificado e chave privada próprios.  
3. Chave Pix EVP própria.  
4. Integração C6 + conta financeira própria no SV LOTES.  
5. Teste de conexão.  
6. Validação de permissões bancárias.  
7. Cadastro webhook `BANK_SLIP` com token da integração.  
8. Publish controlado de `COMMERCIAL_MODE=true` (um deploy abre o portão; não liga emissão sozinho).  
9. Ativação administrativa individual (flags emissão/webhook/settlement).  
10. Homologar 1 recebível de valor baixo da R R NEGÓCIOS.  
11. Conciliação: webhook principal + one-shot/sweep allowlist se autorizado.  
12. Desativação individual disponível pelas mesmas flags.  
13. Emissão unitária liberada só após item 9–10; emissão em lote permanece bloqueada.

Arquitetura de prontidão: `assessC6CompanyCommercialReadiness` (`c6CommercialActivation.ts`) — sem UUID fixo de receipt da S.V Topografia.

---

## 14. Parecer — ativação comercial individual (Daniel)

### **NÃO APTO**

Motivos impeditivos:

1. Webhook ainda **não** homologado como canal de entrega (evento do 018 não chegou; último evento 17:21 BRT).  
2. `COMMERCIAL_MODE=false` — ativação individual por empresa ainda exige publish adicional do modo comercial.  
3. Daniel **não** foi configurado/homologado com credenciais próprias nesta etapa.

O que **já está apto** como base:

- Emissão/recebimento bancário Bolepix V2 (evidência 018).  
- Motor de liquidação + idempotência.  
- Recuperação automática controlada (sweep one-shot) homologada no 018.  
- Correção de vencimento único futuro publicada.  
- Carnê com dados oficiais.  
- Prontidão comercial por empresa preparada no código.

---

## 15. Pendências

### Impeditivas (para APTO comercial Daniel)

1. Evidência de entrega/reenvio do webhook C6 (`BANK_SLIP`) para liquidações Pix/Bolepix.  
2. Publish controlado de `COMMERCIAL_MODE=true` + ativação administrativa da R R NEGÓCIOS com credenciais próprias.  
3. Homologação unitária de emissão da R R NEGÓCIOS (ainda não autorizada).

### Não impeditivas

1. PDF oficial HTTP 406.  
2. Sweep periódico não cadastrado/habilitado (intencional).  
3. `gitSha` unknown no `/api/build-info`.  
4. Falhas pré-existentes `inter-fase-final` (wa.me) e `charges-provider-routing` (ordem UI).  
5. Contratos 012/016 históricos pendentes (fora do escopo).

---

## Resumo executivo

Publicação controlada concluída (`b8e49fe7` / `dpl_BP5zmvkSsdLKRHNxNBESYRDzgPhG`).  
Contrato **018** liquidado por **conciliação automática controlada (sweep one-shot)**, lançamento `cc0fade5-5c3d-4fdd-9f94-73fbfffacb02`, idempotência confirmada.  
Webhook permanece pendente de evidência C6.  
Daniel: **NÃO APTO**.  
Próximos passos autorizáveis: suporte C6 (webhook), eventual cron allowlist S.V Topografia, depois modo comercial + setup Daniel.

*Fim do relatório — 08/12/2026.*
