-- Encerra o download público dos PDFs legados: company-assets e contracts deixam de ser públicos.
--
-- Pré-requisitos (conferidos antes de aplicar):
--   1. 20261223120000 aplicada; código que grava imagens em company-public-assets publicado.
--   2. /api/admin/public-assets/migrate executado: imagens copiadas (SHA-256 igual) e
--      companies.logo_url / brokers.avatar_url sem URL pública de company-assets.
--   3. Cópias privadas dos PDFs legados conferidas (legacy_public_document_copies).
--
-- Efeito: URLs /object/public/company-assets/... e /object/public/contracts/... passam a responder
-- 400/404. O servidor continua lendo pela service role. Links /object/sign/ já emitidos seguem
-- válidos até expirar (a assinatura do link não depende do bucket ser público).
-- Nenhum objeto é movido ou excluído.

BEGIN;

UPDATE storage.buckets
SET public = false
WHERE id IN ('company-assets', 'contracts')
  AND public IS DISTINCT FROM false;

COMMIT;

-- ROLLBACK (reabre o download público; só com autorização expressa):
-- UPDATE storage.buckets SET public = true WHERE id IN ('company-assets', 'contracts');
