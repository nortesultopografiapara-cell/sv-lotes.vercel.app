-- PROPOSTA (não aplicada). Documento contratual assinado imutável.
--
-- contract_signature_documents: conteúdo (HTML) congelado no envio, com SHA-256, um por processo.
-- contract_signed_artifacts:    PDF definitivo gerado uma única vez após as assinaturas exigidas,
--                               com SHA-256, caminho exclusivo e reserva contra conclusão simultânea.
--
-- Ordem de implantação: aplicar ANTES do código que grava nessas tabelas. Sem esta estrutura,
-- o envio para assinatura é recusado (fail closed) e a conclusão fica pendente sem falso sucesso.
-- Não altera nem recalcula nada de processos/contratos antigos.

BEGIN;

CREATE TABLE IF NOT EXISTS public.contract_signature_documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  contract_id uuid NOT NULL REFERENCES public.contracts(id) ON DELETE RESTRICT,
  signature_id uuid NOT NULL UNIQUE REFERENCES public.contract_signatures(id) ON DELETE RESTRICT,
  contract_version integer,
  contract_number text,
  html_sha256 text NOT NULL CHECK (html_sha256 ~ '^[0-9a-f]{64}$'),
  html_storage_bucket text NOT NULL,
  html_storage_path text NOT NULL UNIQUE,
  html_size integer CHECK (html_size IS NULL OR html_size > 0),
  frozen_by uuid,
  frozen_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS contract_signature_documents_contract_idx
  ON public.contract_signature_documents (contract_id);
CREATE INDEX IF NOT EXISTS contract_signature_documents_company_idx
  ON public.contract_signature_documents (company_id);

CREATE TABLE IF NOT EXISTS public.contract_signed_artifacts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  contract_id uuid NOT NULL REFERENCES public.contracts(id) ON DELETE RESTRICT,
  signature_id uuid NOT NULL UNIQUE REFERENCES public.contract_signatures(id) ON DELETE RESTRICT,
  document_id uuid REFERENCES public.contract_signature_documents(id) ON DELETE RESTRICT,
  status text NOT NULL CHECK (status IN ('GENERATING', 'COMPLETED', 'FAILED')),
  claim_token uuid,
  claimed_at timestamptz,
  attempts integer NOT NULL DEFAULT 1 CHECK (attempts >= 1),
  pdf_storage_bucket text,
  pdf_storage_path text UNIQUE,
  pdf_sha256 text CHECK (pdf_sha256 IS NULL OR pdf_sha256 ~ '^[0-9a-f]{64}$'),
  pdf_size integer CHECK (pdf_size IS NULL OR pdf_size > 0),
  html_sha256 text CHECK (html_sha256 IS NULL OR html_sha256 ~ '^[0-9a-f]{64}$'),
  content_frozen boolean,
  reused_existing_object boolean,
  completed_at timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT contract_signed_artifacts_completed_fields CHECK (
    status <> 'COMPLETED' OR (
      pdf_storage_bucket IS NOT NULL AND pdf_storage_path IS NOT NULL
      AND pdf_sha256 IS NOT NULL AND pdf_size IS NOT NULL
      AND html_sha256 IS NOT NULL AND completed_at IS NOT NULL
    )
  )
);

CREATE INDEX IF NOT EXISTS contract_signed_artifacts_contract_idx
  ON public.contract_signed_artifacts (contract_id, status, completed_at DESC);
CREATE INDEX IF NOT EXISTS contract_signed_artifacts_company_idx
  ON public.contract_signed_artifacts (company_id);

