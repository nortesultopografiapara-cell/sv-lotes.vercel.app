-- PROPOSTA — NÃO APLICADA. Depende de autorização específica.
-- Integridade contratual no próprio banco, para qualquer caminho (rotas, scripts,
-- SQL Editor com service role). Complementa lib/bulkContractRegenerateGuard.ts.
--
-- 1. contract_signature_protection_state: regra única de "assinatura iniciada ou concluída",
--    lida do contrato, dos processos (contract_signatures) e dos participantes
--    (contract_signature_parties): SIGNED, PARTIALLY_SIGNED, IN_PROGRESS ou NONE.
-- 2. trg_contracts_guard_signed_content: em contrato com assinatura iniciada ou concluída,
--    ou em versão histórica/cancelada, o conteúdo e a identificação ficam imutáveis
--    (generated_html, html_content, contract_number, version, regenerated_from, sale_id,
--    tenant_id, company_id, customer_id). pdf_signed_url, uma vez gravado, não muda.
--    Status, is_current e espelhos de assinatura continuam livres: a revisão formal, a troca
--    de lote, a transferência de titularidade e o distrato dependem dessas colunas.
-- 3. Gatilhos do lado da assinatura: criar processo/participante ou avançar para VIEWED,
--    CLIENT_SIGNED, PARTIALLY_SIGNED ou SIGNED trava o contrato com FOR SHARE e recusa
--    contrato substituído ou cancelado. Termos de distrato (signed_document_type TERMO,
--    DESISTENCIA, TERMINATION) ficam de fora.
-- 4. Evidências imutáveis: participante SIGNED não muda status, data, hash, documento,
--    nome, IP, navegador, papel nem vínculo; processo com hash gravado não troca o hash;
--    processo SIGNED não sai de SIGNED. Linhas assinadas não podem ser apagadas.
-- 5. replace_current_contract_version: mesma função de Production (md5 22839f80…), com a
--    regra ampliada conferida depois do FOR UPDATE no contrato de origem.
--
-- Atomicidade: a troca de versão trava o contrato com FOR UPDATE; o UPDATE de conteúdo trava
-- a linha antes do gatilho BEFORE; a assinatura trava com FOR SHARE. FOR SHARE conflita com
-- FOR UPDATE e com FOR NO KEY UPDATE, então assinatura e sobrescrita do mesmo contrato são
-- serializadas. Em READ COMMITTED, cada consulta dentro das funções enxerga o que a transação
-- concorrente acabou de confirmar. Testes: pg-isolado-integridade/concurrency.test.mjs.

BEGIN;

CREATE OR REPLACE FUNCTION public.contract_signature_protection_state(p_contract_id uuid)
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_status text;
  v_mirror text;
  v_pdf text;
  v_signed_at timestamptz;
  v_processes text[];
  v_party_signed boolean;
BEGIN
  SELECT lower(btrim(coalesce(c.status, ''))), upper(btrim(coalesce(c.signature_status, ''))),
         nullif(btrim(coalesce(c.pdf_signed_url, '')), ''), c.signed_at
    INTO v_status, v_mirror, v_pdf, v_signed_at
  FROM public.contracts c
  WHERE c.id = p_contract_id;
  IF NOT FOUND THEN
    RETURN 'NONE';
  END IF;

  SELECT coalesce(array_agg(upper(btrim(coalesce(s.signature_status, '')))), ARRAY[]::text[])
    INTO v_processes
  FROM public.contract_signatures s
  WHERE s.contract_id = p_contract_id;

  SELECT EXISTS (
    SELECT 1 FROM public.contract_signature_parties p
    WHERE p.contract_id = p_contract_id
      AND (upper(btrim(coalesce(p.status, ''))) = 'SIGNED' OR p.signed_at IS NOT NULL)
  ) INTO v_party_signed;

  IF v_status IN ('assinado', 'signed')
     OR v_mirror IN ('SIGNED', 'COMPLETED')
     OR v_pdf IS NOT NULL
     OR v_signed_at IS NOT NULL
     OR v_processes && ARRAY['SIGNED', 'COMPLETED'] THEN
    RETURN 'SIGNED';
  END IF;
  IF v_party_signed
     OR v_mirror IN ('CLIENT_SIGNED', 'PARTIALLY_SIGNED')
     OR v_processes && ARRAY['CLIENT_SIGNED', 'PARTIALLY_SIGNED'] THEN
    RETURN 'PARTIALLY_SIGNED';
  END IF;
  IF v_mirror IN ('PENDING', 'SENT', 'VIEWED')
     OR v_processes && ARRAY['PENDING', 'SENT', 'VIEWED'] THEN
    RETURN 'IN_PROGRESS';
  END IF;
  RETURN 'NONE';
