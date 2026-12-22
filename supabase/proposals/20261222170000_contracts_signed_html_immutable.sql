-- PROPOSTA — NÃO APLICADA. Depende de autorização específica.
-- Torna imutável o HTML de contrato assinado no próprio banco, para qualquer caminho
-- (rotas, scripts, SQL Editor com service role). Complementa a trava da aplicação em
-- lib/bulkContractRegenerateGuard.ts, fechando a janela entre a conferência e a gravação.
--
-- Contrato assinado, para esta trava:
--   status assinado/signed; signature_status SIGNED/COMPLETED/CLIENT_SIGNED/PARTIALLY_SIGNED;
--   pdf_signed_url preenchido; signed_at preenchido; processo em contract_signatures
--   SIGNED/CLIENT_SIGNED/PARTIALLY_SIGNED; ou participante SIGNED em contract_signature_parties.
--
-- Só bloqueia mudança de generated_html / html_content. Status, assinatura, PDF, versão
-- e demais colunas continuam com o comportamento atual.
-- Fluxos atuais que gravam html_content (troca de lote, transferência de titularidade)
-- gravam no contrato novo, ainda não assinado, e não são afetados.

BEGIN;

CREATE OR REPLACE FUNCTION public.contracts_block_signed_html_change()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_signed boolean;
BEGIN
  IF NEW.generated_html IS NOT DISTINCT FROM OLD.generated_html
     AND NEW.html_content IS NOT DISTINCT FROM OLD.html_content THEN
    RETURN NEW;
  END IF;

  v_signed :=
    lower(coalesce(OLD.status, '')) IN ('assinado', 'signed')
    OR upper(coalesce(OLD.signature_status, '')) IN ('SIGNED', 'COMPLETED', 'CLIENT_SIGNED', 'PARTIALLY_SIGNED')
    OR coalesce(btrim(OLD.pdf_signed_url), '') <> ''
    OR OLD.signed_at IS NOT NULL
    OR EXISTS (
      SELECT 1 FROM public.contract_signatures s
      WHERE s.contract_id = OLD.id
        AND upper(s.signature_status) IN ('SIGNED', 'CLIENT_SIGNED', 'PARTIALLY_SIGNED')
    )
    OR EXISTS (
      SELECT 1 FROM public.contract_signature_parties p
      WHERE p.contract_id = OLD.id
        AND (upper(p.status) = 'SIGNED' OR p.signed_at IS NOT NULL)
    );

  IF v_signed THEN
    RAISE EXCEPTION 'SIGNED_CONTRACT_HTML_IMMUTABLE: contrato % assinado; o HTML não pode ser alterado.', OLD.id
      USING ERRCODE = 'P0001';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_contracts_block_signed_html_change ON public.contracts;
CREATE TRIGGER trg_contracts_block_signed_html_change
  BEFORE UPDATE OF generated_html, html_content ON public.contracts
  FOR EACH ROW
  EXECUTE FUNCTION public.contracts_block_signed_html_change();

COMMIT;

-- Reversão:
-- BEGIN;
-- DROP TRIGGER IF EXISTS trg_contracts_block_signed_html_change ON public.contracts;
-- DROP FUNCTION IF EXISTS public.contracts_block_signed_html_change();
-- COMMIT;
