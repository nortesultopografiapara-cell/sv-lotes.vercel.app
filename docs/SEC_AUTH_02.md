# SEC.AUTH.02 — complemento local do hotfix de autenticação

A publicação em Preview não está autorizada por este documento.

## Correções

- `GET /api/setup` exige sessão, `SUPER_ADMIN` exato e perfil `ACTIVE` antes da service role. A resposta é `{ ok: true }` ou erro, sem estrutura da tabela.
- `POST /api/super-admin/change-password` não aceita e-mail literal nem `is_super_admin`. A senha atual é confirmada por autenticação efêmera e a gravação usa somente o id da sessão.
- Aliases `MASTER_ADMIN`, `MASTER-ADMIN` e `SUPER_MASTER` não passam nas autorizações de plataforma alteradas neste hotfix.
- Status vazio ou diferente de `ACTIVE` e `INACTIVE` é recusado nas rotas privilegiadas alteradas. Falha de consulta não executa a operação.
- O middleware devolve 401 JSON nas rotas administrativas listadas quando não há sessão. Login, portal, assinatura pública e consulta pública de empresa permanecem públicos.

## Fora deste hotfix

- Policies de usuário inativo no PostgREST continuam em etapa SQL separada. Um JWT antigo não foi revogado globalmente.
- `isPlatformAdmin` permanece para menu e para módulos financeiros não alterados. Aliases ainda podem aparecer no painel e em regras de rateio, recibo, Asaas, Inter e C6.
- O guardião de projeto Supabase da branch de segurança não foi copiado. A homologação autenticada com rede não foi executada.
