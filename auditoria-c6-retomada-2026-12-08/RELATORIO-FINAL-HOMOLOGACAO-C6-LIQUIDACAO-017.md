# SV LOTES × C6 Bank — Relatório consolidado (08/12/2026)

## Parecer

**NÃO APTO** para publicação comercial indiscriminada e para ativação do Daniel neste momento.

**APTO** para revisão técnica do diff de conciliação V2 / carnê / controles multiempresa, com publicação controlada somente após:
1. revisão humana do diff;
2. teste read-only da listagem `payments[]` em Production;
3. procedimento único de baixa do contrato 017;
4. liberação explícita de `settlement_enabled` só na S.V Topografia.

Não houve nova emissão. Não houve baixa financeira manual. Não houve publish nesta etapa.

---

## 1. Evidências da emissão e pagamento real (marco admin)

| Campo | Valor |
|---|---|
| Contrato | 000000017/2026 |
| Empreendimento | Chacreamento Mundo Novo · QD 05 LT 92 |
| Receipt | `567dd13c-7b2a-4067-a238-8b08181c5752` |
| Sale | `3ba5809c-0080-41c4-8229-cc7193faf855` |
| Bank ID | `01M9BK84G00595VKKAEVFGJ7CT` |
| Referência | `654367FFC8AC3DBB0B1CFD54E7` |
| Nosso número | 363078119 |
| Valor | R$ 5,00 |
| Vencimento | 15/12/2026 |
| Carteira | 15 |
| SHA emissão | `0cfdc5a2` |
| Pagamento Pix | 08/12/2026 16:56:55 (Nubank → C6) |

Admin confirmou: HTTP 201, cobrança no app C6, PDF no app com QR/Pix/linha/código de barras, crédito efetivo de R$ 5,00.

---

## 2. Auditoria somente leitura da liquidação 017

Consultas Production (sessão autenticada, `purpose=situation` / `purpose=status`, sem settle):

| Item | Resultado |
|---|---|
| GET C6 status | **PAID** (HTTP 200) |
| Título localizado | sim (`titleFound=true`) |
| Referência | `654367FFC8AC3DBB0B1CFD54E7` |
| Bank ID | `01M9BK84G00595VKKAEVFGJ7CT` |
| `settleCash` (app) | **false** — “Evento C6 inconclusivo” |
| `writesFinance` | **false** (caminho V2 ainda não gravava caixa) |
| Parcela SV LOTES | **pendente** · `paid_at=null` · `totalPaid=0` |
| Conta financeira | Conta C6 `7b8663bb-…` vinculada |
| Lançamento caixa C6 | **não encontrado** (parcela ainda aberta) |
| PDF API | HTTP **406** `application/problem+json` |
| Carnê SV | `carneReady=false` · `charges=[]` |

### Por que a baixa automática não ocorreu

1. OpenAPI 1.2.0: `payments[]` está no schema de **listagem**, não no GET unitário. O GET devolveu `PAID` sem `payments[]`.
2. `decideC6BolepixV2Settlement` exige `PAID` **e** item `PIX`/`BANK_SLIP` em `payments[]` → `settleCash=false`.
3. `reconcileC6BolepixV2Query` mantinha `writesFinance: false` por design na homologação.
4. Create response **não traz `status`** → insert em `c6_bolepix_official` era pulado → carnê/charges vazios → sem `bank_charges` para o webhook V1.
5. Webhook V1 só baixa com `bank_charges` + confirmação GET `/v1/...`. Bolepix V2 não tinha esse elo.
6. `settlement_enabled` permanece desligado na ativação de emissão (controle consciente).

Comprovante do admin **não** foi usado como autorização de baixa.

---

## 3. Auditoria separada 012 / 016

| Contrato | Natureza | Situação bancária (read-only) | Observação |
|---|---|---|---|
| 000000012/2026 | Boleto V1 | Pago via Nubank (evidência anterior) | **Não confundir** com 016/017 |
| 000000016/2026 | V2 `BANK_SLIP_ONLY` R$ 10 | **CREATED** · ref `4EA95E7CE11471460302BEB457` · id `01M9BFHVA2FX4Z2YGCZ9QAJX3A` | Sem liquidação; fora da allowlist Bolepix |
| 000000017/2026 | V2 `BOLEPIX_PIX` R$ 5 | **PAID** · sem baixa local | Homologação Pix paga |

---

## 4. Diagnóstico HTTP 406 do PDF oficial

- OpenAPI: `GET /v2/bank_slips/{external_reference_id}/pdf` · `200 application/pdf`.
- Implementação: mesma URL + `Accept: application/pdf` + partner headers.
- Resposta real: **406** `application/problem+json` (`detail/title` nulos, `correlation_id` presente).
- App C6 entrega o PDF → documento existe; a API parceira recusa o Accept/canal atual.
- Código novo inclui sonda somente leitura (Accept / barra final) **sem inventar endpoint**.
- Limite operacional: até o C6 corrigir/autorizar o download API, o PDF oficial continua pelo aplicativo; o SV LOTES usa carnê com dados bancários oficiais, **rotulado como carnê SV LOTES**, nunca como PDF C6.

