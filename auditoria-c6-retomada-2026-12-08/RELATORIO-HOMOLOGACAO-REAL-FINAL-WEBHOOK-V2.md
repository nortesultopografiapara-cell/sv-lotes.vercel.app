# Relatório — homologação real final do webhook C6 V2

**Data da auditoria:** 08/12/2026, após confirmação do administrador (pagamento Nubank 18:46:46 BRT e crédito visualizado no app C6 às 18:51).  
**Modo:** leitura. Nenhum POST de emissão, nenhuma venda nova, nenhuma baixa manual, nenhum sweep e nenhum reprocessamento de webhook.  
**Parecer de ativação individual da R R NEGÓCIOS & SERVIÇOS LTDA:** **NÃO APTO**.

## SHA e deployment vigentes

| Item | Valor confirmado |
|---|---|
| SHA Git | `b48fd5b448ebcd60c4192c08043d5295522e7946` (`b48fd5b4`) |
| Deployment | `dpl_HyLpu6tbRshpa5tqNk2pHjwjtipx` |
| Estado | Ready, target production |
| Alias | `https://www.svlotes.com.br` |
| Host do deploy | `sv-lotes-vercel-k1ajpbsp8.vercel.app` |
| `/api/build-info` | `vercelEnv=production`, `vercelUrl` igual ao host acima; `gitSha` continua `unknown` (campo não preenchido no build) |

## 1. Pagamento e correlação oficial do contrato 018

O extrato citado pelo administrador (duas entradas Pix de R$ 5,00 de Severino, total R$ 10,00) é compatível com **dois títulos distintos**. A conciliação desta auditoria usa identificador bancário, referência externa e id Pix da API, não valor nem nome.

| Campo | Contrato 018 |
|---|---|
| Empresa | S.V TOPOGRAFIA E PROJETO LTDA |
| Lote | Mundo Novo QD 05 LT 91 |
| Contrato | `000000018/2026` |
| Sale | `2b50477d-fd4b-4650-bb29-fcce5210e306` |
| Recebível | `aa35f316-d8bc-4efc-ba09-bebad1684782` |
| Bank ID | `01M9BSR5TRQX5ATNXME6VSCCSD` |
| Referência externa | `A09E4BE3EE9F738DC859B936C3` |
| Nosso número | `363146687` |
| Valor | R$ 5,00 |
| Vencimento registrado | 08/12/2026 |
| Consulta oficial `purpose=situation` | HTTP 200, `bankStatus=PAID`, `settled=false`, `emitted=false` |
| Consulta `purpose=status` (settle desligado) | `settlement=null` |
| Pagamento oficial na API | `paymentType=PIX`, `paymentAmount=5.00`, `paymentDate=2026-12-08`, `externalPaymentId=E18236120202612082146s10984ff2db` |
| Crédito no app C6 | confirmado pelo administrador às 18:51 BRT |
| Horário informado do Pix | 08/12/2026 18:46:46 BRT |

O outro Pix de R$ 5,00 permanece no contrato **017** (`01M9BK84G00595VKKAEVFGJ7CT` / `654367FFC8AC3DBB0B1CFD54E7`), já liquidado antes deste teste. Não foi reprocessado.

## 2. Webhook — a baixa automática não ocorreu

Cadeia esperada: C6 → webhook SV LOTES → consulta oficial → liquidação → lançamento.

Cadeia observada: C6 **PAID** → **nenhum evento novo** no receptor → recebível **pendente** → **nenhum** lançamento.

| Evidência | Resultado |
|---|---|
| Painel webhook | cadastrado; reconciliação automática **Desligada** |
| Último evento recebido | `2026-12-08T20:21:07.716948Z` (17:21 BRT) |
| Último processamento | `2026-12-08T20:21:07.454Z` |
| Pagamento 018 | 18:46 BRT, **depois** do último evento |
| `lastError` | null |
| Logs runtime Vercel do deployment | 0 registros no intervalo consultado (lacuna de observabilidade, não prova de entrega) |
| Recebível 018 | `pendente`, `paid_at=null`, `totalPaid=0` |
| `bank_charges` local | `REGISTERED` / `paidAt=null` |
| Conta financeira da parcela | Conta C6 `7b8663bb-8520-42d5-aa62-f2a30ec84464` (vínculo correto, sem baixa) |
| QR / carnê | carnê `carne_ready`; QR ainda oferecido porque a cobrança local não está PAGO |

`WEBHOOK_ONLY_SETTLEMENT` estava ativo neste deploy: a consulta `purpose=status` devolveu `settlement=null` mesmo com `bolepix.settleCash=true` e status `PAID`. O recebível continuou pendente. A baixa **não** veio de consulta administrativa nem de sweep.

**Causa raiz:** evento não recebido. Não há registro posterior a 17:21 BRT, não há HTTP do receptor para o 018, não há rejeição, falha de autenticação, correlação ou persistência de um evento deste pagamento. O banco está pago; o SV LOTES não foi notificado.

Não foi feita baixa manual para encobrir essa falha. Nenhuma correção foi publicada.

## 3. Financeiro e idempotência

- Não existe lançamento de caixa deste recebível: status pendente e total pago 0.
- Idempotência deste pagamento **não foi exercida em Production** (não houve reenvio real). A proteção de duplicidade segue coberta pelos testes isolados já existentes (`C6_SETTLEMENT_GUARD_OK` e suíte de webhook), sem reproduzir o evento real.
- Dashboard, Financeiro, Cobranças e mapa continuam com o lote 91 vendido e a parcela em aberto. Isso é o estado verdadeiro do sistema, não uma liquidação.

