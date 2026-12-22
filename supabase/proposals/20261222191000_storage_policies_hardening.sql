-- PROPOSTA (não aplicada em Production). Endurecimento das políticas do Storage.
--
-- Situação lida em Production e Develop (somente leitura, 22/12/2026):
--   * "Liberacao Total Storage": FOR ALL TO public USING (true) WITH CHECK (true) em storage.objects
--     → qualquer portador da chave anon (pública no frontend) lê, grava, sobrescreve e exclui
--       objetos de QUALQUER bucket via API (inclui PDFs assinados, sale-documents, legacy-contracts,
--       company-exports). Políticas permissivas são combinadas por OR: as policies restritivas dos
--       demais buckets ficam sem efeito enquanto esta existir.
--   * company-assets: "Liberar delete/update/upload company assets" para public sem filtro de empresa.
--   * company-assets: "Liberar leitura company assets" (SELECT para public) permite LISTAR pela API
--     contracts/sale-signed/, contracts/saas/ e contracts/sale-physical/ (nomes de contratos).
--   * company-logos: políticas-modelo "Give anon users access to JPG images ..." permitem a anônimos
--     gravar e sobrescrever JPG em public/. O bucket não é usado pelo código.
--   * company-assets é bucket público: contracts/sale-signed/{empresa}/{numero}_{ano}.pdf continua
--     legível por URL pública direta (download público não passa por RLS). Ver nota no final.
--
-- Uso legítimo pelo navegador (autenticado), mapeado no código:
--   * company-assets/{empresa}/logo-*.ext e signature-*.ext (useCompanySettingsForm: upload upsert)
--   * company-assets/{empresa}/brokers/{id}/... (brokerAvatarStorage: list/upload/remove)
--   * sale-documents/{empresa}/...              (SaleDocumentsPanel: upload sem upsert/remove)
--   * logos e avatares são exibidos por getPublicUrl (bucket público, não depende de policy).
--   * uploads via createSignedUploadUrl (token do servidor) não dependem destas policies.
--   Todo o resto (contratos, PDFs assinados, exportações) é gravado e lido pelo servidor com
--   service_role, que ignora RLS.
--
-- Administrador de plataforma personificando empresa grava logo na pasta da empresa
-- personificada: aceitar os mesmos papéis que o frontend (SUPER_ADMIN, MASTER_ADMIN, MASTER-ADMIN,
-- MASTER).

BEGIN;

CREATE OR REPLACE FUNCTION public.storage_actor_is_platform_admin()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.users u
    WHERE u.id = auth.uid()
      AND upper(coalesce(u.role, '')) IN ('SUPER_ADMIN', 'MASTER_ADMIN', 'MASTER-ADMIN', 'MASTER')
  );
$$;

REVOKE ALL ON FUNCTION public.storage_actor_is_platform_admin() FROM public;
GRANT EXECUTE ON FUNCTION public.storage_actor_is_platform_admin() TO authenticated;

DROP POLICY IF EXISTS "Liberacao Total Storage" ON storage.objects;

DROP POLICY IF EXISTS "Liberar delete company assets" ON storage.objects;
DROP POLICY IF EXISTS "Liberar update company assets" ON storage.objects;
DROP POLICY IF EXISTS "Liberar upload company assets" ON storage.objects;
DROP POLICY IF EXISTS "Liberar leitura company assets" ON storage.objects;

DROP POLICY IF EXISTS "Give anon users access to JPG images in folder 1y3lpeg_1" ON storage.objects;
DROP POLICY IF EXISTS "Give anon users access to JPG images in folder 1y3lpeg_2" ON storage.objects;

DROP POLICY IF EXISTS company_assets_tenant_select ON storage.objects;
DROP POLICY IF EXISTS company_assets_tenant_insert ON storage.objects;
DROP POLICY IF EXISTS company_assets_tenant_update ON storage.objects;
DROP POLICY IF EXISTS company_assets_tenant_delete ON storage.objects;
DROP POLICY IF EXISTS sale_documents_signed_contracts_no_client_update ON storage.objects;
DROP POLICY IF EXISTS sale_documents_signed_contracts_no_client_delete ON storage.objects;

-- company-assets pela API só na pasta da própria empresa; a pasta "contracts" nunca é
-- listável nem gravável pelo navegador.
CREATE POLICY company_assets_tenant_select ON storage.objects
  FOR SELECT TO authenticated
  USING (
    bucket_id = 'company-assets'
    AND (storage.foldername(name))[1] <> 'contracts'
    AND (public.storage_actor_is_platform_admin() OR (storage.foldername(name))[1] = (public.current_tenant_id())::text)
  );

CREATE POLICY company_assets_tenant_insert ON storage.objects
  FOR INSERT TO authenticated
  WITH CHECK (
    bucket_id = 'company-assets'
    AND (storage.foldername(name))[1] <> 'contracts'
    AND (public.storage_actor_is_platform_admin() OR (storage.foldername(name))[1] = (public.current_tenant_id())::text)
  );

