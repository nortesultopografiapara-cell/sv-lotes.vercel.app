# SV LOTES × C6 Bank — Relatório de retomada após queda de energia

**Data:** 08/12/2026  
**Worktree:** `sv-lotes-hotfix-master-saas-asaas-finance`  
**Branch:** `hotfix/master-saas-asaas-finance`

## Parecer

**Cenário A confirmado** para o contrato `000000017/2026`: parcela já liquidada corretamente; **não** houve nova baixa nesta retomada.

**NÃO APTO** para ativação comercial individual do Daniel neste momento.

Motivos principais do NÃO APTO: modo comercial permanece `false`, emissão/webhook/liquidação automáticos da empresa seguem desligados por flag, PDF oficial C6 API ainda HTTP 406, webhook V2 sem homologação real de baixa, e Pix EMV local do 017 ficou vazio após sincronização anterior ao patch de preservação (linha digitável e código de barras preservados).

---

## 1. Ponto exato da interrupção

A sessão anterior havia:

1. Publicado `f383c5f5` em Production (`dpl_AdKrGhqFxEC6rcRf7F9gyfpStfb2`).
2. Liquidado o Bolepix do 017 pelo caminho protegido (consulta com settle), com sucesso.
3. Validado idempotência (segunda chamada `duplicate: true`).
4. Iniciado a correção local em `c6BolepixV2Persist.ts` (merge-on-update para não apagar Pix/linha).
5. Interrompido pela queda de energia **antes** de commit/publish do patch de preservação e **antes** do relatório de retomada / validação final do carnê PDF.

Não houve reset, stash, rollback nem nova emissão após a retomada.

---

## 2. Estado encontrado após a recuperação

### Git / deploy

| Item | Valor |
|---|---|
| HEAD publicado antes da queda | `f383c5f5` |
| Deploy Ready vigente na retomada | `dpl_AdKrGhqFxEC6rcRf7F9gyfpStfb2` · aliases `svlotes.com.br` |
| Alteração local pendente | `lib/banking/c6/c6BolepixV2Persist.ts` (+ merge oficial/`bank_charges`) |
| Commit pós-retomada | `43419ecd` — preservação Pix/linha/código |
| `api/build-info` (pós-publish) | `vercelEnv=production` · `gitSha=unknown` (CLI deploy) · URL `sv-lotes-vercel-25odhs9s2.vercel.app` |

### Evidência do administrador (UI financeiro S.V Topografia)

| Indicador | Antes | Depois |
|---|---|---|
| Entradas totais | R$ 387,11 | **R$ 392,11** |
| Saldo atual | R$ 373,11 | **R$ 378,11** |
| Recebido no mês | — | **R$ 5,00** |
| Valor recebido | — | R$ 170,00 |

Acréscimo de **R$ 5,00** bate com a liquidação do 017.

### Contrato 017 — auditoria somente leitura (Production)

| Campo | Resultado |
|---|---|
| Empresa | S.V TOPOGRAFIA E PROJETO LTDA (`f26f2331-…`) |
| Contrato | `000000017/2026` · Mundo Novo · QD 05 LT 92 |
| Sale | `3ba5809c-0080-41c4-8229-cc7193faf855` |
| Receipt | `567dd13c-7b2a-4067-a238-8b08181c5752` |
| Status parcela | **`pago`** · `paid_at=2026-12-08` · `totalPaid=5` · `totalPending=0` |
| Bank ID | `01M9BK84G00595VKKAEVFGJ7CT` |
| Referência | `654367FFC8AC3DBB0B1CFD54E7` |
| Nosso número | `363078119` |
| Valor | R$ 5,00 |
| Status bancário (GET `purpose=status`) | **PAID** · `paymentType=PIX` · `paymentAmount=5.00` · `paymentDate=2026-12-08` |
| Pix payment id | `E18236120202612081956s100437c57b` |
| Conta financeira | **Conta C6** `7b8663bb-8520-42d5-aa62-f2a30ec84464` |
| `bank_charges` | 1 cobrança · status **PAID** · digitable 47 · barcode 44 |
| Linha digitável / código de barras | **preservados** |
| Pix EMV local (`pixCopyPaste`) | **vazio** (apagado por sync GET antes do patch; não restaurado por UPDATE manual) |
| Lançamentos financeiros | **1** — `cash_movements` `9d57f820-338a-4234-9e97-14455d80f490` |
| Origem da baixa | **consulta protegida** (settle via `GET /api/banking/c6/charges` sem `purpose=status`), não webhook de baixa |
| `settlement_enabled` / reconciliação automática | **Desligada** |
| `emission_enabled` | **false** |
| Webhook cadastrado no banco | sim · `lastReceivedAt` / `lastProcessedAt` ≈ `2026-12-08T20:21:07Z` |
| Allowlist liquidação | só receipt `567dd13c-…` (017) |
| `C6_BOLEPIX_V2_COMMERCIAL_MODE` | **false** |
| Emissão em lote | permanece recusada nos testes |