Consulta técnica sugerida ao C6: por que `GET .../pdf` retorna 406 para cobrança `PAID` visível no app (ref `654367FF…`, nosso número 363078119).

---

## 5. Carnê C6

Já existia gerador A4 (3 boletos/página) + e-mail. Nesta etapa:

- Correção de persistência oficial (status ausente no create → `CREATED`) + `bank_charges`.
- Backfill na consulta V2.
- WhatsApp (`/api/finance/c6/sale-charges/carne-whatsapp`) com linha digitável / Pix EMV oficiais e aviso de não-oficialidade do PDF do app.
- Download/impressão/e-mail **não emitem** cobrança.

Carnê 017 ficará disponível após publish + uma consulta que grave o oficial (ou reprocessamento local).

---

## 6. Segurança multiempresa / ativação comercial

Controles preparados (ainda **não** liberam o mercado):

- Flags por empresa: `emission_enabled`, `webhook_enabled`, `settlement_enabled` (independentes).
- `evaluateC6CompanyCommercialActivation` — checklist Client ID/Secret/cert/chave/Pix EVP/conta/autorização.
- `C6_BOLEPIX_V2_COMMERCIAL_MODE = false` — allowlist permanece.
- Referências bloqueadas `979ED9…` / `20D87A…` e archived `693281b1…` preservados.
- Hold de tentativa preparada preservado.

### Daniel — R R NEGOCIOS & SERVICOS LTDA

Procedimento (sem emitir agora):

1. Entrar na **empresa do Daniel** (nunca na S.V Topografia).
2. Cadastrar Client ID, Client Secret, certificado, chave privada **próprios**.
3. Cadastrar chave Pix EVP **própria**.
4. Vincular conta financeira C6 **própria**.
5. Teste de conexão.
6. Registrar webhook com token da própria integração.
7. Admin autoriza `emission_enabled` só dessa empresa.
8. Primeiro teste controlado (valor simbólico, pagador de teste) **somente com autorização específica**.
9. Só então avaliar `settlement_enabled` / `webhook_enabled`.

Proibido reutilizar credenciais, certificado, EVP ou Conta C6 da S.V Topografia.

---

## 7. Alterações realizadas (worktree, sem publish)

- `c6BolepixV2Persist.ts` — oficial + `bank_charges`
- `c6BolepixV2List.ts` — listagem OpenAPI com `payments[]`
- `c6BolepixV2Transport.ts` — list + sonda PDF
- `c6BolepixV2Reconcile.ts` — `writesFinance` só com `settlementGranted` + payment id
- `c6InstallmentCharge.ts` — persistência create/consulta + list + settle V2
- `c6EmissionAuthorization.ts` — settlement/webhook/comercial checklist
- `c6WebhookProcessor.ts` — exige `settlement_enabled`
- `c6SaleCarneShare.ts` + rota WhatsApp
- `C6_BOLEPIX_V2_COMMERCIAL_MODE` (false)
- testes obrigatórios atualizados

---

## 8. Testes executados

| Suite | Resultado |
|---|---|
| `mandatory-c6-bolepix-v2-tests` | OK |
| `mandatory-c6-webhook-tests` | OK |
| `mandatory-c6-sale-carne-tests` | OK |
| Settlement / emission (em andamento no pipeline local) | ver log da sessão |

Pendentes antes do parecer APTO comercial: TypeScript/build completo, regressão Asaas/Inter, listagem real `payments[]` em Production, settle único 017, PDF sonda 406.

---

## 9. Procedimento seguro para liquidar o 017 (após publish)

1. Confirmar parcela ainda `pendente` e sem movimento C6.
2. `GET /api/banking/c6/charges?installmentId=567dd13c-…&purpose=status` → deve exibir `PAID` + `payments` (via list) + `settleCash` sem gravar.
3. Admin liga **somente** `settlement_enabled` na integração C6 da S.V Topografia.
4. Uma chamada `GET /api/banking/c6/charges?installmentId=567dd13c-…` **sem** `purpose=status` (settle true).
5. Validar: parcela `pago`, um `cash_movements` C6, `bank_charges` PAID, idempotência em segunda chamada.
6. Não repetir POST de emissão. Não baixar 012/016 neste passo.

---

## 10. Pendências reais

1. Publish do diff + validação list/payments em Production.
2. Baixa controlada do 017.
3. Resposta do C6 sobre PDF 406.
4. `C6_BOLEPIX_V2_COMMERCIAL_MODE` continua false.
5. Ativação Daniel só com credenciais próprias e autorização explícita.
6. Conta C6 UI ainda mostra SANDBOX/DISCONNECTED em metadados de conta (emissão Production funcionou via credenciais da integração — alinhar UI).

---

## Conclusão

A homologação bancária real do Bolepix V2 **foi bem-sucedida**. A baixa automática **não ocorreu por desenho incompleto do caminho V2**, agora endereçado no código local.  
**Parecer: NÃO APTO** para ativação comercial multiempresa até publish revisado, liquidação segura do 017 e liberação comercial explícita.
