-- PDFs contratuais legados gravados no bucket público company-assets (contracts/**).
-- Cópia privada, byte a byte, sem excluir nem mover o original.
--
-- Cópia: sale-documents/{empresa}/contracts/legacy-public/{tipo}/{resto sem .pdf}/{sha256}.pdf
--   - endereçada pelo SHA-256 dos bytes encontrados: nunca sobrescreve;
--   - registrada só depois de conferida (hash de destino = hash de origem);
--   - imutável (registro e objeto) e invisível a anon/authenticated (acesso só pelo servidor).
-- O hash comprova apenas os bytes encontrados na cópia, não o conteúdo na data da assinatura.
--
-- Reexecutável. Não altera contratos, assinaturas, vendas nem financeiro.

BEGIN;

CREATE TABLE IF NOT EXISTS public.legacy_public_document_copies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_folder text NOT NULL,
  source_bucket text NOT NULL,
  source_path text NOT NULL,
  source_kind text NOT NULL,
  source_size bigint NOT NULL CHECK (source_size > 0),
  source_sha256 text NOT NULL CHECK (source_sha256 ~ '^[0-9a-f]{64}$'),
  dest_bucket text NOT NULL,
  dest_path text NOT NULL UNIQUE,
  dest_sha256 text NOT NULL,
  link_status text NOT NULL,
  linked_contract_ids uuid[] NOT NULL DEFAULT '{}',
  linked_company_contract_ids uuid[] NOT NULL DEFAULT '{}',
  linked_revision_ids uuid[] NOT NULL DEFAULT '{}',
  run_id text NOT NULL,
  copied_by text NOT NULL,
  copied_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT legacy_public_document_copies_same_hash CHECK (dest_sha256 = source_sha256),
  CONSTRAINT legacy_public_document_copies_private_dest CHECK (
    dest_bucket = 'sale-documents' AND dest_path LIKE owner_folder || '/contracts/legacy-public/%'
  ),
  CONSTRAINT legacy_public_document_copies_source_once UNIQUE (source_bucket, source_path, source_sha256)
);

CREATE INDEX IF NOT EXISTS legacy_public_document_copies_source_idx
  ON public.legacy_public_document_copies (source_bucket, source_path, copied_at DESC);

ALTER TABLE public.legacy_public_document_copies ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.legacy_public_document_copies FROM anon, authenticated;

CREATE OR REPLACE FUNCTION public.legacy_public_document_copies_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  RAISE EXCEPTION 'Registro de cópia de documento legado é imutável.' USING ERRCODE = 'P0001';
END;
$$;

DROP TRIGGER IF EXISTS legacy_public_document_copies_guard_trg ON public.legacy_public_document_copies;
CREATE TRIGGER legacy_public_document_copies_guard_trg
  BEFORE UPDATE OR DELETE ON public.legacy_public_document_copies
  FOR EACH ROW EXECUTE FUNCTION public.legacy_public_document_copies_guard();

-- Clientes (anon/authenticated) não leem, não gravam e não apagam cópias legadas.
DROP POLICY IF EXISTS sale_documents_legacy_public_copies_no_client ON storage.objects;
CREATE POLICY sale_documents_legacy_public_copies_no_client
  ON storage.objects
  AS RESTRICTIVE
  FOR ALL
  TO anon, authenticated
  USING (NOT (bucket_id = 'sale-documents' AND name LIKE '%/contracts/legacy-public/%'))
  WITH CHECK (NOT (bucket_id = 'sale-documents' AND name LIKE '%/contracts/legacy-public/%'));

COMMIT;

-- Imutável também para a service role (mesmo padrão da migration 20261222190000).
DO $$
BEGIN
  EXECUTE $f$
    CREATE OR REPLACE FUNCTION public.storage_block_legacy_copy_rewrite()
    RETURNS trigger
    LANGUAGE plpgsql
    SET search_path = public
    AS $b$
    BEGIN
      IF OLD.bucket_id = 'sale-documents' AND OLD.name LIKE '%/contracts/legacy-public/%' THEN
        RAISE EXCEPTION 'Cópia preservada de documento legado não pode ser sobrescrita, movida ou excluída.'
          USING ERRCODE = 'P0001';
      END IF;
      IF TG_OP = 'DELETE' THEN
        RETURN OLD;
      END IF;
      RETURN NEW;
    END;
    $b$;
  $f$;
  EXECUTE 'DROP TRIGGER IF EXISTS storage_block_legacy_copy_rewrite_trg ON storage.objects';
  EXECUTE 'CREATE TRIGGER storage_block_legacy_copy_rewrite_trg
             BEFORE UPDATE OR DELETE ON storage.objects
             FOR EACH ROW EXECUTE FUNCTION public.storage_block_legacy_copy_rewrite()';
EXCEPTION WHEN insufficient_privilege OR undefined_table OR invalid_schema_name THEN
  RAISE NOTICE 'Trigger em storage.objects não criado (%). Imutabilidade segue pelo upload sem upsert e SHA-256.', SQLERRM;
END;
$$;

-- ROLLBACK (manual; não remove cópias já gravadas):
-- DROP POLICY IF EXISTS sale_documents_legacy_public_copies_no_client ON storage.objects;
-- Tabela, registros e objetos copiados permanecem (prova da cópia). Remoção exige autorização expressa.