POST de emissão na parcela paga responde `Parcela já está paga.` (sem reemitir).

---

## 3. Operações concluídas antes da queda de energia

1. Emissão homologada do Bolepix V2 L92 R$ 5,00 (contrato 017).
2. Pagamento Pix real (08/12/2026 16:56:55).
3. Publish `f383c5f5` com conciliação V2 + allowlist de settlement.
4. Baixa financeira única do 017:
   - `settlement.duplicate=false`
   - `cashMovementId=9d57f820-338a-4234-9e97-14455d80f490`
   - mensagem: “Parcela baixada pelo boleto C6.”
5. Idempotência imediata (segunda chamada):
   - `settlement.duplicate=true`
   - mesmo `cashMovementId`
   - `receiptUpdated=false`
   - mensagem: “Pagamento C6 já conciliado.”
6. Draft local do merge de preservação em `c6BolepixV2Persist.ts` (ainda não commitado).

---

## 4. Operações concluídas após a retomada

1. Recuperação de contexto (git, deploy, evidências, relatório parcial).
2. Auditoria RO Production do 017 — **Cenário A**.
3. Confirmação UI: entradas/saldo +R$ 5,00.
4. `GET purpose=status` — PAID/Pix sem gravar caixa (`settlement=null`).
5. **Não** repetiu settle (evita duplicidade; idempotência já comprovada antes da queda).
6. Carnê PDF SV LOTES: HTTP **200** · `application/pdf` · 26112 bytes · `%PDF` · `X-Carne-Incomplete=0`.
7. Endpoint WhatsApp carnê: HTTP 200 · URL gerada · **sem envio** de mensagem.
8. PDF oficial C6 API: HTTP **406** `application/problem+json` (inalterado).
9. Commit `43419ecd` — preservação de Pix/linha/código/nosso número/`pdf` em update.
10. Testes obrigatórios reexecutados (OK).
11. Publish controlado do patch de preservação (ver seção SHA/deploy).
12. Este relatório.

---

## 5. Situação financeira do 017

- Parcela **paga**.
- Valor efetivamente recebido: **R$ 5,00**.
- Data de pagamento local/bancária: **2026-12-08**.
- Quantidade de lançamentos financeiros C6 vinculados à baixa: **1** (`9d57f820-…`).
- Sem evidência de lançamento duplicado nesta retomada.
- O +R$ 5,00 do módulo financeiro corresponde à liquidação do 017.

---

## 6. Evidência de idempotência

| Chamada | Resultado |
|---|---|
| 1ª settle (antes da queda) | `duplicate=false` · `receiptUpdated=true` · cash `9d57f820-…` |
| 2ª settle (antes da queda) | `duplicate=true` · `receiptUpdated=false` · mesmo cash |
| Retomada | Sem nova settle; estado local permanece `pago` + 1 movimento |

Suites simuladas de settlement/webhook/guard: OK (não baixam fora da allowlist; pagamento já conciliado não rebaixa).

---

## 7. Webhook

| Item | Estado |
|---|---|
| Cadastro no C6 | Sim |
| Reconciliação automática | **Desligada** |
| `lastReceivedAt` / `lastProcessedAt` | 08/12/2026 ~20:21Z |
| Homologação real de baixa via webhook V2 | **Não declarada** — baixa do 017 veio da consulta protegida |
| OpenAPI / `payments[]` | Continua no caminho de listagem; GET unitário omite payload completo |

Não foi emitido novo boleto para forçar webhook.

---

## 8. PDF e carnê

