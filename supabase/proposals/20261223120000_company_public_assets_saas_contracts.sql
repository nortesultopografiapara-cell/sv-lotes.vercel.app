-- Separação do Storage: imagens públicas × documentos privados.
--
-- company-public-assets (público): só imagens de identidade visual ({empresa}/logo-*, signature-*,
--   brokers/{id}/...). Leitura pública por URL; pela API só a pasta da própria empresa.
-- saas-contracts (privado): contratos administrativos do Master SaaS, separados dos documentos
--   das vendas (sale-documents). Acesso só pelo servidor; PDF assinado nunca é sobrescrito.
-- storage_reference_updates: trilha imutável das trocas de URL (valor antigo e novo) feitas pela
--   rota /api/admin/public-assets/migrate.
--
-- Não torna company-assets privado (arquivo 20261223121000). Não move nem exclui objetos.
-- Reexecutável.

BEGIN;

INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES
  ('company-public-assets', 'company-public-assets', true, 5242880,
   ARRAY['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/svg+xml']),
  ('saas-contracts', 'saas-contracts', false, 52428800, ARRAY['application/pdf'])
ON CONFLICT (id) DO UPDATE
  SET public = EXCLUDED.public,
      file_size_limit = EXCLUDED.file_size_limit,
      allowed_mime_types = EXCLUDED.allowed_mime_types;

DROP POLICY IF EXISTS company_public_assets_tenant_select ON storage.objects;
DROP POLICY IF EXISTS company_public_assets_tenant_insert ON storage.objects;
DROP POLICY IF EXISTS company_public_assets_tenant_update ON storage.objects;
DROP POLICY IF EXISTS company_public_assets_tenant_delete ON storage.objects;
DROP POLICY IF EXISTS saas_contracts_no_client ON storage.objects;

-- Mesmo critério de company_assets_tenant_* (20261222191000). Sem política para anon: a leitura
-- pública acontece pela URL pública do bucket, sem listagem.
CREATE POLICY company_public_assets_tenant_select ON storage.objects
  FOR SELECT TO authenticated
  USING (
    bucket_id = 'company-public-assets'
    AND (public.storage_actor_is_platform_admin() OR (storage.foldername(name))[1] = (public.current_tenant_id())::text)
  );

CREATE POLICY company_public_assets_tenant_insert ON storage.objects
  FOR INSERT TO authenticated
  WITH CHECK (
    bucket_id = 'company-public-assets'
    AND (public.storage_actor_is_platform_admin() OR (storage.foldername(name))[1] = (public.current_tenant_id())::text)
  );

CREATE POLICY company_public_assets_tenant_update ON storage.objects
  FOR UPDATE TO authenticated
  USING (
    bucket_id = 'company-public-assets'
    AND (public.storage_actor_is_platform_admin() OR (storage.foldername(name))[1] = (public.current_tenant_id())::text)
  )
  WITH CHECK (
    bucket_id = 'company-public-assets'
    AND (public.storage_actor_is_platform_admin() OR (storage.foldername(name))[1] = (public.current_tenant_id())::text)
  );

CREATE POLICY company_public_assets_tenant_delete ON storage.objects
  FOR DELETE TO authenticated
  USING (
    bucket_id = 'company-public-assets'
    AND (public.storage_actor_is_platform_admin() OR (storage.foldername(name))[1] = (public.current_tenant_id())::text)
  );

-- Contratos SaaS: nenhum cliente (anon/authenticated) lista, lê, grava ou apaga pela API.
CREATE POLICY saas_contracts_no_client
  ON storage.objects
  AS RESTRICTIVE
  FOR ALL
  TO anon, authenticated
  USING (bucket_id <> 'saas-contracts')
  WITH CHECK (bucket_id <> 'saas-contracts');

-- Cópias legadas dos contratos SaaS vão para saas-contracts, nunca para sale-documents.
ALTER TABLE public.legacy_public_document_copies
  DROP CONSTRAINT IF EXISTS legacy_public_document_copies_private_dest;
ALTER TABLE public.legacy_public_document_copies
  ADD CONSTRAINT legacy_public_document_copies_private_dest CHECK (
    dest_path LIKE owner_folder || '/contracts/legacy-public/%'
    AND (
      (source_kind = 'saas' AND dest_bucket = 'saas-contracts')
      OR (source_kind <> 'saas' AND dest_bucket = 'sale-documents')
    )
  );

CREATE TABLE IF NOT EXISTS public.storage_reference_updates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id text NOT NULL,
  table_name text NOT NULL CHECK (table_name IN ('companies', 'brokers', 'contracts')),
  row_id uuid NOT NULL,
  column_name text NOT NULL,
  old_value text NOT NULL,
  new_value text NOT NULL,
  old_md5 text NOT NULL,
  new_md5 text NOT NULL,
  replaced_paths text[] NOT NULL DEFAULT '{}',
  updated_by text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS storage_reference_updates_row_idx
  ON public.storage_reference_updates (table_name, row_id, column_name, updated_at DESC);

ALTER TABLE public.storage_reference_updates ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.storage_reference_updates FROM anon, authenticated;

CREATE OR REPLACE FUNCTION public.storage_reference_updates_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  RAISE EXCEPTION 'Registro de troca de referência do Storage é imutável.' USING ERRCODE = 'P0001';
END;
$$;

DROP TRIGGER IF EXISTS storage_reference_updates_guard_trg ON public.storage_reference_updates;
CREATE TRIGGER storage_reference_updates_guard_trg
  BEFORE UPDATE OR DELETE ON public.storage_reference_updates
  FOR EACH ROW EXECUTE FUNCTION public.storage_reference_updates_guard();

