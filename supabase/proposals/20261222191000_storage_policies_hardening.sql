-- PROPOSTA (não aplicada). Endurecimento das políticas do Storage.
--
-- Situação lida em Production (somente leitura, 22/12/2026):
--   * "Liberacao Total Storage": FOR ALL TO public USING (true) WITH CHECK (true) em storage.objects
--     → qualquer portador da chave anon (pública no frontend) lê, grava, sobrescreve e exclui
--       objetos de QUALQUER bucket via API (inclui PDFs assinados, sale-documents, legacy-contracts,
--       company-exports). Políticas permissivas são combinadas por OR: as policies restritivas dos
--       demais buckets ficam sem efeito enquanto esta existir.
--   * company-assets: "Liberar delete/update/upload company assets" para public sem filtro de empresa.
--   * company-assets é bucket público: contracts/sale-signed/{empresa}/{numero}.pdf é legível por URL.
--
-- Uso legítimo pelo navegador (autenticado), mapeado no código:
--   * company-assets/{empresa}/logo-*.ext       (useCompanySettingsForm: upload upsert)
--   * company-assets/{empresa}/brokers/{id}/... (brokerAvatarStorage: list/upload/remove)
--   * sale-documents/{empresa}/...              (SaleDocumentsPanel: upload sem upsert/remove)
--   * uploads via createSignedUploadUrl (token do servidor) não dependem destas policies.
--   Todo o resto (contratos, PDFs assinados, exportações) é gravado pelo servidor com service_role,
--   que ignora RLS.
--   "Liberar leitura company assets" (SELECT) é mantida: listagem de avatares/logos depende dela.
--
-- Antes de aplicar: validar no Develop logo, avatar, documentos da venda, PDF físico LF e
-- exportação de empresa com usuário comum, OWNER e super admin.

BEGIN;

DROP POLICY IF EXISTS "Liberacao Total Storage" ON storage.objects;

DROP POLICY IF EXISTS "Liberar delete company assets" ON storage.objects;
DROP POLICY IF EXISTS "Liberar update company assets" ON storage.objects;
DROP POLICY IF EXISTS "Liberar upload company assets" ON storage.objects;

DROP POLICY IF EXISTS company_assets_tenant_insert ON storage.objects;
DROP POLICY IF EXISTS company_assets_tenant_update ON storage.objects;
DROP POLICY IF EXISTS company_assets_tenant_delete ON storage.objects;
DROP POLICY IF EXISTS sale_documents_signed_contracts_no_client_update ON storage.objects;
DROP POLICY IF EXISTS sale_documents_signed_contracts_no_client_delete ON storage.objects;

-- Escrita no company-assets só na pasta da própria empresa; a pasta "contracts" nunca é
-- gravável pelo navegador (não é UUID de empresa).
CREATE POLICY company_assets_tenant_insert ON storage.objects
  FOR INSERT TO authenticated
  WITH CHECK (
    bucket_id = 'company-assets'
    AND (storage.foldername(name))[1] <> 'contracts'
    AND (public.is_super_admin() OR (storage.foldername(name))[1] = (public.current_tenant_id())::text)
  );

CREATE POLICY company_assets_tenant_update ON storage.objects
  FOR UPDATE TO authenticated
  USING (
    bucket_id = 'company-assets'
    AND (storage.foldername(name))[1] <> 'contracts'
    AND (public.is_super_admin() OR (storage.foldername(name))[1] = (public.current_tenant_id())::text)
  )
  WITH CHECK (
    bucket_id = 'company-assets'
    AND (storage.foldername(name))[1] <> 'contracts'
    AND (public.is_super_admin() OR (storage.foldername(name))[1] = (public.current_tenant_id())::text)
  );

CREATE POLICY company_assets_tenant_delete ON storage.objects
  FOR DELETE TO authenticated
  USING (
    bucket_id = 'company-assets'
    AND (storage.foldername(name))[1] <> 'contracts'
    AND (public.is_super_admin() OR (storage.foldername(name))[1] = (public.current_tenant_id())::text)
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

-- Não incluído (decisão separada): tornar company-assets privado. Os PDFs legados em
-- contracts/sale-signed/ continuam legíveis por URL pública enquanto o bucket for público;
-- mover/copiar esses arquivos alteraria evidência e não é feito aqui.
--
-- ROLLBACK (recria o estado anterior; reabre o acesso total — usar só em emergência):
-- BEGIN;
-- DROP POLICY IF EXISTS sale_documents_signed_contracts_no_client_delete ON storage.objects;
-- DROP POLICY IF EXISTS sale_documents_signed_contracts_no_client_update ON storage.objects;
-- DROP POLICY IF EXISTS company_assets_tenant_delete ON storage.objects;
-- DROP POLICY IF EXISTS company_assets_tenant_update ON storage.objects;
-- DROP POLICY IF EXISTS company_assets_tenant_insert ON storage.objects;
-- CREATE POLICY "Liberar upload company assets" ON storage.objects FOR INSERT TO public WITH CHECK (bucket_id = 'company-assets');
-- CREATE POLICY "Liberar update company assets" ON storage.objects FOR UPDATE TO public USING (bucket_id = 'company-assets');
-- CREATE POLICY "Liberar delete company assets" ON storage.objects FOR DELETE TO public USING (bucket_id = 'company-assets');
-- CREATE POLICY "Liberacao Total Storage" ON storage.objects FOR ALL TO public USING (true) WITH CHECK (true);
-- COMMIT;