| Artefato | Resultado |
|---|---|
| PDF oficial C6 API | **406** · correlation `a66e995c8c1b05ad-IAD` |
| Carnê SV LOTES PDF | **OK** (download) |
| Linha digitável / código de barras no carnê | Presentes (47/44) |
| QR / Pix EMV no carnê 017 | Ausente localmente (campo vazio pós-sync anterior) |
| UI `carneReady` | `false` (parcela PAID não entra em printable; download direto ainda funciona) |
| Rotulagem | Carnê SV LOTES ≠ PDF do aplicativo C6 |

---

## 9. Patch de preservação (`c6BolepixV2Persist.ts`)

Comportamento:

- Em update de `c6_bolepix_official`, mantém digitable/barcode/our_number/pix_*/pdf_sha256 se o GET vier sem o campo.
- Em update de `bank_charges`, mesma lógica para barcode/digitable/our_number/pix/pdf_url.
- Não promove PAID em `bank_charges` fora da RPC de baixa.

Estado: testado em suite simulada · commitado `43419ecd` · publicado de forma controlada nesta retomada.

**Limitação residual do 017:** o Pix EMV já estava `null` no banco local; o merge evita nova perda, mas **não recria** valor apagado. Restauração só com dado oficial do C6 (create/list) em sync futura — sem UPDATE manual.

---

## 10. SHA e deployment vigente

| Momento | SHA | Deployment |
|---|---|---|
| Antes da queda (liquidação) | `f383c5f5` | `dpl_AdKrGhqFxEC6rcRf7F9gyfpStfb2` Ready |
| Após retomada (preservação) | `43419ecd` | `dpl_AZQywDNgaqSh419V1AzarBEMyXEW` · Ready · `https://sv-lotes-vercel-25odhs9s2.vercel.app` · alias `www.svlotes.com.br` |

`build-info.gitSha` costuma aparecer `unknown` em deploy CLI; o commit efetivo do patch é `43419ecd48bafff5444a77ad4473f85048502295`.

---

## 11. Testes realizados na retomada

| Suite | Resultado |
|---|---|
| `mandatory-c6-bolepix-v2-tests` | OK |
| `mandatory-c6-sale-carne-tests` | OK |
| `mandatory-c6-settlement-guard-tests` | OK |
| `mandatory-c6-webhook-tests` | OK |
| `mandatory-c6-emission-settlement-tests` | OK |
| Carnê PDF Production (017) | OK |
| PDF oficial C6 Production | 406 (esperado) |
| Consulta `purpose=status` 017 | PAID / Pix / sem settle |

---

## 12. Pendências reais

1. Resposta/correção C6 para PDF API 406.
2. Homologação **real** de webhook V2 com evidência de processamento de baixa (sem emitir novo boleto sem autorização).
3. Restauração do Pix EMV local do 017 apenas via sync oficial (quando o banco devolver o campo ou via artefato de create ainda disponível) — sem UPDATE manual.
4. Manter `COMMERCIAL_MODE=false` até autorização explícita.
5. Manter emissão comercial / lote / Daniel desligados.
6. Procedimento Daniel permanece o checklist multiempresa com credenciais **próprias** (já documentado no relatório de liquidação).

---

## 13. Procedimento de ativação do Daniel (preparado — não executar)

Empresa: **R R NEGOCIOS & SERVICOS LTDA** (nunca S.V Topografia).

1. Credenciais C6 próprias (Client ID/Secret, certificado, chave).
2. Pix EVP próprio.
3. Conta financeira C6 própria.
4. Teste de conexão.
5. Webhook com token da própria integração.
6. Admin liga só `emission_enabled` dessa empresa.
7. Teste controlado simbólico **somente com autorização específica**.
8. Só então avaliar `settlement_enabled` / `webhook_enabled`.

Proibido reutilizar EVP, certificado ou Conta C6 da S.V Topografia.

---

## 14. Conclusão

A retomada recuperou o trabalho existente sem duplicar financeiro. A homologação da **liquidação real do 017** está **concluída e estável (Cenário A)**. O patch de preservação oficial foi fechado e publicado de forma controlada.  
Webhook real de baixa, PDF API e Pix EMV local residual do 017 permanecem abertos.  
**Parecer para ativação comercial individual do Daniel: NÃO APTO.**