ALTER TABLE public.contract_signatures
  ADD COLUMN IF NOT EXISTS document_id uuid REFERENCES public.contract_signature_documents(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS document_html_sha256 text
    CHECK (document_html_sha256 IS NULL OR document_html_sha256 ~ '^[0-9a-f]{64}$');

-- Conteúdo congelado: imutável e sem exclusão.
CREATE OR REPLACE FUNCTION public.contract_signature_documents_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  RAISE EXCEPTION 'contract_signature_documents é imutável: conteúdo congelado no envio não pode ser alterado nem excluído.'
    USING ERRCODE = 'P0001';
END;
$$;

DROP TRIGGER IF EXISTS contract_signature_documents_guard_trg ON public.contract_signature_documents;
CREATE TRIGGER contract_signature_documents_guard_trg
  BEFORE UPDATE OR DELETE ON public.contract_signature_documents
  FOR EACH ROW EXECUTE FUNCTION public.contract_signature_documents_guard();

-- Vínculo processo → documento congelado: definido uma única vez.
CREATE OR REPLACE FUNCTION public.contract_signatures_document_link_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_doc public.contract_signature_documents%ROWTYPE;
BEGIN
  IF OLD.document_id IS NOT NULL AND NEW.document_id IS DISTINCT FROM OLD.document_id THEN
    RAISE EXCEPTION 'O documento congelado do processo de assinatura não pode ser trocado.' USING ERRCODE = 'P0001';
  END IF;
  IF OLD.document_html_sha256 IS NOT NULL AND NEW.document_html_sha256 IS DISTINCT FROM OLD.document_html_sha256 THEN
    RAISE EXCEPTION 'O hash do conteúdo congelado não pode ser alterado.' USING ERRCODE = 'P0001';
  END IF;
  IF NEW.document_id IS NOT NULL AND OLD.document_id IS NULL THEN
    SELECT * INTO v_doc FROM public.contract_signature_documents WHERE id = NEW.document_id;
    IF v_doc.id IS NULL OR v_doc.signature_id <> NEW.id OR v_doc.html_sha256 IS DISTINCT FROM NEW.document_html_sha256 THEN
      RAISE EXCEPTION 'Documento congelado não corresponde a este processo de assinatura.' USING ERRCODE = 'P0001';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS contract_signatures_document_link_guard_trg ON public.contract_signatures;
CREATE TRIGGER contract_signatures_document_link_guard_trg
  BEFORE UPDATE OF document_id, document_html_sha256 ON public.contract_signatures
  FOR EACH ROW EXECUTE FUNCTION public.contract_signatures_document_link_guard();

-- PDF definitivo: transições controladas; COMPLETED é final e imutável; sem exclusão.
CREATE OR REPLACE FUNCTION public.contract_signed_artifacts_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_sig public.contract_signatures%ROWTYPE;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Registro do documento assinado não pode ser excluído.' USING ERRCODE = 'P0001';
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'GENERATING' THEN
      RAISE EXCEPTION 'Registro do documento assinado deve nascer em GENERATING.' USING ERRCODE = 'P0001';
    END IF;
    SELECT * INTO v_sig FROM public.contract_signatures WHERE id = NEW.signature_id;
    IF v_sig.id IS NULL OR v_sig.contract_id <> NEW.contract_id THEN
      RAISE EXCEPTION 'Processo de assinatura não corresponde ao contrato.' USING ERRCODE = 'P0001';
    END IF;
    IF NEW.company_id IS DISTINCT FROM v_sig.tenant_id THEN
      RAISE EXCEPTION 'Empresa do documento assinado diverge do processo.' USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.status = 'COMPLETED' THEN
    RAISE EXCEPTION 'Documento assinado concluído é imutável.' USING ERRCODE = 'P0001';
  END IF;
  IF NEW.id <> OLD.id OR NEW.company_id <> OLD.company_id OR NEW.contract_id <> OLD.contract_id
     OR NEW.signature_id <> OLD.signature_id OR NEW.document_id IS DISTINCT FROM OLD.document_id
     OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'Identificação do documento assinado não pode ser alterada.' USING ERRCODE = 'P0001';
  END IF;
  IF NOT (
    (OLD.status = 'GENERATING' AND NEW.status IN ('COMPLETED', 'FAILED', 'GENERATING'))
    OR (OLD.status = 'FAILED' AND NEW.status = 'GENERATING')
  ) THEN
    RAISE EXCEPTION 'Transição inválida do documento assinado: % -> %', OLD.status, NEW.status USING ERRCODE = 'P0001';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS contract_signed_artifacts_guard_trg ON public.contract_signed_artifacts;
CREATE TRIGGER contract_signed_artifacts_guard_trg
  BEFORE INSERT OR UPDATE OR DELETE ON public.contract_signed_artifacts
  FOR EACH ROW EXECUTE FUNCTION public.contract_signed_artifacts_guard();

-- Leitura por empresa; escrita somente pelo service_role (rotas do servidor).
ALTER TABLE public.contract_signature_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.contract_signed_artifacts ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS contract_signature_documents_tenant_select ON public.contract_signature_documents;
CREATE POLICY contract_signature_documents_tenant_select
  ON public.contract_signature_documents
  FOR SELECT
  USING (public.is_super_admin() OR company_id = public.current_tenant_id());

DROP POLICY IF EXISTS contract_signed_artifacts_tenant_select ON public.contract_signed_artifacts;
CREATE POLICY contract_signed_artifacts_tenant_select
  ON public.contract_signed_artifacts
  FOR SELECT
  USING (public.is_super_admin() OR company_id = public.current_tenant_id());

REVOKE ALL ON TABLE public.contract_signature_documents FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.contract_signed_artifacts FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.contract_signature_documents TO authenticated;
GRANT SELECT ON TABLE public.contract_signed_artifacts TO authenticated;
GRANT ALL ON TABLE public.contract_signature_documents TO service_role;
GRANT ALL ON TABLE public.contract_signed_artifacts TO service_role;

COMMIT;

-- OPCIONAL (validar privilégios no Develop): bloqueio no próprio Storage.
-- Arquivos em sale-documents (privado): {empresa}/contracts/signing-documents/... e
-- {empresa}/contracts/signed-final/...
-- storage.objects pertence a supabase_storage_admin; se o papel da migration não puder criar o
-- trigger, o bloco apenas avisa — a imutabilidade continua garantida por upload sem upsert,
-- caminho exclusivo por processo e SHA-256 conferido em toda leitura. Ver também a proposta
-- 20261222191000_storage_policies_hardening.sql (políticas abertas a anon em Production).
DO $$
BEGIN
  EXECUTE $f$
    CREATE OR REPLACE FUNCTION public.storage_block_signed_contract_rewrite()
    RETURNS trigger
    LANGUAGE plpgsql
    SET search_path = public
    AS $b$
    BEGIN
      IF OLD.bucket_id = 'sale-documents' AND (
           OLD.name LIKE '%/contracts/signed-final/%'
        OR OLD.name LIKE '%/contracts/signing-documents/%'
      ) THEN
        RAISE EXCEPTION 'Documento contratual assinado não pode ser sobrescrito, movido ou excluído.'
          USING ERRCODE = 'P0001';
      END IF;
      IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
      RETURN NEW;
    END;
    $b$;
  $f$;
  EXECUTE 'DROP TRIGGER IF EXISTS storage_block_signed_contract_rewrite_trg ON storage.objects';
  EXECUTE 'CREATE TRIGGER storage_block_signed_contract_rewrite_trg
             BEFORE UPDATE OR DELETE ON storage.objects
             FOR EACH ROW EXECUTE FUNCTION public.storage_block_signed_contract_rewrite()';
EXCEPTION WHEN insufficient_privilege OR undefined_table OR invalid_schema_name THEN
  RAISE NOTICE 'Trigger em storage.objects não criado (%). Imutabilidade segue pela aplicação + SHA-256.', SQLERRM;
END;
$$;

-- ROLLBACK (manual, somente se nenhum documento definitivo tiver sido gravado):
-- DO $$ BEGIN IF EXISTS (SELECT 1 FROM public.contract_signature_documents) OR EXISTS (SELECT 1 FROM public.contract_signed_artifacts) THEN RAISE EXCEPTION 'Rollback recusado: existem documentos assinados preservados.'; END IF; END $$;
-- DROP TRIGGER IF EXISTS storage_block_signed_contract_rewrite_trg ON storage.objects;
-- DROP FUNCTION IF EXISTS public.storage_block_signed_contract_rewrite();
-- DROP TRIGGER IF EXISTS contract_signed_artifacts_guard_trg ON public.contract_signed_artifacts;
-- DROP TRIGGER IF EXISTS contract_signatures_document_link_guard_trg ON public.contract_signatures;
-- DROP TRIGGER IF EXISTS contract_signature_documents_guard_trg ON public.contract_signature_documents;
-- ALTER TABLE public.contract_signatures DROP COLUMN IF EXISTS document_html_sha256, DROP COLUMN IF EXISTS document_id;
-- DROP TABLE IF EXISTS public.contract_signed_artifacts;
-- DROP TABLE IF EXISTS public.contract_signature_documents;
-- DROP FUNCTION IF EXISTS public.contract_signed_artifacts_guard();
-- DROP FUNCTION IF EXISTS public.contract_signatures_document_link_guard();
-- DROP FUNCTION IF EXISTS public.contract_signature_documents_guard();
-- Se já houver registros, NÃO executar o rollback: os documentos são evidência.