-- Troca atômica: confere o MD5 do valor atual, grava o novo e registra a auditoria na mesma
-- transação. Contrato com qualquer assinatura (status ou processo) nunca é alterado.
CREATE OR REPLACE FUNCTION public.storage_reference_swap(
  p_run_id text,
  p_table text,
  p_row_id uuid,
  p_column text,
  p_old_md5 text,
  p_new_value text,
  p_paths text[],
  p_actor text
)
RETURNS text
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_old text;
  v_signed boolean;
BEGIN
  IF (p_table, p_column) NOT IN (
    ('companies', 'logo_url'), ('companies', 'signature_url'), ('companies', 'company_stamp_url'),
    ('companies', 'technical_signature_url'), ('companies', 'technical_stamp_url'),
    ('brokers', 'avatar_url'), ('contracts', 'generated_html')
  ) THEN
    RAISE EXCEPTION 'Coluna não permitida para troca de referência: %.%', p_table, p_column USING ERRCODE = 'P0001';
  END IF;
  IF coalesce(p_new_value, '') = '' OR p_new_value LIKE '%/object/public/company-assets/contracts/%' THEN
    RAISE EXCEPTION 'Valor novo inválido.' USING ERRCODE = 'P0001';
  END IF;

  IF p_table = 'contracts' THEN
    SELECT coalesce(nullif(trim(c.signature_status), ''), '') <> ''
        OR EXISTS (SELECT 1 FROM public.contract_signatures s WHERE s.contract_id = c.id)
      INTO v_signed
    FROM public.contracts c WHERE c.id = p_row_id;
    IF v_signed THEN
      RETURN 'IGNORADO_ASSINADO';
    END IF;
  END IF;

  EXECUTE format('SELECT %I FROM public.%I WHERE id = $1 FOR UPDATE', p_column, p_table)
    INTO v_old USING p_row_id;
  IF v_old IS NULL OR md5(v_old) <> p_old_md5 THEN
    RETURN 'NAO_APLICADO';
  END IF;

  EXECUTE format('UPDATE public.%I SET %I = $1 WHERE id = $2', p_table, p_column)
    USING p_new_value, p_row_id;
  INSERT INTO public.storage_reference_updates (
    run_id, table_name, row_id, column_name, old_value, new_value, old_md5, new_md5, replaced_paths, updated_by
  ) VALUES (
    p_run_id, p_table, p_row_id, p_column, v_old, p_new_value, p_old_md5, md5(p_new_value), coalesce(p_paths, '{}'), p_actor
  );
  RETURN 'ATUALIZADO';
END;
$$;

REVOKE ALL ON FUNCTION public.storage_reference_swap(text, text, uuid, text, text, text, text[], text) FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.storage_reference_swap(text, text, uuid, text, text, text, text[], text) TO service_role;

COMMIT;

-- PDF SaaS assinado e cópia legada SaaS: imutáveis também para a service role.
DO $$
BEGIN
  EXECUTE $f$
    CREATE OR REPLACE FUNCTION public.storage_block_saas_contract_rewrite()
    RETURNS trigger
    LANGUAGE plpgsql
    SET search_path = public
    AS $b$
    BEGIN
      IF OLD.bucket_id = 'saas-contracts'
         AND (OLD.name LIKE '%\_signed.pdf' OR OLD.name LIKE '%/contracts/legacy-public/%') THEN
        RAISE EXCEPTION 'Contrato SaaS assinado ou cópia preservada não pode ser sobrescrito, movido ou excluído.'
          USING ERRCODE = 'P0001';
      END IF;
      IF TG_OP = 'DELETE' THEN
        RETURN OLD;
      END IF;
      RETURN NEW;
    END;
    $b$;
  $f$;
  EXECUTE 'DROP TRIGGER IF EXISTS storage_block_saas_contract_rewrite_trg ON storage.objects';
  EXECUTE 'CREATE TRIGGER storage_block_saas_contract_rewrite_trg
             BEFORE UPDATE OR DELETE ON storage.objects
             FOR EACH ROW EXECUTE FUNCTION public.storage_block_saas_contract_rewrite()';
EXCEPTION WHEN insufficient_privilege OR undefined_table OR invalid_schema_name THEN
  RAISE NOTICE 'Trigger em storage.objects não criado (%). Imutabilidade segue pelo upload sem upsert.', SQLERRM;
END;
$$;

-- ROLLBACK (manual; não remove objetos nem registros gravados):
-- BEGIN;
-- DROP POLICY IF EXISTS saas_contracts_no_client ON storage.objects;
-- DROP POLICY IF EXISTS company_public_assets_tenant_select ON storage.objects;
-- DROP POLICY IF EXISTS company_public_assets_tenant_insert ON storage.objects;
-- DROP POLICY IF EXISTS company_public_assets_tenant_update ON storage.objects;
-- DROP POLICY IF EXISTS company_public_assets_tenant_delete ON storage.objects;
-- DROP TRIGGER IF EXISTS storage_block_saas_contract_rewrite_trg ON storage.objects;
-- COMMIT;
-- Reverter URLs trocadas: para cada linha de storage_reference_updates (mais recente primeiro),
--   UPDATE <table_name> SET <column_name> = old_value WHERE id = row_id AND <column_name> = new_value;
-- Buckets, tabela de auditoria e objetos copiados permanecem. Remoção exige autorização expressa.
