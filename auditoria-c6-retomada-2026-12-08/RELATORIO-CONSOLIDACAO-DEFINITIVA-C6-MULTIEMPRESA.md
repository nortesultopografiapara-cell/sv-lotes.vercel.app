# Relatório consolidado — C6 Bank + preparação comercial multiempresa

**Data:** 08/12/2026  
**Worktree:** `sv-lotes-hotfix-master-saas-asaas-finance`  
**Branch:** `hotfix/master-saas-asaas-finance`  
**Modo desta etapa:** auditoria RO, implementação local, testes isolados.  
**Não executado:** baixa em Production, novo boleto, alteração de webhook/credenciais, migration em Production, publish, ativação Daniel, sweep global.

Referência principal: `RELATORIO-HOMOLOGACAO-REAL-FINAL-WEBHOOK-V2.md`.

---

## 0. Estado vigente (preservação)

| Item | Valor |
|---|---|
| SHA Production informado / HEAD worktree base | `b48fd5b448ebcd60c4192c08043d5295522e7946` (`b48fd5b4`) |
| Deployment Production | `dpl_HyLpu6tbRshpa5tqNk2pHjwjtipx` |
| Commit base | `fix(c6): allowlist L91 e liquidação só via webhook no teste final.` |
| Alterações desta consolidação | **locais, não publicadas** (diff sobre `b48fd5b4`) |
| Migrations aplicadas em Production nesta etapa | **nenhuma** |
| Asaas / Banco Inter | **não alterados** |

### Contratos preservados

| Contrato | Tratamento |
|---|---|
| 012 | preservado; não baixado |
| 016 | preservado; fora da allowlist; sem POST |
| 017 | preservado; já liquidado; não reprocessado |
| 018 | banco `PAID`, SV pendente; recuperação **preparada**, não executada |

Credenciais, certificados, chaves Pix, referências bancárias e histórico financeiro permanecem intactos.

---

## 1. Diagnóstico fundamentado do webhook

### Evidência do pagamento 018 (oficial)

| Campo | Valor |
|---|---|
| Contrato | `000000018/2026` |
| Recebível | `aa35f316-d8bc-4efc-ba09-bebad1684782` |
| Bank ID | `01M9BSR5TRQX5ATNXME6VSCCSD` |
| Referência | `A09E4BE3EE9F738DC859B936C3` |
| Valor | R$ 5,00 |
| Status bancário | `PAID` |
| Pix | `E18236120202612082146s10984ff2db` |
| Pagamento | 08/12/2026 18:46:46 BRT |
| Crédito no app C6 | confirmado pelo administrador (~18:51 BRT) |

### Cadeia observada

1. Emissão Bolepix V2 HTTP 201 — OK.  
2. Pagamento Pix e crédito no C6 — OK.  
3. Evento no receptor SV LOTES — **ausente**.  
4. Último evento webhook recebido: `2026-12-08T20:21:07.716948Z` (**17:21 BRT**), anterior ao pagamento.  
5. Recebível local: `pendente`, `paid_at=null`, sem `cash_movement`.  
6. `purpose=status` sem settle: `settlement=null` (bloqueio de consulta administrativa intencional no deploy).  
7. Logs runtime Vercel no intervalo: **0 registros** — lacuna de observabilidade, **não prova** de entrega nem de ausência no edge.

### Cadastro e documentação

| Tema | Conclusão fundamentada |
|---|---|
| Serviço documentado | OpenAPI de notificações: serviço `BANK_SLIP` (`C6_NOTIFICATIONS_SERVICE`). Não há serviço Bolepix V2 separado documentado no material disponível. |
| Cadastro local | Webhook cadastrado; painel mostra reconciliação automática **Desligada** (flag operacional, não exclusão do endpoint). |
| URL | Endpoint receptor SV LOTES já homologado para `BANK_SLIP`; **não substituído** nesta etapa. |
| Eventos | Processador aceita status `BANK_SLIP` previstos (`C6_BANK_SLIP_NOTIFICATION_STATUSES`); liquidação por Pix usa o mesmo motor após notificação + consulta oficial `payments[]`. |
| Compatibilidade V1/V2 | Emissão Bolepix V2; notificação documentada como `BANK_SLIP`. Não inventamos tipo de evento Bolepix-only. |
| Autenticação / certificado | Cadastro e token da integração S.V Topografia preservados; sem alteração. |
| Reenvio C6 | Sem evidência local de tentativa pós-18:46; política de retry do banco **não observável** só pelo receptor. |

