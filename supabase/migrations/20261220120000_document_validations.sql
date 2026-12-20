-- Registro de códigos de validação de documentos (/validar).
-- Homologar em Develop. Não aplicar em Production sem autorização.
-- Guarda só o hash do código. Leitura e escrita apenas pelo servidor (service role).

CREATE TABLE IF NOT EXISTS public.document_validations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code_hash text NOT NULL,
  company_id uuid NOT NULL,
  issued_by uuid,
  document_type text NOT NULL,
  reference_type text,
  reference_id uuid,
  status text NOT NULL DEFAULT 'valid',
  issued_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  revoked_reason text,
  CONSTRAINT document_validations_code_hash_key UNIQUE (code_hash),
  CONSTRAINT document_validations_code_hash_format CHECK (code_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT document_validations_status_check CHECK (status IN ('valid', 'revoked')),
  CONSTRAINT document_validations_document_type_len CHECK (char_length(document_type) BETWEEN 1 AND 80),
  CONSTRAINT document_validations_reference_check CHECK (
    (reference_type IS NULL AND reference_id IS NULL)
    OR (reference_type = 'finance_receipt' AND reference_id IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS document_validations_company_idx
  ON public.document_validations (company_id, issued_at DESC);

ALTER TABLE public.document_validations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.document_validations FORCE ROW LEVEL SECURITY;

REVOKE ALL ON public.document_validations FROM PUBLIC;
REVOKE ALL ON public.document_validations FROM anon;
REVOKE ALL ON public.document_validations FROM authenticated;
GRANT SELECT, INSERT, UPDATE ON public.document_validations TO service_role;

COMMENT ON TABLE public.document_validations IS
  'Códigos de validação de PDFs (/validar). Somente service role; sem políticas RLS para anon/authenticated.';

NOTIFY pgrst, 'reload schema';
