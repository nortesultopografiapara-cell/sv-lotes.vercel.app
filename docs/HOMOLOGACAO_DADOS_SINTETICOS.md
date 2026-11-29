# Plano de dados sintéticos para homologação dos módulos

Este plano não cria registros. A criação depende de autorização específica.
As empresas e as nove contas já existentes permanecem. Nada aqui aponta para Production.
O executor `scripts/develop/plan-homolog-synthetic-data.ts` imprime este plano por padrão.
A escrita foi implementada e só abre com autorização explícita no Develop.

## Efeito externo

Os registros futuros ficam nas empresas de homologação, que continuam com
`is_test_company=true` e `active=false`. A ativação visual do workspace é um
passo separado e também não está autorizada neste arquivo.
Não recebem chave Asaas, Inter, C6, WhatsApp ou Resend. Não entram em cron.
Clientes usam apenas `@homolog-sv.example.invalid` e documentos sintéticos
reservados abaixo, que não são CPF nem CNPJ de pessoa real.

## Empresas

| Nome | Id |
|---|---|
| SV HOMOLOGAÇÃO A | `a1a1a1a1-a1a1-41a1-81a1-a1a1a1a1a1a1` |
| SV HOMOLOGAÇÃO B | `b2b2b2b2-b2b2-42b2-82b2-b2b2b2b2b2b2` |

## Conjunto A

| Registro | Id | Situação | Valor |
|---|---|---|---|
| Empreendimento | `d4000001-0000-4000-8000-000000000001` | fictício | — |
| Quadra | `d4000002-0000-4000-8000-000000000002` | Quadra 01 | — |
| Lote disponível | `d4000011-0000-4000-8000-000000000011` | disponível | 80.000,00 |
| Lote reservado | `d4000012-0000-4000-8000-000000000012` | reservado | 90.000,00 |
| Lote vendido | `d4000003-0000-4000-8000-000000000003` | vendido | 100.000,00 |
| Cliente | `d4000004-0000-4000-8000-000000000004` | fictício | — |
| Venda | `d4000005-0000-4000-8000-000000000005` | do lote vendido | 100.000,00 |
| Contrato | `d4000006-0000-4000-8000-000000000006` | não enviado para assinatura externa | 100.000,00 |
| Parcela paga | `d4000008-0000-4000-8000-000000000008` | paga, lançamento interno | 20.000,00 |
| Parcela pendente | `d4000007-0000-4000-8000-000000000007` | pendente, vencimento futuro | 40.000,00 |
| Parcela vencida | `d4000009-0000-4000-8000-000000000009` | pendente com vencimento anterior | 40.000,00 |
| Movimento de caixa | `d400000a-0000-4000-8000-00000000000a` | entrada interna da parcela paga | 20.000,00 |

O corretor reutilizado é a conta já existente `c3000005-0000-4000-8000-000000000005`.
O cadastro em `brokers`, se for criado, usa o id `d4000013-0000-4000-8000-000000000013`
e não cria usuário novo.

Totais esperados da empresa A: 1 lote disponível, 1 reservado, 1 vendido,
valor vendido 100.000,00, recebido 20.000,00, a receber 80.000,00,
inadimplência 40.000,00, saldo de caixa 20.000,00.

## Conjunto B

Os ids usam o prefixo `d500` com os mesmos sufixos. Os valores são outros,
para o isolamento aparecer na leitura:

| Registro | Valor |
|---|---|
| Lote disponível | 70.000,00 |
| Lote reservado | 75.000,00 |
| Lote vendido | 85.000,00 |
| Venda e contrato | 85.000,00 |
| Parcela paga e movimento | 15.000,00 |
| Parcela pendente | 35.000,00 |
| Parcela vencida | 35.000,00 |

A empresa B não ganha corretor novo. A venda B fica sem `broker_id`.
Totais esperados da empresa B: recebido 15.000,00, a receber 70.000,00,
inadimplência 35.000,00, saldo de caixa 15.000,00, corretores 0.

## Ordem de criação

1. Empreendimento da empresa, sem integração bancária.
2. Quadra do empreendimento.
3. Três lotes com geometria pequena e fictícia, área declarada de 250 m², sem memorial SIGEF real.
4. Cliente fictício da empresa.
5. Corretor da empresa A, reutilizando a conta existente.
6. Venda do lote vendido para o cliente.
7. Contrato de teste marcado como não enviado para assinatura externa.
8. Três parcelas: paga, pendente e vencida.
9. Um movimento de caixa interno ligado à parcela paga, sem Pix e sem boleto.

## Consistência

- A soma das três parcelas é o valor da venda.
- O movimento de caixa é igual à parcela paga e não existe para as outras duas.
- O lote vendido aponta para a venda. Os outros dois lotes não têm venda.
- Cada linha carrega somente o id da própria empresa.
- Nenhuma chamada de gateway, e-mail ou WhatsApp.

## Isolamento

Uma leitura autenticada como administrador A enxerga os ids `d400*` e não os `d500*`.
O administrador B enxerga o inverso. Usuário comum, corretor e proprietário não
criam corretor na outra empresa.

## Idempotência e limpeza

Inserir somente quando o id reservado ainda não existe. Não atualizar linha de outra empresa.
Apagar somente pelos ids desta página, nesta ordem: movimento de caixa, parcelas,
contrato, venda, lotes, quadra, empreendimento, cliente e o corretor `d4000013`.
Não apagar as empresas nem as nove contas. Não usar nome parcial nem domínio de e-mail como filtro.

## Executor

`npx tsx scripts/develop/plan-homolog-synthetic-data.ts` imprime a contagem e termina.
A escrita existe no mesmo script, com `--write`, o ref `hoynysmynxncdlptuzub` e a variável
`HOMOLOG_SYNTHETIC_WRITE=authorized`. Ela insere pelo id reservado, não faz upsert
e só atualiza o lote vendido sintético para apontar a venda. A quadra reservada
não vira um quarto lote: no GIS a quadra é `blocks.block_name`.
Esse modo não foi executado nesta etapa.