### Conclusão técnica (sem atribuir culpa exclusiva ao banco)

O SV LOTES **não registrou** evento do pagamento 018. Isso **não prova** sozinho que o C6 deixou de enviar: pode haver falha de entrega, rejeição pré-persistência sem log, atraso, filtro de serviço, ou problema no cadastro/ambiente do lado do banco. O que está **provado**:

- banco `PAID` com `payments[]` oficiais;
- receptor sem evento correlacionável após 17:21 BRT;
- liquidação webhook **não ocorreu** (critério B = NÃO APTO no relatório V2).

**Não** foi excluído/substituído o webhook.  
**Não** se conclui “banco não enviou” só pela ausência interna — falta evidência do lado C6 (logs de entrega / suporte).

### Mensagem técnica sugerida ao suporte C6 (sem segredos)

> Homologação Bolepix V2 / Production. Cobrança `01M9BSR5TRQX5ATNXME6VSCCSD`, referência `A09E4BE3EE9F738DC859B936C3`, valor R$ 5,00, status `PAID`, Pix `E18236120202612082146s10984ff2db`, pagamento 08/12/2026 18:46:46 BRT (America/Sao_Paulo). Webhook `BANK_SLIP` cadastrado na aplicação Production. Nosso receptor não registrou evento após 17:21 BRT (UTC 20:21). Solicitamos confirmação de tentativas de entrega, URL alvo, HTTP de resposta, retries e se liquidação Pix de Bolepix V2 dispara o mesmo serviço `BANK_SLIP`.

---

## 2. Solução de conciliação automática

### Princípio

- **Webhook** = caminho principal (`settlementSource: 'webhook'`).  
- **Sweep / consulta periódica allowlist** = recuperação (`settlementSource: 'sweep'`).  
- Ambos usam `queryC6InstallmentBoleto` → `payments[]` oficiais → `settleC6PaidSlip` (mesmo motor).  
- Consulta administrativa genérica permanece **bloqueada** (`C6_BOLEPIX_V2_BLOCK_QUERY_SETTLEMENT=true`).

### Implementação local

| Peça | Situação |
|---|---|
| `planC6AllowlistSettlementSweep` / `runC6AllowlistSettlementSweep` | reescritos; só receipts da allowlist |
| `planC6SingleReceiptRecovery` | plano RO para um receipt (ex.: 018) |
| Cron `app/api/cron/c6-allowlist-settlement-sweep` | criado; gated por flag; responde `skipped` se desligado |
| `C6_BOLEPIX_V2_ALLOWLIST_SWEEP_ENABLED` | **`false`** (não habilitado em Production nesta etapa) |
| `C6_BOLEPIX_V2_SWEEP_INTERVAL_MINUTES` | `5` (alvo; condicionado a limites C6 / plano Vercel) |
| `vercel.json` | **sem** cron C6 — evita ativação acidental |

### Requisitos atendidos no código

- Consulta oficial C6 e confirmação por `payments[]`.  
- Correlação company / integration / receipt / bank id / referência.  
- Validação de valor; idempotência persistente; um lançamento por pagamento integral.  
- Divergentes/parciais não baixam.  
- Sem baixa por `CREATED` ou comprovante de usuário.  
- Isolamento multiempresa; logs sanitizados.  
- Concorrência webhook×sweep coberta por idempotência do motor + testes.

---

## 3. Proteções contra duplicidade

1. Allowlist de liquidação restrita ao receipt 018 enquanto ativa.  
2. `settleC6PaidSlip` idempotente (receipt já `pago` → `duplicate`, sem segundo caixa).  
3. Bloqueio de settle por `purpose=status` genérico; settle só com fonte autorizada (`webhook` \| `sweep`) ou `purpose=settle` na API interna.  
4. Valor divergente → `divergent`, parcela permanece pendente.  
5. Sweep e webhook compartilham o mesmo caminho de caixa atômico.  
6. Testes: emission-settlement, settlement-guard, sweep-recovery, webhook, bolepix V2.

---

## 4. Procedimento de recuperação do contrato 018

**Status:** preparado. **Execução em Production: AGUARDANDO AUTORIZAÇÃO EXPLÍCITA.**