END;
$$;

REVOKE ALL ON FUNCTION public.contract_signature_protection_state(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.contract_signature_protection_state(uuid) TO service_role;

-- 2. Conteúdo do contrato
CREATE OR REPLACE FUNCTION public.contracts_guard_signed_content()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_state text;
  v_old_pdf text := nullif(btrim(coalesce(OLD.pdf_signed_url, '')), '');
BEGIN
  IF v_old_pdf IS NOT NULL
     AND nullif(btrim(coalesce(NEW.pdf_signed_url, '')), '') IS DISTINCT FROM v_old_pdf THEN
    RAISE EXCEPTION 'SIGNED_CONTRACT_CONTENT_IMMUTABLE: contrato %: a referência do PDF assinado não pode ser trocada nem removida.', OLD.id
      USING ERRCODE = 'P0001';
  END IF;

  IF NEW.generated_html IS NOT DISTINCT FROM OLD.generated_html
     AND NEW.html_content IS NOT DISTINCT FROM OLD.html_content
     AND NEW.contract_number IS NOT DISTINCT FROM OLD.contract_number
     AND NEW.version IS NOT DISTINCT FROM OLD.version
     AND NEW.regenerated_from IS NOT DISTINCT FROM OLD.regenerated_from
     AND NEW.sale_id IS NOT DISTINCT FROM OLD.sale_id
     AND NEW.tenant_id IS NOT DISTINCT FROM OLD.tenant_id
     AND NEW.company_id IS NOT DISTINCT FROM OLD.company_id
     AND NEW.customer_id IS NOT DISTINCT FROM OLD.customer_id THEN
    RETURN NEW;
  END IF;

  IF lower(btrim(coalesce(OLD.status, ''))) IN ('superseded', 'cancelado', 'cancelled', 'canceled') THEN
    RAISE EXCEPTION 'SIGNED_CONTRACT_CONTENT_IMMUTABLE: contrato % é versão histórica ou cancelada; conteúdo e identificação preservados.', OLD.id
      USING ERRCODE = 'P0001';
  END IF;

  v_state := public.contract_signature_protection_state(OLD.id);
  IF v_state <> 'NONE' THEN
    RAISE EXCEPTION 'SIGNED_CONTRACT_CONTENT_IMMUTABLE: contrato % (%); conteúdo e identificação preservados.', OLD.id, v_state
      USING ERRCODE = 'P0001';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_contracts_block_signed_html_change ON public.contracts;
DROP TRIGGER IF EXISTS trg_contracts_guard_signed_content ON public.contracts;
CREATE TRIGGER trg_contracts_guard_signed_content
  BEFORE UPDATE ON public.contracts
  FOR EACH ROW
  EXECUTE FUNCTION public.contracts_guard_signed_content();

-- 3. Lado da assinatura: o contrato precisa estar vigente ou ser nova versão ainda não substituída.
CREATE OR REPLACE FUNCTION public.contract_signature_assert_contract_signable(
  p_contract_id uuid,
  p_document_type text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_status text;
BEGIN
  IF upper(btrim(coalesce(p_document_type, ''))) IN ('TERMO', 'DESISTENCIA', 'TERMINATION') THEN
    RETURN;
  END IF;
  SELECT lower(btrim(coalesce(c.status, ''))) INTO v_status
  FROM public.contracts c
  WHERE c.id = p_contract_id
  FOR SHARE;
  IF v_status IN ('superseded', 'cancelado', 'cancelled', 'canceled') THEN
    RAISE EXCEPTION 'CONTRACT_NOT_SIGNABLE: contrato % foi substituído ou cancelado; a assinatura não foi registrada.', p_contract_id
      USING ERRCODE = 'P0001';
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.contract_signature_assert_contract_signable(uuid, text) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.contract_signatures_guard_signing()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_new text := upper(btrim(coalesce(NEW.signature_status, '')));
  v_old text;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    v_old := upper(btrim(coalesce(OLD.signature_status, '')));
    IF v_old = 'SIGNED' AND v_new <> 'SIGNED' THEN
      RAISE EXCEPTION 'SIGNATURE_EVIDENCE_IMMUTABLE: processo % já assinado não pode mudar de situação.', OLD.id
        USING ERRCODE = 'P0001';
    END IF;
    IF (OLD.signature_hash IS NOT NULL AND NEW.signature_hash IS DISTINCT FROM OLD.signature_hash)
       OR (OLD.vendor_signature_hash IS NOT NULL AND NEW.vendor_signature_hash IS DISTINCT FROM OLD.vendor_signature_hash)
       OR (OLD.vendor_signed_at IS NOT NULL AND NEW.vendor_signed_at IS DISTINCT FROM OLD.vendor_signed_at)
       OR ((OLD.signature_hash IS NOT NULL OR v_old = 'SIGNED') AND NEW.contract_id IS DISTINCT FROM OLD.contract_id) THEN
      RAISE EXCEPTION 'SIGNATURE_EVIDENCE_IMMUTABLE: evidência do processo % não pode ser alterada.', OLD.id
        USING ERRCODE = 'P0001';
    END IF;
    IF v_new = v_old AND NEW.contract_id IS NOT DISTINCT FROM OLD.contract_id THEN
      RETURN NEW;
    END IF;
  END IF;

  IF v_new IN ('CANCELLED', 'EXPIRED', 'ERROR') THEN
    RETURN NEW;
  END IF;
  PERFORM public.contract_signature_assert_contract_signable(NEW.contract_id, NEW.signed_document_type);
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_contract_signatures_guard_signing ON public.contract_signatures;
CREATE TRIGGER trg_contract_signatures_guard_signing
  BEFORE INSERT OR UPDATE ON public.contract_signatures
  FOR EACH ROW
  EXECUTE FUNCTION public.contract_signatures_guard_signing();

CREATE OR REPLACE FUNCTION public.contract_signature_parties_guard_signing()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_new text := upper(btrim(coalesce(NEW.status, '')));
  v_doc_type text;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF upper(btrim(coalesce(OLD.status, ''))) = 'SIGNED' AND (
         v_new <> 'SIGNED'
         OR NEW.signed_at IS DISTINCT FROM OLD.signed_at
         OR NEW.signature_hash IS DISTINCT FROM OLD.signature_hash
         OR NEW.signer_cpf IS DISTINCT FROM OLD.signer_cpf
         OR NEW.signer_name IS DISTINCT FROM OLD.signer_name
         OR NEW.ip_address IS DISTINCT FROM OLD.ip_address
         OR NEW.user_agent IS DISTINCT FROM OLD.user_agent
         OR NEW.role IS DISTINCT FROM OLD.role
         OR NEW.contract_id IS DISTINCT FROM OLD.contract_id
         OR NEW.contract_signature_id IS DISTINCT FROM OLD.contract_signature_id) THEN
      RAISE EXCEPTION 'SIGNATURE_EVIDENCE_IMMUTABLE: assinatura do participante % não pode ser alterada.', OLD.id
        USING ERRCODE = 'P0001';
    END IF;
    IF v_new = upper(btrim(coalesce(OLD.status, '')))
       AND NEW.contract_id IS NOT DISTINCT FROM OLD.contract_id THEN
      RETURN NEW;
    END IF;
  END IF;

  IF v_new IN ('CANCELLED', 'EXPIRED', 'ERROR') THEN
    RETURN NEW;
  END IF;
  SELECT s.signed_document_type INTO v_doc_type
  FROM public.contract_signatures s
  WHERE s.id = NEW.contract_signature_id;
  PERFORM public.contract_signature_assert_contract_signable(NEW.contract_id, v_doc_type);
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_contract_signature_parties_guard_signing ON public.contract_signature_parties;
CREATE TRIGGER trg_contract_signature_parties_guard_signing
  BEFORE INSERT OR UPDATE ON public.contract_signature_parties
  FOR EACH ROW
  EXECUTE FUNCTION public.contract_signature_parties_guard_signing();

CREATE OR REPLACE FUNCTION public.contract_signature_block_signed_delete()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_signed boolean;
BEGIN
  IF TG_TABLE_NAME = 'contract_signatures' THEN
    v_signed := upper(btrim(coalesce(OLD.signature_status, ''))) IN ('SIGNED', 'CLIENT_SIGNED', 'PARTIALLY_SIGNED')
      OR OLD.signature_hash IS NOT NULL;
  ELSE
    v_signed := upper(btrim(coalesce(OLD.status, ''))) = 'SIGNED' OR OLD.signed_at IS NOT NULL;
  END IF;
  IF v_signed THEN
    RAISE EXCEPTION 'SIGNATURE_EVIDENCE_IMMUTABLE: registro de assinatura % não pode ser apagado.', OLD.id
      USING ERRCODE = 'P0001';
  END IF;
  RETURN OLD;
END;
$$;

DROP TRIGGER IF EXISTS trg_contract_signatures_block_signed_delete ON public.contract_signatures;
CREATE TRIGGER trg_contract_signatures_block_signed_delete
  BEFORE DELETE ON public.contract_signatures
  FOR EACH ROW
  EXECUTE FUNCTION public.contract_signature_block_signed_delete();

DROP TRIGGER IF EXISTS trg_contract_signature_parties_block_signed_delete ON public.contract_signature_parties;
CREATE TRIGGER trg_contract_signature_parties_block_signed_delete
  BEFORE DELETE ON public.contract_signature_parties
  FOR EACH ROW
  EXECUTE FUNCTION public.contract_signature_block_signed_delete();

-- 5. Troca de versão: definição vigente em Production + regra ampliada.
CREATE OR REPLACE FUNCTION public.replace_current_contract_version(p_source_id uuid, p_row jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_source public.contracts%ROWTYPE;
  v_new public.contracts%ROWTYPE;
  v_previous_html text;
  v_status text;
  v_signature text := '';
  v_signed_pdf text := '';
  v_version integer;
  v_html text;
  v_column text;
  v_regenerated_by uuid;
  v_protection text;
BEGIN
  IF COALESCE(auth.role(), '') <> 'service_role' THEN
    RAISE EXCEPTION 'A regeneração do contrato só pode ser concluída pelo servidor.';
  END IF;
  IF p_source_id IS NULL OR p_row IS NULL OR jsonb_typeof(p_row) <> 'object' THEN
    RAISE EXCEPTION 'Dados da nova versão ausentes. Nenhuma versão foi alterada.';
  END IF;

  SELECT * INTO v_source
  FROM public.contracts
  WHERE id = p_source_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Contrato não encontrado. Nenhuma versão foi alterada.';
  END IF;
  IF v_source.sale_id IS NULL THEN
    RAISE EXCEPTION 'Contrato sem venda. Nenhuma versão foi alterada.';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('contract-version:' || v_source.sale_id::text));

  PERFORM 1
  FROM public.contracts
  WHERE sale_id = v_source.sale_id
    AND tenant_id IS NOT DISTINCT FROM v_source.tenant_id
    AND is_current IS TRUE
  FOR UPDATE;

  v_status := lower(trim(COALESCE(v_source.status, '')));
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'contracts' AND column_name = 'signature_status'
  ) THEN
    EXECUTE 'SELECT signature_status FROM public.contracts WHERE id = $1'
      INTO v_signature USING v_source.id;
  END IF;
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'contracts' AND column_name = 'pdf_signed_url'
  ) THEN
    EXECUTE 'SELECT pdf_signed_url FROM public.contracts WHERE id = $1'
      INTO v_signed_pdf USING v_source.id;
  END IF;
  IF v_status IN ('assinado', 'signed')
     OR upper(trim(COALESCE(v_signature, ''))) = 'SIGNED'
     OR COALESCE(v_signed_pdf, '') <> ''
     OR (
       to_regclass('public.contract_signatures') IS NOT NULL
       AND EXISTS (
         SELECT 1 FROM public.contract_signatures
         WHERE contract_id = v_source.id
           AND upper(COALESCE(signature_status, '')) = 'SIGNED'
       )
     )
  THEN
    RAISE EXCEPTION 'Contrato assinado não pode ser substituído. A versão vigente permanece.';
  END IF;

  v_protection := public.contract_signature_protection_state(v_source.id);
  IF v_protection = 'SIGNED' THEN
    RAISE EXCEPTION 'Contrato assinado não pode ser substituído. A versão vigente permanece.';
  ELSIF v_protection = 'PARTIALLY_SIGNED' THEN
    RAISE EXCEPTION 'Contrato com assinatura parcial não pode ser substituído. A versão vigente permanece.';
  ELSIF v_protection = 'IN_PROGRESS' THEN
    RAISE EXCEPTION 'Contrato com assinatura em andamento. Cancele a solicitação antes de regenerar.';
  END IF;
  IF v_status IN ('superseded', 'cancelado', 'cancelled', 'canceled') OR v_source.is_current IS FALSE THEN
    RAISE EXCEPTION 'Versão histórica ou cancelada não pode ser regenerada. Nenhuma versão foi alterada.';
  END IF;
  IF to_regclass('public.sale_contract_revisions') IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.sale_contract_revisions r
    WHERE r.new_contract_id = v_source.id
       OR (r.source_contract_id = v_source.id
           AND r.status IN ('PENDING', 'GENERATED', 'AWAITING_SIGNATURE', 'SIGNED_PENDING_APPLY', 'APPLY_BLOCKED'))
  ) THEN
    RAISE EXCEPTION 'Contrato vinculado a alteração contratual formal. Nenhuma versão foi alterada.';
  END IF;

  v_previous_html := v_source.generated_html;
  SELECT COALESCE(MAX(version), 0) + 1 INTO v_version
  FROM public.contracts
  WHERE sale_id = v_source.sale_id;

  v_new := v_source;
  v_new.id := gen_random_uuid();
  v_new.status := 'ativo';
  v_new.is_current := true;
  v_new.version := v_version;
  v_new.regenerated_from := v_source.id;
  v_new.regenerated_at := timezone('utc', now());
  v_new.created_at := timezone('utc', now());
  v_html := NULLIF(p_row->>'generated_html', '');
  IF v_html IS NULL THEN
    v_html := NULLIF(p_row->>'html_content', '');
  END IF;
  IF v_html IS NOT NULL THEN
    v_new.generated_html := v_html;
  END IF;
  IF NULLIF(p_row->>'contract_number', '') IS NOT NULL THEN
    v_new.contract_number := p_row->>'contract_number';
  END IF;

  UPDATE public.contracts
  SET is_current = false
  WHERE sale_id = v_source.sale_id
    AND tenant_id IS NOT DISTINCT FROM v_source.tenant_id
    AND is_current IS TRUE;

  INSERT INTO public.contracts
  SELECT (v_new).*;

  FOREACH v_column IN ARRAY ARRAY[
    'html_content', 'contract_html', 'content', 'html',
    'pdf_signed_url', 'signature_token', 'signature_status',
    'signature_sent_at', 'signature_viewed_at', 'signed_at',
    'signed_by_name', 'signed_by_cpf', 'signed_ip', 'signed_user_agent',
    'signature_expires_at'
  ]
  LOOP
    IF EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'contracts' AND column_name = v_column
    ) THEN
      IF v_column IN ('html_content', 'contract_html', 'content', 'html') THEN
        EXECUTE format('UPDATE public.contracts SET %I = $1 WHERE id = $2', v_column)
          USING COALESCE(v_html, v_new.generated_html), v_new.id;
      ELSE
        EXECUTE format('UPDATE public.contracts SET %I = NULL WHERE id = $1', v_column)
          USING v_new.id;
      END IF;
    END IF;
  END LOOP;

  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'contracts' AND column_name = 'needs_regenerar'
  ) THEN
    EXECUTE 'UPDATE public.contracts SET needs_regenerar = false WHERE id = $1'
      USING v_new.id;
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'contracts' AND column_name = 'pdf_url'
  ) THEN
    EXECUTE 'UPDATE public.contracts SET pdf_url = NULL WHERE id = $1'
      USING v_new.id;
  END IF;

  v_regenerated_by := NULLIF(p_row->>'regenerated_by', '')::uuid;
  IF v_regenerated_by IS NOT NULL AND EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'contracts' AND column_name = 'regenerated_by'
  ) THEN
    EXECUTE 'UPDATE public.contracts SET regenerated_by = $1 WHERE id = $2'
      USING v_regenerated_by, v_new.id;
  END IF;

  UPDATE public.contracts
  SET status = 'superseded',
      is_current = false,
      regenerated_at = v_new.regenerated_at
  WHERE id = v_source.id;

  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'contracts' AND column_name = 'superseded_by'
  ) THEN
    EXECUTE 'UPDATE public.contracts SET superseded_by = $1 WHERE id = $2'
      USING v_new.id, v_source.id;
  END IF;

  IF (SELECT generated_html FROM public.contracts WHERE id = v_source.id)
     IS DISTINCT FROM v_previous_html THEN
    RAISE EXCEPTION 'O HTML da versão anterior foi alterado. A regeneração foi desfeita.';
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'id', v_new.id,
    'version', v_version,
    'sourceId', v_source.id
  );
