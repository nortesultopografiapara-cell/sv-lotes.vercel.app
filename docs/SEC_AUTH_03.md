# SEC.AUTH.03 — isolamento local do hotfix

Base publicada: `c316aa7154689e0c17aa32b04b830130c3fb9ee2`.
HEAD anterior desta complementação: `502fb45588027a98ee979af3b64039a33428e4aa`.

O guardião foi extraído dos commits `e6e7c79`, `42fee63` e `10408ac`. Esses commits não foram aplicados por inteiro. O `next.config` executa `scripts/env/assert-deployed-supabase-project.ts` por `tsx` e não importa TypeScript do guardião.

Production aceita somente `aezktedncttwpqeunjej`. Preview e Development aceitam somente `hoynysmynxncdlptuzub`. O projeto `zumwvcxgrpxggyxomzic` é recusado em qualquer ambiente. Credencial ausente, marcador `[SENSITIVE]`, papel trocado e URL divergente da chave falham antes de qualquer sonda. Os testes negativos usam chave fictícia e sonda simulada. Não há consulta a Production.

Fora de `VERCEL_ENV=production`, Asaas, Inter, C6, e-mail, WhatsApp e os três crons de cobrança ou lembrete ficam fechados, inclusive sandbox. Na Production da Vercel o fluxo publicado permanece. Processo sem `VERCEL_ENV` e sem `NODE_ENV` não ganha bloqueio novo, para os testes que simulam o provedor sem serem um deploy. Esta homologação não chama sandbox real.

## Sessão antes do cliente privilegiado

`GET`, `POST` e `PATCH` de `/api/company-admins` recusam a sessão antes de `createAdminSupabase`. A leitura do perfil continua sendo só a decisão de autorização. A gravação continua depois dessa decisão.

## Aliases

`isPlatformAdmin` ainda aceita `MASTER_ADMIN`, `MASTER-ADMIN` e `SUPER_MASTER`. As rotas novas de plataforma usam `isServerPlatformAdminRole`, que exige `SUPER_ADMIN`.

Cadeia que ainda aceita alias:

- `lib/rolePermissions.ts` usa o helper para menu, valores do empreendimento, GIS, proprietários e split.
- `lib/finance/revenueSplit/permissions.ts` e `resolveAsaasWallet.ts` aceitam o alias na decisão de split e carteira.
- `lib/finance/releaseLotService.ts` e `lib/finance/manualReceiptMarkPaid.ts` aceitam o alias na liberação de lote e na baixa manual.
- `lib/charges/chargeWhatsAppBatch.ts`, `lib/brokerDelete.ts`, `lib/brokerCommissionAccess.ts` e `lib/banking/c6/c6BolepixV2PixKey.ts` também aceitam.
- A interface usa o mesmo helper em empresas, mapa, logs, dashboard de corretores e no guarda visual do master.

Não há chamada direta desses helpers financeiros em `app/api` com os nomes `releaseLot` ou `manualReceiptMarkPaid`. Isso não elimina o caminho: página e serviço de servidor ainda podem chamá-los. O controle efetivo nesses caminhos continua sendo o alias, não o papel exato.

`/api/sales/[saleId]/termination-document` e a conciliação temporária Inter passaram a exigir o papel exato. A conciliação já exigia `SUPER_ADMIN`; a chamada ao helper de alias foi removida.

## JWT inativo

O middleware e os handlers privilegiados recusam perfil diferente de `ACTIVE`. Isso não revoga o JWT no PostgREST. Um token antigo de usuário inativo ainda pode chegar ao banco se a policy não consultar o status. Essa contenção continua fora deste hotfix.

## O que esta etapa não faz

Não publica, não altera Production, não instala SQL e não coloca proposta de migration neste hotfix. O precheck corrigido permanece na worktree `sv-lotes-security-users-privilege`.