### Estado atual (última auditoria RO)

- C6: `PAID` + payment Pix oficial.  
- SV LOTES: receipt `pendente`, charge local não liquidada, **zero** cash movement deste recebível.  
- Conta financeira beneficiária: Conta C6 `7b8663bb-8520-42d5-aa62-f2a30ec84464`.  
- Diagnóstico webhook original: **preservado** (recuperação por sweep ≠ homologação do webhook).

### Operação prevista (quando autorizada)

1. Confirmar RO: status C6 ainda `PAID` e payments[] íntegros.  
2. Habilitar temporariamente caminho sweep **somente** para allowlist (flag ou execução pontual autorizada) — **sem** cron global.  
3. Executar `queryC6InstallmentBoleto(..., { settle: true, settlementSource: 'sweep' })` **apenas** para `aa35f316-d8bc-4efc-ba09-bebad1684782`.  
4. Verificar: receipt `pago`, exatamente um `cash_movement`, charge `PAID`, origem documentada como sweep.  
5. **Não** baixar 012/016; **não** reprocessar 017.  
6. Relatar que a recuperação **não** homologa o webhook.

### Proteções

- Allowlist única do 018.  
- Idempotência se webhook chegar depois.  
- Sem baixa manual.  
- Sem POST bancário novo.

### Resultado esperado

Parcela e cobrança alinhadas ao banco; um lançamento; diagnóstico B do webhook permanece NÃO APTO até evidência de entrega.

`planC6SingleReceiptRecovery('aa35f316-…')` hoje: `authorizedInAllowlist=true`, `sweepEnabled=false`, blocker = sweep desligado até autorização/publish controlado.

---

## 5. Correção do vencimento (pagamento único futuro)

### Causa raiz

Em pagamento único futuro, `buildSaleEditFinancePayloads` usava `down_payment_due_date` e, se vazio, a data UTC do dia. `first_installment_due_date` só entrava no ramo parcelado → 15/12 virava 08/12 no 018.

### Correção local (não altera cobranças existentes / não mexe no 018)

- `resolveSinglePaymentDueDate` em `lib/saleEditFinanceRecalc.ts`: single-future → `first` \|\| `down` \|\| `today`.  
- Persistência de `first_installment_due_date` / `down_payment_due_date` em `lib/gisSaleCreateService.ts` mantida/consistente na criação.  
- Testes: à vista imediato, único futuro, entrada futura, parcelamento, fevereiro, bissexto, dias 29/30/31 → `C6_SINGLE_FUTURE_DUE_DATE_OK`.

Regressão dos demais modelos financeiros: coberta pelos testes C6 de venda/carnê/charges + preservados Asaas/Inter (não tocados).

---

## 6. Situação do PDF e carnê

| Item | Situação |
|---|---|
| PDF oficial C6 API | GET documentado `/v2/bank_slips/{reference}/pdf`; Accept `application/pdf` (e sondas Accept/barra). Resposta observada no 018: **HTTP 406** `application/problem+json`. **Não** inventado endpoint alternativo. |
| App C6 | PDF pode existir no app; não substitui a API. |
| Carnê SV LOTES | Mantém dados oficiais: beneficiário, pagador, banco, valor, vencimento, nosso número, linha digitável, código de barras, QR Pix, EMV, contrato/parcela. Layout 3 boletos/A4 validado nos testes de carnê. |
| Distinção | Carnê próprio ≠ PDF oficial do banco. |
| Histórico pagos | Preservado; QR de novo pagamento não deve ser oferecido após liquidação (comportamento já previsto; 018 ainda pendente localmente). |

**Pendência não impeditiva:** 406 do PDF. Preparar solicitação ao C6 com correlation (`a66f04558a6b6124-IAD` no teste 018) e Accept usado.

---

## 7. Arquitetura de ativação individual (multiempresa)

### Objetivo comercial

Ativar empresa a empresa **sem** novo UUID de receipt no código a cada cliente, após **um** publish controlado de `C6_BOLEPIX_V2_COMMERCIAL_MODE=true`.

### Peças