## 4. Separação dos contratos

| Contrato | Papel | Estado nesta leitura |
|---|---|---|
| 000000012/2026 | V1 Araguaia R$ 10, pago no Nubank, baixa SV pendente | não consultado de novo e não baixado |
| 000000016/2026 | V2 sem Pix, R$ 10, LT 93 | parcela pendente; cobrança local `FAILED`; fora da allowlist; sem POST |
| 000000017/2026 | Bolepix R$ 5, LT 92 | `pago` em 08/12, charge `PAID`, bank id próprio; não reprocessado |
| 000000018/2026 | objeto deste teste | banco `PAID`, SV LOTES ainda pendente |

## 5. PDF oficial e carnê

| Item | Situação |
|---|---|
| PDF oficial C6 | GET do recebível 018 → SV HTTP 422; banco **HTTP 406** `application/problem+json`; `looksLikePdf=false`; correlation `a66f04558a6b6124-IAD` |
| App C6 | administrador informou PDF no aplicativo; isso não substitui o endpoint |
| Carnê SV LOTES | pronto, com EMV, linha digitável, código de barras e QR oficiais da emissão 201 |
| Após liquidação | a trava de QR para cobrança PAGO não pôde ser observada no 018 porque a parcela não foi liquidada |

O HTTP 406 é pendência **não impeditiva** de emissão e de recebimento Pix. Impede só o PDF oficial via API. O carnê próprio atende a operação de cobrança enquanto o 406 permanecer, desde que não seja apresentado como PDF do C6.

## 6. Vencimento 15/12 gravado como 08/12

Pedido: 15/12/2026 em `first_installment_due_date`. Gravado e enviado ao C6: **08/12/2026**.

Causa no fluxo de venda, não no banco: em pagamento único futuro, `buildSaleEditFinancePayloads` define o vencimento com `down_payment_due_date` e, se vazio, usa a data UTC do dia (`saleEditFinanceRecalc.ts`). O campo `first_installment_due_date` só entra no ramo parcelado. O payload desta venda não enviou `down_payment_due_date`. O `due-date-edit` posterior respondeu `NOT_DUE_ONLY` porque a venda não tinha data anterior para classificar mudança. O C6 devolveu a mesma data enviada.

A cobrança paga **não foi alterada**. Correção preparada, não aplicada e não publicada: no ramo de pagamento único futuro, usar `first_installment_due_date` quando `down_payment_due_date` estiver vazio, com teste isolado, sem novo boleto.

## 7. Flags

| Flag | Estado |
|---|---|
| Emissão comercial global | desligada (`emissionEnabled=false`, status DRAFT) |
| Emissão em lote | desligada |
| `C6_BOLEPIX_V2_COMMERCIAL_MODE` | `false` (compilado) |
| Allowlist de emissão e liquidação | somente o recebível 018 |
| Sweep | desligado no código deste SHA |
| Liquidação por consulta | bloqueada (`WEBHOOK_ONLY_SETTLEMENT`) |
| Webhook no banco | cadastrado |
| Credenciais / EVP | não alteradas |
| Daniel | não ativado |

## 8. Ativação individual do Daniel

A orientação do C6 (cada empresa habilita a API na própria conta, sem nova homologação bancária) não dispensa o gate do SV LOTES. Hoje a emissão real exige allowlist compilada de empresa, integração e recebível, ou `COMMERCIAL_MODE=true` no código. As flags `emission_enabled` / `webhook_enabled` / `settlement_enabled` existem por integração, mas **não bastam** com o modo comercial desligado. Ativar a R R NEGÓCIOS exigiria deploy. Credenciais da S.V Topografia não podem ser reutilizadas.

Procedimento futuro, só depois de B e D aprovados e de um modo comercial por empresa sem UUID no código:

1. Conta C6, client id, secret, certificado, chave privada e Pix EVP exclusivos da R R NEGÓCIOS.
2. Conta financeira própria no SV LOTES, ligada só a essa integração.
3. Webhook com token dessa integração.
4. Ligar emissão, webhook e liquidação somente nessa empresa.
5. Homologar um recebível de valor baixo dessa empresa antes de uso comercial.
6. Manter emissão em lote desligada.

## 9. Classificação

| Critério | Resultado |
|---|---|
| A. Emissão e recebimento bancário | **APTO** — HTTP 201, Pix pago, crédito confirmado, id `E18236120202612082146s10984ff2db` |
| B. Baixa automática pelo webhook | **NÃO APTO** — evento não chegou; parcela segue pendente |
| C. Integridade e idempotência | **PARCIAL** — nenhum lançamento duplicado porque não houve baixa; idempotência real deste Pix não foi exercida |
| D. Vencimento contratual | **NÃO APTO** — 15/12 virou 08/12 na geração da parcela |
| E. Carnê e PDF | carnê **apto** com dados oficiais; PDF API **406**, não impeditivo de Pix |
| F. Isolamento multiempresa | desenho por integração existe; ativação ainda depende de código |
| G. Ativação comercial individual do Daniel | **NÃO APTO** |

Pendência impeditiva: webhook não liquidou o 018 e o vencimento único futuro ignora a data contratual.  
Pendência não impeditiva: PDF oficial HTTP 406.
