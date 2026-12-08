# SV LOTES × C6 Bank — Etapa final de homologação operacional e comercial

**Data:** 08/12/2026  
**Worktree:** `sv-lotes-hotfix-master-saas-asaas-finance`  
**Branch:** `hotfix/master-saas-asaas-finance`

## Parecer

**NÃO APTO** para ativação comercial individual do Daniel neste momento.

Motivos: falta homologação **real** de baixa automática via webhook (exige novo Bolepix autorizado), PDF oficial C6 API permanece HTTP 406, emissão comercial global / lote continuam bloqueados, e a conta do Daniel ainda não foi cadastrada com credenciais próprias.

**APTO** para: (1) operação controlada S.V Topografia na allowlist; (2) publicação do motor webhook V2 + preservação/restauração EMV + carnê sem QR ativo em pago; (3) execução do **último teste real** proposto abaixo, após autorização expressa.

Base preservada: contrato `000000017/2026` liquidado, 1 lançamento, idempotência validada, carnê PDF SV gerado.

---

## 1. Diagnóstico do webhook V2

### O que está cadastrado (S.V Topografia)

| Item | Estado |
|---|---|
| URL | `/api/banking/c6/webhook/f_kT8atgBZ6agqcCgttETmkv-_4S89tGyMm0rMNv00c` |
| Cadastro no C6 | Sim (`registeredAtBank=true`) |
| Serviço OpenAPI | `BANK_SLIP` (webhook-api 1.0.12) |
| Autenticação | Token na URL + `client_id` da notificação = Client ID da integração |
| Assinatura do corpo | Não existe no contrato C6 (payload redigido) |
| Reconciliação automática (flag) | **Desligada** |
| `lastReceivedAt` / `lastProcessedAt` | 08/12/2026 ~20:21Z |
| `emission_enabled` | false |
| `settlement_enabled` | false |

### Por que o 017 não baixou pelo webhook

1. `settlement_enabled` e `emission_enabled` estavam **false** → receptor marcava `IGNORED`.
2. Confirmação usava só **GET `/v1/bank_slips/{id}`** — inadequado para Bolepix V2 (`payments[]` vem da **listagem**).
3. OpenAPI Bolepix 1.2.0 **não descreve** webhook próprio; o caminho correto é notificação BANK_SLIP + consulta V2.
4. A baixa do 017 ocorreu pela **consulta protegida** (`GET /api/banking/c6/charges` sem `purpose=status`), não pelo webhook.

### Correções implementadas (simuladas OK)

- Receptor distingue cobrança V2 (`metadata.api=v2` / `documentKind=bolepix_v2`).
- V2: `settleV2Receipt` → `queryC6InstallmentBoleto({ settle:true })` (GET + listagem `payments[]` + RPC idempotente).
- V1: mantém GET `/v1/bank_slips/{id}`.
- Allowlist de liquidação permite processar o receipt liberado mesmo com flags da empresa desligadas (homologação controlada).
- Fora da allowlist + flags off → não baixa.
- Idempotência / concorrência / replay preservados nos testes.

**Não declarar webhook real homologado** até o último teste com novo recebível e pagamento real.

---

## 2. Conciliação automática complementar

| Mecanismo | Papel |
|---|---|
| Webhook BANK_SLIP + confirmação V2/V1 | Primário (quando flags/allowlist permitem) |
| `GET /api/banking/c6/charges?installmentId=…` (settle) | Complementar já existente |
| `runC6AllowlistSettlementSweep` | Novo: percorre **somente** a allowlist de liquidação |

Garantias: consulta oficial, baixa só com confirmação suficiente, RPC idempotente, escopo por empresa/conta, Asaas/Inter intocados.  
**Conciliação comercial global:** não ativada (`COMMERCIAL_MODE=false`, allowlist ativa).

---

## 3. Recuperação do Pix EMV do 017

| Fonte | Resultado |
|---|---|
| HTTP 201 create (evidência homologação) | EMV oficial recuperado |
| Handoff `BOLEPIX-HOMOLOG-PARA-PAGAMENTO.md` | Mesmo EMV |
| GET/listagem bancária atual | Não devolve QR/Pix no payload consultado |
| Banco local pré-patch | Campo vazio (wipe histórico) |

