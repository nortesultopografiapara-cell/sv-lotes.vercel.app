# Matriz de homologação dos 17 módulos

A matriz vale depois da massa sintética e da ativação visual autorizadas.
Nesta etapa as duas empresas continuam inativas e sem dados comerciais.
O bloqueio bancário do Develop permanece. Integração real só em mock ou sandbox autorizado.

| Módulo | Abertura | Autorização | Leitura | Operação | Simulado | Isolamento | Sandbox | Não testável agora |
|---|---|---|---|---|---|---|---|---|
| Minha Assinatura | sim | sessão e empresa | assinatura vazia | não contratar | diagnóstico de não faturável | A e B separadas | não | cobrança SaaS real |
| Sócios e Proprietários | sim | papel da empresa | lista da empresa | não alterar sócio real | leitura | A não vê B | não | convite real |
| Configurações | sim | administrador | dados da empresa | não gravar segredo | leitura | por empresa | não | credencial bancária |
| Migração de Dados | sim | administrador | amostra vazia | não importar arquivo real | conferir bloqueio | por empresa | não | carga de produção |
| Financeiro | sim | empresa selecionada | parcelas sintéticas | não baixar de verdade | totais do plano | A não vê B | não | empresa real |
| Cobranças | sim | empresa selecionada | parcelas sintéticas | não emitir | conferir ausência de gateway | A não vê B | não | boleto e Pix |
| Contas financeiras | sim | módulo bancário desligado | 404 esperado | não cadastrar conta | conferir o 404 | por empresa | não | conta real |
| Asaas | sim | módulo desligado | 404 esperado | não criar cobrança | conferir o 404 | por empresa | sandbox futuro | chamada Asaas |
| Inter | sim | módulo desligado | 404 esperado | não criar cobrança | conferir o 404 | por empresa | sandbox futuro | chamada Inter |
| C6 | sim | módulo desligado | 404 esperado | não criar cobrança | conferir o 404 | por empresa | sandbox futuro | chamada C6 |
| Contratos | sim | empresa selecionada | contrato sintético | não assinar externamente | PDF local se a coluna existir | A não vê B | não | assinatura enviada |
| Mapa GIS | sim | empresa | 3 lotes sintéticos | não editar geometria real | abrir o lote | A não vê B | não | memorial SIGEF real |
| Console master | sim | SUPER_ADMIN exato | duas empresas | selecionar empresa | sem impersonação cruzada indevida | escolha explícita | não | empresa real |
| Dashboard | sim | empresa | indicadores do plano | não recalcular produção | totais esperados | A não vê B | não | empresa real |
| Clientes | sim | empresa | 1 cliente fictício | não alterar cadastro real | leitura | A não vê B | não | pessoa real |
| Corretores | sim | administrador da própria empresa | conta reutilizada em A e vazio em B | cadastro só simulado | 403 fora da empresa | A não cria em B | não | usuário novo |
| Sincronização Offline | sim | sessão | fila local vazia | não sincronizar produção | conferir ausência de pendência externa | por sessão | não | fila de empresa real |

Homologação funcional completa continua dependente dos dados persistidos.
Esta matriz é o roteiro, não o resultado.