END;
$function$;

COMMIT;

-- Reversão (volta ao estado atual de Production; a função de troca de versão deve ser
-- recriada com supabase/migrations/20261118150000_fix_replace_current_contract_version_existing_columns.sql):
-- BEGIN;
-- DROP TRIGGER IF EXISTS trg_contracts_guard_signed_content ON public.contracts;
-- DROP TRIGGER IF EXISTS trg_contract_signatures_guard_signing ON public.contract_signatures;
-- DROP TRIGGER IF EXISTS trg_contract_signature_parties_guard_signing ON public.contract_signature_parties;
-- DROP TRIGGER IF EXISTS trg_contract_signatures_block_signed_delete ON public.contract_signatures;
-- DROP TRIGGER IF EXISTS trg_contract_signature_parties_block_signed_delete ON public.contract_signature_parties;
-- DROP FUNCTION IF EXISTS public.contracts_guard_signed_content();
-- DROP FUNCTION IF EXISTS public.contract_signatures_guard_signing();
-- DROP FUNCTION IF EXISTS public.contract_signature_parties_guard_signing();
-- DROP FUNCTION IF EXISTS public.contract_signature_block_signed_delete();
-- DROP FUNCTION IF EXISTS public.contract_signature_assert_contract_signable(uuid, text);
-- DROP FUNCTION IF EXISTS public.contract_signature_protection_state(uuid);
-- COMMIT;