EMV oficial (HTTP 201), versionado em `C6_BOLEPIX_V2_HOMOLOG_017_OFFICIAL_PIX_EMV`:

```
00020101021226990014br.gov.bcb.pix2577qrcode.c6pix.com/qrs1/v2/cobv/01XhwNFp6yE8BbsvvHvn3RhS8DmXEnMMFha0hK6qHeiL8i752040000530398654045.005802BR5922NORTE & SUL TOPOGRAFIA6011Parauapebas62070503***6304BF73
```

Restauração: no `upsert` de oficial/`bank_charges`, se o receipt for o 017 e Pix estiver vazio, reaplica **somente** esse EMV oficial (não fabrica outro). Preservação merge-on-update impede novo wipe em consultas futuras.

**Confirmado em Production após `416f6154`:** consulta `purpose=status` repovoou o Pix local do 017 (EMV oficial HTTP 201) sem rebaixar a parcela.

---

## 4. PDF oficial C6 — HTTP 406

Consulta GET documentada (Production, 08/12/2026):

| Campo | Valor |
|---|---|
| Endpoint | `GET /v2/bank_slips/{external_reference_id}/pdf` |
| Referência | `654367FFC8AC3DBB0B1CFD54E7` |
| Accept | `application/pdf` |
| Resposta | **406** `application/problem+json` |
| Body sanitizado | `type/title/detail` nulos · `status:406` |
| correlation_id | `a66eadc748c5b4a7-IAD` |
| timestamp | `2026-12-08T20:56:48.645Z` |

App C6 exibe o PDF; a API parceira recusa. Sem endpoint inventado.  
**Encaminhar ao suporte C6** com: partner app, ref, nosso número 363078119, correlation_id, Accept, ambiente Production.

Mitigação operacional: carnê SV LOTES com dados oficiais (não rotulado como PDF C6).

---

## 5. Carnê SV LOTES

| Item | Estado |
|---|---|
| Layout A4 · 3 boletos/página | Mantido |
| Linha digitável / código de barras / nosso número | Oficiais |
| Download PDF 017 | Homologado (HTTP 200) |
| WhatsApp / e-mail | Gera URL/texto; **não** envia mensagem automaticamente nesta etapa |
| QR / Pix copia e cola | Só a partir do EMV oficial; **omitidos se status PAID** |
| Identificação de pago | Texto “PAGA (sem QR/Pix ativo)” no WhatsApp |
| Rotulagem | “Carnê C6 gerado pelo SV LOTES (não é o PDF oficial do aplicativo C6)” |

---

## 6. Preparação comercial multiempresa / Daniel

Checklist já em `evaluateC6CompanyCommercialActivation`:

1. Integração C6 da **própria** empresa  
2. Client ID / Secret / certificado / chave **próprios**  
3. Conta financeira C6 **própria**  
4. Pix EVP **próprio**  
5. Teste de conexão  
6. Webhook com token da própria integração  
7. Admin liga `emission_enabled` só dessa empresa  
8. Teste simbólico controlado (autorização específica)  
9. Depois avaliar `settlement_enabled` / `webhook_enabled`  
10. Lote só no futuro, com autorização separada  

Orientação C6 respeitada: após homologação do parceiro, cada empresa habilita APIs na própria conta — **sem reimplementar** a integração.

**Proibido:** compartilhar credenciais/EVP/conta da S.V Topografia com a R R NEGOCIOS.

`COMMERCIAL_MODE=false` · emissão em lote bloqueada nos testes · allowlist de liquidação ainda ativa (só 017 até o próximo teste).

---

## 7. Correções desta etapa (arquivos)

- `c6WebhookProcessor.ts` — V2 + allowlist + gates  
- `webhook/[receiptToken]/route.ts` — `settleV2Receipt`  
- `c6WebhookChargeKind.ts` — classificação V2  
- `c6AllowlistSettlementSweep.ts` — conciliação complementar allowlist  
- `c6BolepixV2OpenApi.ts` — EMV 017 + `isC6BolepixV2SettlementPermitted`  
- `c6BolepixV2Persist.ts` — merge + restore EMV 017  
- `c6PaymentSettlement.ts` / `c6InstallmentCharge.ts` — allowlist vs modo comercial futuro  
- `saleCarnePdf.ts` / `c6SaleCarneShare.ts` — sem QR/Pix ativo em PAID  
- testes webhook / bolepix atualizados  