| Controle | Papel |
|---|---|
| Credenciais por `company_id` / `integration_id` | já existentes |
| Conta financeira vinculada | já existente |
| Client ID/Secret, cert, chave, Pix EVP próprios | obrigatórios por empresa |
| Flags metadata (`emission` / `webhook` / `settlement` / activation requested) | por integração |
| `assessC6CompanyCommercialReadiness` (`c6CommercialActivation.ts`) | checklist RO sem ligar emissão |
| Allowlists de homologação | **preservadas** enquanto `COMMERCIAL_MODE=false` |
| Emissão comercial | **desligada por padrão** |
| Emissão em lote | **bloqueada** até homologação específica |
| Daniel (R R NEGÓCIOS) | **não ativado** nesta etapa |

Remover allowlists **não** é liberação global: exige `COMMERCIAL_MODE` + flags por empresa + credenciais próprias. Credenciais da S.V Topografia **não** podem ser reutilizadas.

---

## 8. Arquivos modificados / criados (locais)

### Modificados

- `app/api/banking/c6/charges/route.ts` — settle só com `purpose=settle` / fonte autorizada  
- `lib/banking/c6/c6AllowlistSettlementSweep.ts` — plano/execução/recovery  
- `lib/banking/c6/c6BolepixV2OpenApi.ts` — flags BLOCK_QUERY / SWEEP / intervalo  
- `lib/banking/c6/c6InstallmentCharge.ts` — `settlementSource` webhook\|sweep  
- `lib/gisSaleCreateService.ts` — persistência de datas de vencimento  
- `lib/saleEditFinanceRecalc.ts` — `resolveSinglePaymentDueDate`  
- `scripts/mandatory-c6-bolepix-v2-tests.ts`  
- `scripts/mandatory-c6-emission-settlement-tests.ts`

### Criados

- `app/api/cron/c6-allowlist-settlement-sweep/route.ts`  
- `lib/banking/c6/c6CommercialActivation.ts`  
- `scripts/mandatory-c6-commercial-readiness-tests.ts`  
- `scripts/mandatory-c6-single-future-due-date-tests.ts`  
- `scripts/mandatory-c6-sweep-recovery-tests.ts`  
- este relatório

### Migrations

**Nenhuma migration necessária** para esta consolidação. Sweep e comercial usam flags compiladas + metadata/tabelas já existentes.

---

## 9. Migrations necessárias

Nenhuma para aplicar. Se no futuro houver persistência de “última varredura” / ledger de sweep fora de `cash_movements`, isso seria migration **opcional**, a preparar em ambiente isolado e **só** aplicar com autorização.

---

## 10. Resultados dos testes (isolados / sintéticos)

| Suite | Resultado |
|---|---|
| `mandatory-c6-emission-settlement-tests` | OK |
| `mandatory-c6-settlement-guard-tests` | OK |
| `mandatory-c6-bolepix-v2-tests` | OK |
| `mandatory-c6-single-future-due-date-tests` | OK |
| `mandatory-c6-sweep-recovery-tests` | OK |
| `mandatory-c6-commercial-readiness-tests` | OK |
| `mandatory-c6-webhook-tests` | OK |
| `mandatory-c6-sale-carne-tests` | OK |
| `mandatory-c6-production-preservation-tests` | OK |
| `mandatory-c6-company-emission-auth-tests` | OK |
| `mandatory-c6-webhook-registration-tests` | OK |
| `mandatory-c6-financial-account-link-tests` | OK |
| `mandatory-c6-homolog-bank-slip-only-tests` | OK |
| `mandatory-c6-sale-charges-tab-tests` | OK |
| `mandatory-c6-h11-company-deletion-guard-tests` | OK |
| `mandatory-c6-financial-ui-tests` | OK |
| Novo POST bancário real | **não realizado** |
| Baixa Production 018 | **não realizada** |
| Build produção | **OK** (`NEXT_DIST_DIR=.next-c6-consolidation`) |

### 10.1 Build

Primeira tentativa com `.next` padrão falhou por `EBUSY` (arquivo bloqueado por outro processo). Build limpo com `NEXT_DIST_DIR=.next-c6-consolidation` concluiu com sucesso (Next.js 15.5.18). Revalidar o mesmo build limpo imediatamente antes do publish autorizado.

---

## 11. Plano de publicação (após aprovação)

Ordem sugerida, **sem** liberar Daniel nem lote:

1. Build limpo + suíte C6 acima verde.  
2. PR/merge controlado na branch de hotfix → Production.  
3. Deploy com flags: `COMMERCIAL_MODE=false`, `ALLOWLIST_SWEEP_ENABLED=false`, `BLOCK_QUERY_SETTLEMENT=true`.  
4. Smoke RO: build-info, painel webhook, consulta situation do 018 (sem settle).  
5. **Autorização separada** para recuperar 018 via sweep pontual.  
6. Autorização separada para investigar/corrigir webhook com C6 (sem substituir cadastro sem OK).  
7. Só depois: um publish `COMMERCIAL_MODE=true` + ativação administrativa **por empresa**.  
8. Manter emissão em lote desligada.

---

## 12. Plano de rollback

1. Redeploy do SHA `b48fd5b4` / deployment conhecido bom.  
2. Flags compiladas voltam ao comportamento webhook-only sem sweep.  
3. Não reverter dados financeiros já liquidados (idempotência); se sweep tiver liquidado 018 sob autorização, o rollback de código **não** apaga o lançamento legítimo.  
4. Cron C6 não está em `vercel.json` — rollback não deixa job órfão.  
5. Credenciais/webhook bancário: **não** alterados nesta etapa → sem rollback bancário necessário.

---

## 13. Procedimento de configuração do Daniel (R R NEGÓCIOS & SERVIÇOS LTDA)

**Não executar nesta etapa.** Checklist futuro:

1. Conta C6 própria + APIs habilitadas pelo banco (orientação comercial C6).  
2. Client ID, Client Secret, certificado e chave privada **próprios**.  
3. Chave Pix EVP própria.  
4. Integração C6 + conta financeira vinculada no SV LOTES (sem reutilizar S.V Topografia).  
5. Teste de conexão.  
6. Cadastro de webhook `BANK_SLIP` com token dessa integração.  
7. Flags: emissão / webhook / settlement somente nessa empresa.  
8. Publish prévio de `COMMERCIAL_MODE=true` (único deploy “abre o portão”; não liga emissão sozinho).  
9. Homologar 1 recebível de valor baixo da R R NEGÓCIOS.  
10. Validar carnê + conciliação (webhook e, se autorizado, sweep).  
11. Emissão em lote permanece bloqueada.

---

## 14. Pendências

### Impeditivas para ativação comercial Daniel / “APTO total”

1. Webhook não liquidou o 018 (evento não chegou ao receptor) — suporte C6 + evidência de entrega.  
2. Recuperação financeira do 018 ainda não autorizada/executada.  
3. Modo comercial ainda `false` (correto até aprovação); ativação individual depende de publish controlado + flags da empresa.  
4. Build de publish precisa passar limpo no ambiente de CI/local sem EBUSY.

### Não impeditivas

1. PDF oficial HTTP 406.  
2. Observabilidade Vercel (0 logs no intervalo) — melhorar logging de edge/receptor.  
3. Sweep de 5 minutos ainda desligado (intencional).  
4. Contratos 012/016 pendentes históricos (fora deste escopo de baixa).

---

## 15. Parecer técnico para publicação controlada

| Critério | Parecer |
|---|---|
| Preservação 012/016/017/018 + Asaas/Inter | **OK** (sem escrita Prod nesta etapa) |
| Motor emissão/liquidação homologado | **preservado**; não reconstruído |
| Correção vencimento único futuro | **pronta localmente**; apta a publish |
| Conciliação automática (sweep) | **pronta e desligada**; apta a publish com flag false |
| Recuperação 018 | **pronta**; exige autorização de execução |
| Webhook | **diagnóstico firme**; correção depende de evidência C6 — **não** APTO como canal único ainda |
| Carnê | **OK** com dados oficiais |
| PDF API | 406 — não bloqueia Pix/carnê |
| Multiempresa / Daniel | arquitetura de prontidão **OK**; ativação **NÃO AUTORIZADA** / NÃO APTO |
| Publicação imediata sem ressalvas | **NÃO** — publicar só após aprovação explícita, com flags conservadoras e plano do §11 |

**Recomendação:** aprovar merge/publish **controlado** das correções locais (vencimento + sweep gated + commercial readiness + settle source), **sem** ligar sweep, **sem** `COMMERCIAL_MODE`, **sem** ativar Daniel; em seguida autorizar **separadamente** a recuperação pontual do 018 e o chamado ao suporte C6 sobre o webhook.

---

*Fim do relatório de consolidação definitiva — 08/12/2026.*
