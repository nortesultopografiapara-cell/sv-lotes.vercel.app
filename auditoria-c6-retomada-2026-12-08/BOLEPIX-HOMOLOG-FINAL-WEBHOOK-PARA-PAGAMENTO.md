# BOLEPIX EMITIDO — AGUARDANDO PAGAMENTO MANUAL DO ADMINISTRADOR

**Data/hora emissão (UTC):** 2026-12-08T21:42:58.194Z  
**Empresa:** S.V TOPOGRAFIA E PROJETO LTDA  
**Objetivo:** homologação real final do webhook V2 (baixa automática sem consulta/sweep)

## Identificadores SV LOTES

| Campo | Valor |
|---|---|
| Empreendimento | Chacreamento Mundo Novo |
| Lote | QD 05 · LT 91 (`70cd8ee5-9092-4d2b-8832-e836728a0dea`) |
| Pagador | SEVERINO JOSE DE FRANÇA (`0dae2fc7-03b5-4399-8e05-85dbd5aff783`) |
| Sale ID | `2b50477d-fd4b-4650-bb29-fcce5210e306` |
| Contrato | **000000018/2026** (`adc4ea63-28b4-49f5-8a3d-c79952e97985`) |
| Recebível (allowlist) | `aa35f316-d8bc-4efc-ba09-bebad1684782` |
| Conta financeira | Conta C6 `7b8663bb-8520-42d5-aa62-f2a30ec84464` |
| Integração | `b5cc1de3-172b-4926-a528-36cebc14db51` |
| Identificação | HOMOLOGAÇÃO FINAL C6 — WEBHOOK V2 |

## Evidência da emissão (único POST)

| Campo | Valor |
|---|---|
| HTTP banco | **201** |
| Outcome SV | succeeded / emitted=true / duplicate=false |
| Identificador bancário | `01M9BSR5TRQX5ATNXME6VSCCSD` |
| Referência externa | `A09E4BE3EE9F738DC859B936C3` |
| Nosso número | `363146687` |
| Valor | R$ 5,00 |
| Vencimento na cobrança | **08/12/2026** |
| Linha digitável | `33690.00041 62729.340364 31466.871535 5 16540000000500` |
| Código de barras | `33695165400000005000000462729340363146687153` |
| Trace ID | `dc6614f8-bc22-447d-a345-1e262a6bd909` |
| bank_charges | `ce60e976-ee5c-4e99-944b-cfa47ec6b9a5` (REGISTERED) |

### Pix copia e cola oficial

```
00020101021226990014br.gov.bcb.pix2577qrcode.c6pix.com/qrs1/v2/cobv/01jHP76bcbBxGwwNsxd0XreELQITm9wNYiRuMpn7lt4Tnnl52040000530398654045.005802BR5922NORTE & SUL TOPOGRAFIA6011Parauapebas62070503***6304A102
```

## Carnê SV LOTES

- Estado: `carne_ready`
- Venda: `2b50477d-fd4b-4650-bb29-fcce5210e306` (Cobranças / carnê C6 no sistema)

## Deploy vigente desta etapa

| Item | Valor |
|---|---|
| SHA | `b48fd5b4` |
| Deployment | `dpl_HyLpu6tbRshpa5tqNk2pHjwjtipx` |
| Production | https://www.svlotes.com.br |

## Controles ativos no teste

- Allowlist de emissão/liquidação: **somente** receipt `aa35f316-…`
- Contratos 012 / 016 / 017: preservados e fora da allowlist
- Emissão comercial global: desligada
- Emissão em lote: desligada
- Sweep allowlist: desligado
- Liquidação por consulta GET: desligada (`WEBHOOK_ONLY_SETTLEMENT`)
- Webhook C6: cadastrado; reconciliação automática da config: Desligada
- PDF oficial C6: pendência HTTP 406 documentada (não fabricar)

## Observação de vencimento

Solicitado 15/12/2026. A parcela foi gerada com `due_date=2026-12-08`. O fluxo oficial `due-date-edit` recusou a alteração (`NOT_DUE_ONLY`). A emissão seguiu com o vencimento oficial da parcela para não duplicar POST. O Pix/boleto de R$ 5,00 permanece válido para pagamento imediato.

## Próximo passo (administrador)

1. Pagar **R$ 5,00** no app Nubank com o **Pix copia e cola** acima (ou boleto).
2. Confirmar neste chat que o pagamento foi concluído.
3. Não pedir baixa manual, consulta com settle, nem sweep.

Após a confirmação, a auditoria será somente leitura para comprovar webhook → PAID → liquidação automática → um lançamento financeiro.