---

## 8. Testes realizados

| Suite | Resultado |
|---|---|
| `mandatory-c6-webhook-tests` | OK (inclui V2 allowlist + bloqueio fora) |
| `mandatory-c6-bolepix-v2-tests` | OK |
| `mandatory-c6-sale-carne-tests` | OK |
| `mandatory-c6-settlement-guard-tests` | OK |
| `mandatory-c6-emission-settlement-tests` | OK |
| `mandatory-c6-company-emission-auth-tests` | OK |
| `mandatory-c6-webhook-registration-tests` | OK |
| Asaas separate schedule | OK |
| Inter release-lot | OK |
| PDF 406 Production (RO) | Confirmado |
| Status 017 sem settle | PAID · settlement null |

Simulado ≠ homologação real de webhook.

---

## 9. SHA e deployment

| Momento | SHA | Deployment |
|---|---|---|
| Base consolidada | `43419ecd` | `dpl_AZQywDNgaqSh419V1AzarBEMyXEW` Ready |
| Etapa final (webhook/EMV/carnê) | `142878f8` | `dpl_EjtXpCtp6iCPFv1Nb3LUDTiyxs3x` Ready |
| Listagem Pix + restore 017 | `416f6154` | `dpl_Efr8bGaJrkkFjzBxnRJTpjt1RMXh` Ready · `sv-lotes-vercel-dborebnch.vercel.app` |

Pós-publish: consulta `purpose=status` no 017 restaurou Pix EMV oficial (`hasPix=true`, txid `01XhwNFp…`) **sem** nova liquidação (`settlement=null`).

---

## 10. Proposta do último teste real (aguardando autorização)

Objetivo: comprovar **baixa automática sem consulta manual**.

| Campo | Proposta |
|---|---|
| Empresa | S.V TOPOGRAFIA E PROJETO LTDA |
| Valor | R$ 5,00 |
| Vencimento | Futuro (≥ D+3) |
| Produto | Bolepix V2 (`BOLEPIX_PIX`) |
| Conta | Conta C6 `7b8663bb-…` |
| Recebível | **Novo** (não reutilizar 012/016/017) |
| Referência | **Inédita** (motor gera) |
| Allowlist liquidação | Substituir/estender só para o novo receipt |
| Webhook | Já cadastrado; capturar `bank_webhook_events` |
| Flags | Manter comercial/lote off; não ligar empresa inteira |
| Evidências | Sanitizar payloads; correlacionar notificação → consulta V2 → 1 caixa |
| Após pagamento | Validar idempotência; **não** settle manual se webhook processar |

**Não criar venda nem emitir** sem autorização expressa nesta mensagem.

---

## 11. Procedimento de ativação individual do Daniel (preparado)

Empresa: **R R NEGOCIOS & SERVICOS LTDA**

1. Entrar na empresa do Daniel (nunca S.V).  
2. Cadastrar Client ID/Secret/cert/chave próprios.  
3. Pix EVP próprio + conta financeira C6 própria.  
4. Teste de conexão.  
5. Preparar/cadastrar webhook próprio.  
6. Admin autoriza só `emission_enabled`.  
7. Um boleto simbólico **com autorização específica**.  
8. Só então `settlement_enabled` / webhook de baixa.  
9. Esvaziar allowlist de liquidação **somente** quando `COMMERCIAL_MODE`/política comercial forem autorizados.

---

## 12. Pendências reais

1. Autorização e execução do último teste real de webhook.  
2. Resposta C6 sobre PDF 406.  
3. Cadastro real da empresa do Daniel (credenciais próprias).  
4. Decisão futura: esvaziar allowlist + `COMMERCIAL_MODE` (autorização explícita).  
5. Emissão em lote (fora desta etapa).

---

## Conclusão

O motor homologado foi estendido para webhook V2 confirmável, conciliação allowlist, restauração do EMV oficial do 017 e carnê sem QR ativo em pago.  
A liquidação do 017 permanece intacta (sem nova baixa).  
**Parecer para ativação comercial individual do Daniel: NÃO APTO** até o teste real de webhook e o checklist multiempresa da R R.
