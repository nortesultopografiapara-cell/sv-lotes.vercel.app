# SEC.AUTH.03A — fechamento antes do Preview

HEAD anterior: `b3a395b77a78e427792e73f122af57f199ac2e05`.

Efeito externo real só abre quando `VERCEL_ENV` é exatamente `production` e a URL e as duas chaves apontam para `aezktedncttwpqeunjej`. Preview, Development, ambiente ausente, ambiente desconhecido e credencial divergente ficam fechados. As rotas de diagnóstico, a recuperação Menezes/Canaã, a conciliação Inter e os crons de exportação passam por esse mesmo bloqueio antes do trabalho.

`isPlatformAdmin` continua na interface e no menu. Nas decisões de servidor de split, liberação de lote, baixa manual, WhatsApp de cobrança, corretor, Pix C6, assinatura interna, proprietário e faturamento da empresa, o atalho de plataforma exige `SUPER_ADMIN` exato. O papel da empresa continua `ADMIN`, `COMPANY_ADMIN` ou `ADMIN_EMPRESA`.

Ainda aceitam alias, só como navegação ou exibição: `isMasterConsoleRole`, `canViewEnterpriseValues` e a lista `ENTERPRISE_ADMIN_ROLES`. Isso não foi estreito porque a mesma lista alimenta menus. `companyPrimaryAdmin` continua tratando o alias como plataforma para impedir que ele vire administrador primário da empresa.

O precheck corrigido permanece na worktree de segurança, como `sec01b1_production_readonly_v3`.
