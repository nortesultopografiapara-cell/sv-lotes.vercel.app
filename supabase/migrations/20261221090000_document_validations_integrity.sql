-- Integridade de documentos validados (/validar): impressão digital do arquivo e fotografia financeira.
-- Aditiva: registros anteriores ficam com as colunas novas nulas e continuam válidos.
-- Homologar em Develop. Não aplicar em Production sem autorização.

ALTER TABLE public.document_validations
  ADD COLUMN IF NOT EXISTS file_sha256 text,
  ADD COLUMN IF NOT EXISTS file_registered_at timestamptz,
  ADD COLUMN IF NOT EXISTS receipt_status_at_issue text,
  ADD COLUMN IF NOT EXISTS financial_fingerprint text;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'document_validations_file_sha256_format') THEN
    ALTER TABLE public.document_validations
      ADD CONSTRAINT document_validations_file_sha256_format
      CHECK (file_sha256 IS NULL OR file_sha256 ~ '^[0-9a-f]{64}$');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'document_validations_file_pair') THEN
    ALTER TABLE public.document_validations
      ADD CONSTRAINT document_validations_file_pair
      CHECK ((file_sha256 IS NULL) = (file_registered_at IS NULL));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'document_validations_fingerprint_format') THEN
    ALTER TABLE public.document_validations
      ADD CONSTRAINT document_validations_fingerprint_format
      CHECK (financial_fingerprint IS NULL OR financial_fingerprint ~ '^v1:[0-9a-f]{64}$');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'document_validations_receipt_status_len') THEN
    ALTER TABLE public.document_validations
      ADD CONSTRAINT document_validations_receipt_status_len
      CHECK (receipt_status_at_issue IS NULL OR char_length(receipt_status_at_issue) BETWEEN 1 AND 30);
  END IF;
END
$$;

-- Os dados da emissão não mudam depois de gravados. A impressão digital do arquivo é gravada uma única vez
-- e a revogação não pode ser desfeita.
CREATE OR REPLACE FUNCTION public.document_validations_guard_update()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.code_hash IS DISTINCT FROM OLD.code_hash
     OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.issued_by IS DISTINCT FROM OLD.issued_by
     OR NEW.document_type IS DISTINCT FROM OLD.document_type
     OR NEW.reference_type IS DISTINCT FROM OLD.reference_type
     OR NEW.reference_id IS DISTINCT FROM OLD.reference_id
     OR NEW.issued_at IS DISTINCT FROM OLD.issued_at
     OR NEW.receipt_status_at_issue IS DISTINCT FROM OLD.receipt_status_at_issue
     OR NEW.financial_fingerprint IS DISTINCT FROM OLD.financial_fingerprint THEN
    RAISE EXCEPTION 'document_validations: dados da emissão são imutáveis' USING ERRCODE = '42501';
  END IF;

  IF OLD.file_sha256 IS NOT NULL
     AND (NEW.file_sha256 IS DISTINCT FROM OLD.file_sha256
          OR NEW.file_registered_at IS DISTINCT FROM OLD.file_registered_at) THEN
    RAISE EXCEPTION 'document_validations: impressão digital do arquivo já registrada' USING ERRCODE = '42501';
  END IF;

  IF OLD.status = 'revoked' AND NEW.status IS DISTINCT FROM 'revoked' THEN
    RAISE EXCEPTION 'document_validations: revogação não pode ser desfeita' USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.document_validations_guard_update() FROM PUBLIC;

DROP TRIGGER IF EXISTS document_validations_guard_update ON public.document_validations;
CREATE TRIGGER document_validations_guard_update
  BEFORE UPDATE ON public.document_validations
  FOR EACH ROW EXECUTE FUNCTION public.document_validations_guard_update();

COMMENT ON COLUMN public.document_validations.file_sha256 IS
  'SHA-256 do PDF entregue (com QR e código). Gravado uma única vez pelo emissor.';
COMMENT ON COLUMN public.document_validations.financial_fingerprint IS
  'HMAC-SHA256 (segredo do servidor) de parcela, venda, número, valor e vencimento lidos do banco na emissão.';

NOTIFY pgrst, 'reload schema';