CREATE POLICY company_assets_tenant_update ON storage.objects
  FOR UPDATE TO authenticated
  USING (
    bucket_id = 'company-assets'
    AND (storage.foldername(name))[1] <> 'contracts'
    AND (public.storage_actor_is_platform_admin() OR (storage.foldername(name))[1] = (public.current_tenant_id())::text)
  )
  WITH CHECK (
    bucket_id = 'company-assets'
    AND (storage.foldername(name))[1] <> 'contracts'
    AND (public.storage_actor_is_platform_admin() OR (storage.foldername(name))[1] = (public.current_tenant_id())::text)
  );

CREATE POLICY company_assets_tenant_delete ON storage.objects
  FOR DELETE TO authenticated
  USING (
    bucket_id = 'company-assets'
    AND (storage.foldername(name))[1] <> 'contracts'
    AND (public.storage_actor_is_platform_admin() OR (storage.foldername(name))[1] = (public.current_tenant_id())::text)
  );

-- sale-documents: documentos contratuais assinados/congelados nunca são alterados nem
-- excluídos pelo navegador (as policies sale_documents_update/delete existentes continuam
-- valendo para os demais arquivos da venda).
CREATE POLICY sale_documents_signed_contracts_no_client_update ON storage.objects
  AS RESTRICTIVE
  FOR UPDATE TO authenticated, anon
  USING (NOT (bucket_id = 'sale-documents' AND (
    name LIKE '%/contracts/signed-final/%' OR name LIKE '%/contracts/signing-documents/%')));

CREATE POLICY sale_documents_signed_contracts_no_client_delete ON storage.objects
  AS RESTRICTIVE
  FOR DELETE TO authenticated, anon
  USING (NOT (bucket_id = 'sale-documents' AND (
    name LIKE '%/contracts/signed-final/%' OR name LIKE '%/contracts/signing-documents/%')));

COMMIT;

-- Não incluído (decisão separada, requer autorização): tornar company-assets privado. Enquanto o
-- bucket for público, os PDFs legados em contracts/ continuam legíveis por URL pública direta para
-- quem conhecer o caminho. Tornar o bucket privado quebra as URLs públicas de logo e avatar gravadas
-- em companies.logo_url e brokers.avatar_url; mover/copiar os PDFs alteraria evidência.
--
-- ROLLBACK SEGURO (não reabre o acesso total): se um fluxo legítimo quebrar, recriar apenas a
-- leitura autenticada ampla do company-assets, mantendo bloqueados anônimos e a pasta contracts:
-- BEGIN;
-- DROP POLICY IF EXISTS company_assets_tenant_select ON storage.objects;
-- CREATE POLICY company_assets_tenant_select ON storage.objects FOR SELECT TO authenticated
--   USING (bucket_id = 'company-assets' AND (storage.foldername(name))[1] <> 'contracts');
-- COMMIT;
--
-- ROLLBACK TOTAL (recria o estado anterior; reabre o acesso total — só com autorização expressa):
-- BEGIN;
-- DROP POLICY IF EXISTS sale_documents_signed_contracts_no_client_delete ON storage.objects;
-- DROP POLICY IF EXISTS sale_documents_signed_contracts_no_client_update ON storage.objects;
-- DROP POLICY IF EXISTS company_assets_tenant_delete ON storage.objects;
-- DROP POLICY IF EXISTS company_assets_tenant_update ON storage.objects;
-- DROP POLICY IF EXISTS company_assets_tenant_insert ON storage.objects;
-- DROP POLICY IF EXISTS company_assets_tenant_select ON storage.objects;
-- DROP FUNCTION IF EXISTS public.storage_actor_is_platform_admin();
-- CREATE POLICY "Liberar leitura company assets" ON storage.objects FOR SELECT TO public USING (bucket_id = 'company-assets');
-- CREATE POLICY "Liberar upload company assets" ON storage.objects FOR INSERT TO public WITH CHECK (bucket_id = 'company-assets');
-- CREATE POLICY "Liberar update company assets" ON storage.objects FOR UPDATE TO public USING (bucket_id = 'company-assets');
-- CREATE POLICY "Liberar delete company assets" ON storage.objects FOR DELETE TO public USING (bucket_id = 'company-assets');
-- CREATE POLICY "Give anon users access to JPG images in folder 1y3lpeg_1" ON storage.objects FOR INSERT TO public
--   WITH CHECK (bucket_id = 'company-logos' AND storage.extension(name) = 'jpg' AND lower((storage.foldername(name))[1]) = 'public' AND auth.role() = 'anon');
-- CREATE POLICY "Give anon users access to JPG images in folder 1y3lpeg_2" ON storage.objects FOR UPDATE TO public
--   USING (bucket_id = 'company-logos' AND storage.extension(name) = 'jpg' AND lower((storage.foldername(name))[1]) = 'public' AND auth.role() = 'anon');
-- CREATE POLICY "Liberacao Total Storage" ON storage.objects FOR ALL TO public USING (true) WITH CHECK (true);
-- COMMIT;
