-- Cópia imutável do PDF assinado do contrato de origem de cada alteração.
-- Aditiva e idempotente; depende de 20261222120000_sale_contract_revisions.sql.
-- A nova versão só é registrada depois que o PDF assinado de origem foi arquivado,
-- e o caminho/hash registrados não podem mais ser alterados.
-- Aplicar somente no Develop até autorização expressa para Production.

BEGIN;

ALTER TABLE public.sale_contract_revisions
  ADD COLUMN IF NOT EXISTS source_signed_pdf_path text NULL,
  ADD COLUMN IF NOT EXISTS source_signed_pdf_sha256 text NULL,
  ADD COLUMN IF NOT EXISTS source_signed_pdf_size bigint NULL,
  ADD COLUMN IF NOT EXISTS source_signed_pdf_origin text NULL,
  ADD COLUMN IF NOT EXISTS source_signed_pdf_archived_at timestamptz NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'sale_contract_revisions_source_pdf_sha256_format'
      AND conrelid = 'public.sale_contract_revisions'::regclass
  ) THEN
    ALTER TABLE public.sale_contract_revisions
      ADD CONSTRAINT sale_contract_revisions_source_pdf_sha256_format
      CHECK (source_signed_pdf_sha256 IS NULL OR source_signed_pdf_sha256 ~ '^[0-9a-f]{64}$');
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'sale_contract_revisions_source_pdf_complete'
      AND conrelid = 'public.sale_contract_revisions'::regclass
  ) THEN
    ALTER TABLE public.sale_contract_revisions
      ADD CONSTRAINT sale_contract_revisions_source_pdf_complete
      CHECK (
        source_signed_pdf_sha256 IS NULL
        OR (source_signed_pdf_path IS NOT NULL AND source_signed_pdf_size > 0 AND source_signed_pdf_archived_at IS NOT NULL)
      );
  END IF;
END $$;

COMMENT ON COLUMN public.sale_contract_revisions.source_signed_pdf_sha256 IS
  'SHA-256 dos bytes do PDF assinado do contrato de origem, arquivado sem sobrescrita antes da nova versão. Imutável.';

CREATE OR REPLACE FUNCTION public.sale_contract_revisions_archive_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF OLD.source_signed_pdf_sha256 IS NOT NULL AND (
       NEW.source_signed_pdf_sha256 IS DISTINCT FROM OLD.source_signed_pdf_sha256
    OR NEW.source_signed_pdf_path IS DISTINCT FROM OLD.source_signed_pdf_path
    OR NEW.source_signed_pdf_size IS DISTINCT FROM OLD.source_signed_pdf_size
    OR NEW.source_signed_pdf_origin IS DISTINCT FROM OLD.source_signed_pdf_origin
    OR NEW.source_signed_pdf_archived_at IS DISTINCT FROM OLD.source_signed_pdf_archived_at
  ) THEN
    RAISE EXCEPTION 'O arquivo assinado preservado do contrato de origem é imutável.';
  END IF;
  IF OLD.status = 'PENDING' AND NEW.status = 'GENERATED' AND NEW.source_signed_pdf_sha256 IS NULL THEN
    RAISE EXCEPTION 'O PDF assinado do contrato de origem precisa estar arquivado antes do registro da nova versão.';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.sale_contract_revisions_archive_guard() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS sale_contract_revisions_archive_guard_upd ON public.sale_contract_revisions;
CREATE TRIGGER sale_contract_revisions_archive_guard_upd
  BEFORE UPDATE ON public.sale_contract_revisions
  FOR EACH ROW EXECUTE FUNCTION public.sale_contract_revisions_archive_guard();

COMMIT;

NOTIFY pgrst, 'reload schema';
