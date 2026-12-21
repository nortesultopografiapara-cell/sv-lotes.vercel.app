-- Termo Aditivo de Alteração de Vencimentos (contrato assinado).
-- Aditivo: cria tabela própria, funções service_role e gatilhos de bloqueio de emissão.
-- Não altera funções existentes, contratos, assinaturas, parcelas ou cobranças já gravadas.
-- O contrato original assinado permanece vigente e intacto; o aditivo complementa a cláusula de vencimentos.
-- Aplicar somente no Develop até autorização expressa para Production.

BEGIN;

CREATE TABLE IF NOT EXISTS public.sale_due_date_amendments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  sale_id uuid NOT NULL,
  contract_id uuid NOT NULL,
  customer_id uuid NULL,
  project_id uuid NULL,
  block_id uuid NULL,
  status text NOT NULL DEFAULT 'DRAFT',
  reason text NOT NULL,
  old_first_due_date date NOT NULL,
  new_first_due_date date NOT NULL,
  old_last_due_date date NULL,
  new_last_due_date date NULL,
  installments_count integer NOT NULL,
  plan jsonb NOT NULL,
  plan_hash text NULL,
  document_number text NULL,
  html_snapshot text NULL,
  content_hash text NULL,
  document_id uuid NULL,
  signed_document_id uuid NULL,
  signature_id uuid NULL,
  idempotency_key text NULL,
  operator_user_id uuid NOT NULL,
  generated_at timestamptz NULL,
  sent_at timestamptz NULL,
  signed_at timestamptz NULL,
  applied_at timestamptz NULL,
  applied_by uuid NULL,
  apply_attempts integer NOT NULL DEFAULT 0,
  last_apply_attempt_at timestamptz NULL,
  apply_error_code text NULL,
  apply_error text NULL,
  cancelled_at timestamptz NULL,
  cancelled_by uuid NULL,
  cancel_reason text NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT sale_due_date_amendments_status_check CHECK (
    status IN (
      'DRAFT',
      'GENERATED',
      'AWAITING_SIGNATURE',
      'SIGNED_PENDING_APPLY',
      'APPLIED',
      'APPLY_BLOCKED',
      'CANCELLED',
      'EXPIRED'
    )
  ),
  CONSTRAINT sale_due_date_amendments_reason_len CHECK (char_length(btrim(reason)) BETWEEN 10 AND 2000),
  CONSTRAINT sale_due_date_amendments_count_check CHECK (installments_count > 0),
  CONSTRAINT sale_due_date_amendments_plan_object CHECK (jsonb_typeof(plan) = 'object')
);

COMMENT ON TABLE public.sale_due_date_amendments IS
  'Termos aditivos de alteração de vencimentos. O contrato original assinado é preservado; o novo cronograma só vale após a assinatura de todas as partes e a aplicação atômica.';

CREATE UNIQUE INDEX IF NOT EXISTS sale_due_date_amendments_inflight_uidx
  ON public.sale_due_date_amendments (sale_id)
  WHERE status IN ('DRAFT', 'GENERATED', 'AWAITING_SIGNATURE', 'SIGNED_PENDING_APPLY', 'APPLY_BLOCKED');

CREATE UNIQUE INDEX IF NOT EXISTS sale_due_date_amendments_idempotency_uidx
  ON public.sale_due_date_amendments (company_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS sale_due_date_amendments_document_number_uidx
  ON public.sale_due_date_amendments (company_id, document_number)
  WHERE document_number IS NOT NULL;

CREATE INDEX IF NOT EXISTS sale_due_date_amendments_sale_idx
  ON public.sale_due_date_amendments (sale_id, created_at DESC);

CREATE INDEX IF NOT EXISTS sale_due_date_amendments_signature_idx
  ON public.sale_due_date_amendments (signature_id)
  WHERE signature_id IS NOT NULL;

ALTER TABLE public.sale_due_date_amendments ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS sale_due_date_amendments_tenant_select ON public.sale_due_date_amendments;
CREATE POLICY sale_due_date_amendments_tenant_select
  ON public.sale_due_date_amendments
  FOR SELECT
  USING (public.is_super_admin() OR company_id = public.current_tenant_id());

REVOKE ALL ON TABLE public.sale_due_date_amendments FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.sale_due_date_amendments TO authenticated;
GRANT ALL ON TABLE public.sale_due_date_amendments TO service_role;

-- Integridade: plano e termo imutáveis, transições controladas, sem exclusão.
CREATE OR REPLACE FUNCTION public.sale_due_date_amendments_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_ok boolean := false;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Aditivos de vencimento não podem ser excluídos. O histórico permanece preservado.';
  END IF;

  IF TG_OP = 'INSERT' THEN
    NEW.status := COALESCE(NEW.status, 'DRAFT');
    IF NEW.status <> 'DRAFT' THEN
      RAISE EXCEPTION 'Aditivo de vencimentos deve nascer como rascunho.';
    END IF;
    NEW.plan_hash := encode(sha256(convert_to(NEW.plan::text, 'UTF8')), 'hex');
    IF NEW.html_snapshot IS NOT NULL THEN
      NEW.content_hash := encode(sha256(convert_to(NEW.html_snapshot, 'UTF8')), 'hex');
    END IF;
    NEW.created_at := now();
    NEW.updated_at := now();
    RETURN NEW;
  END IF;

  IF NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.sale_id IS DISTINCT FROM OLD.sale_id
     OR NEW.contract_id IS DISTINCT FROM OLD.contract_id
     OR NEW.reason IS DISTINCT FROM OLD.reason
     OR NEW.old_first_due_date IS DISTINCT FROM OLD.old_first_due_date
     OR NEW.new_first_due_date IS DISTINCT FROM OLD.new_first_due_date
     OR NEW.old_last_due_date IS DISTINCT FROM OLD.old_last_due_date
     OR NEW.new_last_due_date IS DISTINCT FROM OLD.new_last_due_date
     OR NEW.installments_count IS DISTINCT FROM OLD.installments_count
     OR NEW.plan IS DISTINCT FROM OLD.plan
     OR NEW.plan_hash IS DISTINCT FROM OLD.plan_hash
     OR NEW.operator_user_id IS DISTINCT FROM OLD.operator_user_id
     OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'O plano aprovado do aditivo é imutável.';
  END IF;

  IF OLD.document_number IS NOT NULL AND NEW.document_number IS DISTINCT FROM OLD.document_number THEN
    RAISE EXCEPTION 'O número do aditivo é imutável.';
  END IF;
  IF OLD.html_snapshot IS NOT NULL AND NEW.html_snapshot IS DISTINCT FROM OLD.html_snapshot THEN
    RAISE EXCEPTION 'O conteúdo do aditivo gerado é imutável.';
  END IF;
  IF OLD.document_id IS NOT NULL AND NEW.document_id IS DISTINCT FROM OLD.document_id THEN
    RAISE EXCEPTION 'O documento original do aditivo é imutável.';
  END IF;
  IF OLD.signed_document_id IS NOT NULL AND NEW.signed_document_id IS DISTINCT FROM OLD.signed_document_id THEN
    RAISE EXCEPTION 'O documento assinado do aditivo é imutável.';
  END IF;
  IF OLD.html_snapshot IS NULL AND NEW.html_snapshot IS NOT NULL THEN
    NEW.content_hash := encode(sha256(convert_to(NEW.html_snapshot, 'UTF8')), 'hex');
  ELSIF NEW.content_hash IS DISTINCT FROM OLD.content_hash THEN
    RAISE EXCEPTION 'A impressão digital do aditivo é imutável.';
  END IF;

  IF NEW.signature_id IS DISTINCT FROM OLD.signature_id
     AND OLD.status NOT IN ('GENERATED', 'AWAITING_SIGNATURE', 'EXPIRED') THEN
    RAISE EXCEPTION 'A assinatura vinculada ao aditivo não pode ser trocada nesta fase.';
  END IF;

  IF NEW.status IS DISTINCT FROM OLD.status THEN
    v_ok := CASE OLD.status
      WHEN 'DRAFT' THEN NEW.status IN ('GENERATED', 'CANCELLED')
      WHEN 'GENERATED' THEN NEW.status IN ('AWAITING_SIGNATURE', 'CANCELLED')
      WHEN 'AWAITING_SIGNATURE' THEN NEW.status IN ('SIGNED_PENDING_APPLY', 'CANCELLED', 'EXPIRED')
      WHEN 'EXPIRED' THEN NEW.status IN ('AWAITING_SIGNATURE', 'CANCELLED')
      WHEN 'SIGNED_PENDING_APPLY' THEN NEW.status IN ('APPLIED', 'APPLY_BLOCKED')
      WHEN 'APPLY_BLOCKED' THEN NEW.status IN ('APPLIED')
      ELSE false
    END;
    IF NOT v_ok THEN
      RAISE EXCEPTION 'Transição de situação do aditivo não permitida: % → %.', OLD.status, NEW.status;
    END IF;
  ELSIF OLD.status = 'CANCELLED'
     OR (OLD.status = 'APPLIED' AND NOT (
          OLD.signed_document_id IS NULL
          AND NEW.signed_document_id IS NOT NULL
          AND (to_jsonb(NEW) - 'signed_document_id' - 'updated_at') = (to_jsonb(OLD) - 'signed_document_id' - 'updated_at')
        )) THEN
    RAISE EXCEPTION 'Aditivo encerrado não pode ser alterado.';
  END IF;

  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.sale_due_date_amendments_guard() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS sale_due_date_amendments_guard_ins ON public.sale_due_date_amendments;
CREATE TRIGGER sale_due_date_amendments_guard_ins
  BEFORE INSERT ON public.sale_due_date_amendments
  FOR EACH ROW EXECUTE FUNCTION public.sale_due_date_amendments_guard();

DROP TRIGGER IF EXISTS sale_due_date_amendments_guard_upd ON public.sale_due_date_amendments;
CREATE TRIGGER sale_due_date_amendments_guard_upd
  BEFORE UPDATE ON public.sale_due_date_amendments
  FOR EACH ROW EXECUTE FUNCTION public.sale_due_date_amendments_guard();

DROP TRIGGER IF EXISTS sale_due_date_amendments_guard_del ON public.sale_due_date_amendments;
CREATE TRIGGER sale_due_date_amendments_guard_del
  BEFORE DELETE ON public.sale_due_date_amendments
  FOR EACH ROW EXECUTE FUNCTION public.sale_due_date_amendments_guard();

-- Aditivo em tramitação: bloqueia emissões bancárias e novos aditivos da mesma venda.
CREATE OR REPLACE FUNCTION public.sale_due_date_amendment_block_reason(p_sale_id uuid)
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT CASE
    WHEN a.status = 'APPLY_BLOCKED' THEN
      'O aditivo de vencimentos ' || COALESCE(a.document_number, '') || ' foi assinado, mas ainda não foi aplicado ao financeiro. Resolva o impedimento no aditivo antes de emitir cobranças.'
    WHEN a.status = 'SIGNED_PENDING_APPLY' THEN
      'O aditivo de vencimentos ' || COALESCE(a.document_number, '') || ' está sendo aplicado ao financeiro. Aguarde a conclusão para emitir cobranças.'
    ELSE
      'Existe um aditivo de vencimentos em tramitação para esta venda. As cobranças só podem ser emitidas depois da assinatura e da aplicação do novo cronograma, ou após o cancelamento da solicitação.'
  END
  FROM public.sale_due_date_amendments a
  WHERE a.sale_id = p_sale_id
    AND a.status IN ('DRAFT', 'GENERATED', 'AWAITING_SIGNATURE', 'SIGNED_PENDING_APPLY', 'APPLY_BLOCKED')
  ORDER BY a.created_at DESC
  LIMIT 1
$$;

REVOKE ALL ON FUNCTION public.sale_due_date_amendment_block_reason(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sale_due_date_amendment_block_reason(uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.guard_charge_emission_during_due_date_amendment()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_j jsonb := to_jsonb(NEW);
  v_sale uuid := NULL;
  v_ref text;
  v_reason text;
  v_uuid_re constant text := '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
BEGIN
  v_ref := NULLIF(btrim(COALESCE(v_j->>'sale_id', '')), '');
  IF v_ref IS NOT NULL AND v_ref ~ v_uuid_re THEN
    v_sale := v_ref::uuid;
  END IF;
  IF v_sale IS NULL THEN
    v_ref := NULLIF(btrim(COALESCE(v_j->>'finance_receipt_id', v_j->>'installment_id', v_j->>'receipt_id', '')), '');
    IF v_ref IS NOT NULL AND v_ref ~ v_uuid_re THEN
      SELECT fr.sale_id INTO v_sale FROM public.finance_receipts fr WHERE fr.id = v_ref::uuid;
    END IF;
  END IF;
  IF v_sale IS NULL THEN
    RETURN NEW;
  END IF;
  -- Gatilhos BEFORE disparam em ordem alfabética: este roda antes de
  -- trg_c6_bolepix_reservation_acquire_sale_lock. Sem o lock aqui, a leitura
  -- não enxergaria um aditivo sendo criado em transação ainda aberta.
  IF to_regprocedure('public.acquire_sale_bank_finance_lock(uuid)') IS NOT NULL THEN
    PERFORM public.acquire_sale_bank_finance_lock(v_sale);
  ELSE
    PERFORM pg_advisory_xact_lock(hashtext('sale-bank-and-finance:' || v_sale::text));
  END IF;
  v_reason := public.sale_due_date_amendment_block_reason(v_sale);
  IF v_reason IS NOT NULL THEN
    RAISE EXCEPTION 'DUE_DATE_AMENDMENT_PENDING: %', v_reason USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.guard_charge_emission_during_due_date_amendment() FROM PUBLIC, anon, authenticated;

-- Somente tabelas gravadas ANTES da chamada ao banco (reservas, tentativas e jobs).
-- Tabelas de persistência pós-emissão (bank_charges, company_asaas_charges, c6_bolepix_official)
-- ficam de fora: bloquear ali deixaria cobrança emitida no banco sem registro local.
DO $$
DECLARE
  v_table text;
BEGIN
  FOREACH v_table IN ARRAY ARRAY[
    'company_asaas_charge_attempts',
    'c6_bolepix_reservations',
    'sale_charge_emission_reservations',
    'charge_emission_jobs',
    'bank_charge_jobs',
    'asaas_charge_jobs'
  ] LOOP
    IF to_regclass('public.' || v_table) IS NOT NULL THEN
      EXECUTE format(
        'DROP TRIGGER IF EXISTS due_date_amendment_charge_guard ON public.%I', v_table
      );
      EXECUTE format(
        'CREATE TRIGGER due_date_amendment_charge_guard BEFORE INSERT ON public.%I '
        'FOR EACH ROW EXECUTE FUNCTION public.guard_charge_emission_during_due_date_amendment()',
        v_table
      );
    END IF;
  END LOOP;
END $$;

-- Conferência única usada na criação, antes de cada assinatura e na aplicação.
-- Retorna NULL quando o plano continua íntegro; senão {code, message}.
CREATE OR REPLACE FUNCTION public.sale_due_date_amendment_plan_issue(
  p_sale_id uuid,
  p_company_id uuid,
  p_contract_id uuid,
  p_plan jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_sale public.sales%ROWTYPE;
  v_sale_j jsonb;
  v_contract record;
  v_item jsonb;
  v_row public.finance_receipts%ROWTYPE;
  v_new_first date;
  v_base integer;
  v_expected date;
  v_plan_ids uuid[] := ARRAY[]::uuid[];
  v_active_count integer;
  v_charge text;
  v_correction text;
BEGIN
  IF p_plan IS NULL OR jsonb_typeof(p_plan) <> 'object'
     OR jsonb_typeof(p_plan->'updates') <> 'array'
     OR jsonb_typeof(p_plan->'preserved') <> 'array' THEN
    RETURN jsonb_build_object('code', 'plan_invalid', 'message', 'Plano do aditivo inválido.');
  END IF;

  SELECT * INTO v_sale FROM public.sales WHERE id = p_sale_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('code', 'not_found', 'message', 'Venda não encontrada.');
  END IF;
  v_sale_j := to_jsonb(v_sale);
  IF COALESCE(v_sale.company_id, v_sale.tenant_id) IS DISTINCT FROM p_company_id
     AND v_sale.tenant_id IS DISTINCT FROM p_company_id THEN
    RETURN jsonb_build_object('code', 'tenant_mismatch', 'message', 'A venda não pertence a esta empresa.');
  END IF;
  IF lower(COALESCE(v_sale_j->>'status', '')) ~ '(cancel|distrat|desist|rescind|rescis)' THEN
    RETURN jsonb_build_object('code', 'sale_closed', 'message', 'A venda não está ativa. O aditivo não pode ser aplicado.');
  END IF;
  IF (p_plan->>'saleId') IS DISTINCT FROM p_sale_id::text
     OR (p_plan->>'companyId') IS DISTINCT FROM p_company_id::text
     OR (p_plan->>'contractId') IS DISTINCT FROM p_contract_id::text THEN
    RETURN jsonb_build_object('code', 'plan_mismatch', 'message', 'O plano do aditivo não corresponde a esta venda.');
  END IF;

  SELECT c.id, c.sale_id, c.status, c.is_current INTO v_contract
  FROM public.contracts c WHERE c.id = p_contract_id;
  IF NOT FOUND OR v_contract.sale_id IS DISTINCT FROM p_sale_id THEN
    RETURN jsonb_build_object('code', 'contract_missing', 'message', 'O contrato original não foi encontrado para esta venda.');
  END IF;
  IF v_contract.is_current IS FALSE
     OR lower(COALESCE(v_contract.status, '')) IN ('cancelado', 'cancelled', 'canceled', 'superseded') THEN
    RETURN jsonb_build_object('code', 'contract_changed', 'message', 'O contrato original deixou de ser o vigente. O aditivo não pode ser aplicado.');
  END IF;

  IF COALESCE((v_sale_j->>'use_balloon_installments')::boolean, false)
     OR (to_regclass('public.sale_balloon_installments') IS NOT NULL
         AND EXISTS (SELECT 1 FROM public.sale_balloon_installments b WHERE b.sale_id = p_sale_id)) THEN
    RETURN jsonb_build_object('code', 'balloon', 'message', 'Vendas com parcelas balão ainda não podem ter vencimentos alterados por aditivo.');
  END IF;
  v_correction := upper(regexp_replace(COALESCE(v_sale_j->>'installment_correction_type', ''), '[\s-]', '', 'g'));
  IF v_correction IN ('IPCA', 'IGPM', 'IGPMFGV', 'INCC') THEN
    RETURN jsonb_build_object('code', 'indexed', 'message', 'Vendas com correção por índice ainda não podem ter vencimentos alterados por aditivo.');
  END IF;

  v_new_first := NULLIF(p_plan->>'newFirstDueDate', '')::date;
  IF v_new_first IS NULL THEN
    RETURN jsonb_build_object('code', 'plan_invalid', 'message', 'Nova data da primeira parcela ausente no plano.');
  END IF;
  SELECT min((x->>'installment_number')::integer) INTO v_base
  FROM jsonb_array_elements(p_plan->'updates') x;
  IF v_base IS NULL THEN
    RETURN jsonb_build_object('code', 'plan_invalid', 'message', 'O plano não contém parcelas do lote.');
  END IF;

  FOR v_item IN SELECT value FROM jsonb_array_elements(p_plan->'updates') LOOP
    SELECT * INTO v_row FROM public.finance_receipts
    WHERE id = (v_item->>'id')::uuid AND sale_id = p_sale_id;
    IF NOT FOUND THEN
      RETURN jsonb_build_object('code', 'receipt_missing', 'message', 'Uma parcela do plano não pertence mais a esta venda.');
    END IF;
    IF lower(COALESCE(v_row.status, '')) LIKE '%cancel%' THEN
      RETURN jsonb_build_object('code', 'receipt_cancelled', 'message', 'Uma parcela do plano foi cancelada depois da geração do aditivo.');
    END IF;
    IF lower(btrim(COALESCE(v_row.status, ''))) IN ('pago', 'paid', 'paga')
       OR v_row.paid_at IS NOT NULL OR COALESCE(v_row.paid_amount, 0) > 0.009 THEN
      RETURN jsonb_build_object('code', 'paid', 'message',
        'A parcela ' || COALESCE(v_row.installment_number::text, '?') || ' recebeu pagamento depois da geração do aditivo. Parcelas pagas não têm vencimento alterado.');
    END IF;
    IF abs(COALESCE(v_row.amount, 0) - COALESCE((v_item->>'amount')::numeric, -1)) > 0.009 THEN
      RETURN jsonb_build_object('code', 'amount_changed', 'message',
        'O valor da parcela ' || COALESCE(v_row.installment_number::text, '?') || ' mudou depois da geração do aditivo.');
    END IF;
    IF v_row.installment_number IS DISTINCT FROM (v_item->>'installment_number')::integer THEN
      RETURN jsonb_build_object('code', 'number_changed', 'message', 'A numeração das parcelas mudou depois da geração do aditivo.');
    END IF;
    IF v_row.due_date IS DISTINCT FROM (v_item->>'old_due_date')::date THEN
      RETURN jsonb_build_object('code', 'due_changed', 'message',
        'O vencimento da parcela ' || COALESCE(v_row.installment_number::text, '?') || ' foi alterado por outra operação depois da geração do aditivo.');
    END IF;
    v_expected := (v_new_first + make_interval(months => v_row.installment_number - v_base))::date;
    IF v_expected IS DISTINCT FROM (v_item->>'new_due_date')::date THEN
      RETURN jsonb_build_object('code', 'plan_invalid', 'message', 'O novo cronograma do plano não é mensal e regular.');
    END IF;
    v_plan_ids := array_append(v_plan_ids, v_row.id);
  END LOOP;

  FOR v_item IN SELECT value FROM jsonb_array_elements(p_plan->'preserved') LOOP
    SELECT * INTO v_row FROM public.finance_receipts
    WHERE id = (v_item->>'id')::uuid AND sale_id = p_sale_id;
    IF NOT FOUND THEN
      RETURN jsonb_build_object('code', 'receipt_missing', 'message', 'Um recebível preservado não pertence mais a esta venda.');
    END IF;
    IF lower(COALESCE(v_row.status, '')) LIKE '%cancel%' THEN
      RETURN jsonb_build_object('code', 'receipt_cancelled', 'message', 'A entrada ou o sinal preservado foi cancelado depois da geração do aditivo.');
    END IF;
    IF abs(COALESCE(v_row.amount, 0) - COALESCE((v_item->>'amount')::numeric, -1)) > 0.009
       OR v_row.due_date IS DISTINCT FROM NULLIF(v_item->>'due_date', '')::date THEN
      RETURN jsonb_build_object('code', 'preserved_changed', 'message', 'A entrada ou o sinal foi alterado depois da geração do aditivo.');
    END IF;
    v_plan_ids := array_append(v_plan_ids, v_row.id);
  END LOOP;

  SELECT count(*)::integer INTO v_active_count
  FROM public.finance_receipts fr
  WHERE fr.sale_id = p_sale_id
    AND lower(COALESCE(fr.status, '')) NOT LIKE '%cancel%';
  IF v_active_count <> COALESCE(array_length(v_plan_ids, 1), 0)
     OR EXISTS (
       SELECT 1 FROM public.finance_receipts fr
       WHERE fr.sale_id = p_sale_id
         AND lower(COALESCE(fr.status, '')) NOT LIKE '%cancel%'
         AND NOT (fr.id = ANY (v_plan_ids))
     ) THEN
    RETURN jsonb_build_object('code', 'receipts_changed', 'message', 'As parcelas desta venda mudaram depois da geração do aditivo.');
  END IF;

  IF to_regprocedure('public.sale_finance_charge_activity_block_reason(uuid)') IS NULL THEN
    RETURN jsonb_build_object('code', 'schema', 'message', 'Verificação de cobranças bancárias indisponível neste ambiente.');
  END IF;
  v_charge := public.sale_finance_charge_activity_block_reason(p_sale_id);
  IF v_charge IS NOT NULL THEN
    RETURN jsonb_build_object('code', 'charges', 'message', v_charge || ' Cobranças emitidas impedem a alteração de vencimentos.');
  END IF;

  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.sale_due_date_amendment_plan_issue(uuid, uuid, uuid, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sale_due_date_amendment_plan_issue(uuid, uuid, uuid, jsonb) TO service_role;

CREATE OR REPLACE FUNCTION public.create_sale_due_date_amendment(p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_sale_id uuid := NULLIF(p_payload->>'sale_id', '')::uuid;
  v_company uuid := NULLIF(p_payload->>'company_id', '')::uuid;
  v_contract uuid := NULLIF(p_payload->>'contract_id', '')::uuid;
  v_key text := NULLIF(btrim(COALESCE(p_payload->>'idempotency_key', '')), '');
  v_existing public.sale_due_date_amendments%ROWTYPE;
  v_issue jsonb;
  v_id uuid;
BEGIN
  IF COALESCE(auth.role(), '') <> 'service_role' THEN
    RAISE EXCEPTION 'Aditivo de vencimentos só pode ser criado pelo servidor.';
  END IF;
  IF v_sale_id IS NULL OR v_company IS NULL OR v_contract IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'invalid', 'message', 'Dados obrigatórios ausentes.');
  END IF;

  PERFORM public.acquire_sale_bank_finance_lock(v_sale_id);

  IF v_key IS NOT NULL THEN
    SELECT * INTO v_existing FROM public.sale_due_date_amendments
    WHERE company_id = v_company AND idempotency_key = v_key;
    IF FOUND THEN
      IF v_existing.sale_id IS DISTINCT FROM v_sale_id THEN
        RETURN jsonb_build_object('ok', false, 'code', 'idempotency_conflict', 'message', 'Chave de repetição já usada em outra venda.');
      END IF;
      RETURN jsonb_build_object('ok', true, 'id', v_existing.id, 'reused', true, 'status', v_existing.status);
    END IF;
  END IF;

  SELECT * INTO v_existing FROM public.sale_due_date_amendments
  WHERE sale_id = v_sale_id
    AND status IN ('DRAFT', 'GENERATED', 'AWAITING_SIGNATURE', 'SIGNED_PENDING_APPLY', 'APPLY_BLOCKED')
  LIMIT 1;
  IF FOUND THEN
    RETURN jsonb_build_object(
      'ok', false,
      'code', 'in_flight',
      'message', 'Já existe um aditivo de vencimentos em tramitação para esta venda.',
      'id', v_existing.id
    );
  END IF;

  v_issue := public.sale_due_date_amendment_plan_issue(v_sale_id, v_company, v_contract, p_payload->'plan');
  IF v_issue IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false) || v_issue;
  END IF;

  INSERT INTO public.sale_due_date_amendments (
    company_id, sale_id, contract_id, customer_id, project_id, block_id,
    status, reason, old_first_due_date, new_first_due_date, old_last_due_date, new_last_due_date,
    installments_count, plan, idempotency_key, operator_user_id
  ) VALUES (
    v_company, v_sale_id, v_contract,
    NULLIF(p_payload->>'customer_id', '')::uuid,
    NULLIF(p_payload->>'project_id', '')::uuid,
    NULLIF(p_payload->>'block_id', '')::uuid,
    'DRAFT',
    btrim(p_payload->>'reason'),
    (p_payload->'plan'->>'oldFirstDueDate')::date,
    (p_payload->'plan'->>'newFirstDueDate')::date,
    NULLIF(p_payload->'plan'->>'oldLastDueDate', '')::date,
    NULLIF(p_payload->'plan'->>'newLastDueDate', '')::date,
    jsonb_array_length(p_payload->'plan'->'updates'),
    p_payload->'plan',
    v_key,
    (p_payload->>'operator_user_id')::uuid
  )
  RETURNING id INTO v_id;

  INSERT INTO public.audit_logs (tenant_id, company_id, user_id, action, module, reference_id, description)
  VALUES (
    v_company, v_company, (p_payload->>'operator_user_id')::uuid,
    'sale_due_date_amendment_created', 'SALES', v_sale_id,
    left('Aditivo de vencimentos criado. aditivo=' || v_id::text
      || ' primeira_parcela ' || (p_payload->'plan'->>'oldFirstDueDate') || ' -> ' || (p_payload->'plan'->>'newFirstDueDate')
      || ' parcelas=' || jsonb_array_length(p_payload->'plan'->'updates')::text, 4000)
  );

  RETURN jsonb_build_object('ok', true, 'id', v_id, 'reused', false, 'status', 'DRAFT');
EXCEPTION
  WHEN unique_violation THEN
    RETURN jsonb_build_object('ok', false, 'code', 'in_flight', 'message', 'Já existe um aditivo de vencimentos em tramitação para esta venda.');
END;
$$;

REVOKE ALL ON FUNCTION public.create_sale_due_date_amendment(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_sale_due_date_amendment(jsonb) TO service_role;

CREATE OR REPLACE FUNCTION public.check_sale_due_date_amendment(p_amendment_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_a public.sale_due_date_amendments%ROWTYPE;
  v_issue jsonb;
BEGIN
  IF COALESCE(auth.role(), '') <> 'service_role' THEN
    RAISE EXCEPTION 'Conferência do aditivo só pode ser feita pelo servidor.';
  END IF;
  SELECT * INTO v_a FROM public.sale_due_date_amendments WHERE id = p_amendment_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'not_found', 'message', 'Aditivo não encontrado.');
  END IF;
  PERFORM public.acquire_sale_bank_finance_lock(v_a.sale_id);
  IF v_a.plan_hash IS DISTINCT FROM encode(sha256(convert_to(v_a.plan::text, 'UTF8')), 'hex') THEN
    RETURN jsonb_build_object('ok', false, 'code', 'plan_hash', 'message', 'O plano aprovado do aditivo não confere com a impressão digital registrada.');
  END IF;
  v_issue := public.sale_due_date_amendment_plan_issue(v_a.sale_id, v_a.company_id, v_a.contract_id, v_a.plan);
  IF v_issue IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false) || v_issue;
  END IF;
  RETURN jsonb_build_object('ok', true, 'status', v_a.status);
END;
$$;

REVOKE ALL ON FUNCTION public.check_sale_due_date_amendment(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.check_sale_due_date_amendment(uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.apply_sale_due_date_amendment(
  p_amendment_id uuid,
  p_actor_user_id uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_a public.sale_due_date_amendments%ROWTYPE;
  v_sig record;
  v_issue jsonb;
  v_item jsonb;
  v_pending integer;
  v_expected_signers integer;
  v_matched_signers integer;
  v_count integer := 0;
  v_fail_code text;
  v_fail_message text;
BEGIN
  IF COALESCE(auth.role(), '') <> 'service_role' THEN
    RAISE EXCEPTION 'A aplicação do aditivo só pode ser feita pelo servidor.';
  END IF;

  SELECT * INTO v_a FROM public.sale_due_date_amendments WHERE id = p_amendment_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'not_found', 'message', 'Aditivo não encontrado.');
  END IF;

  PERFORM public.acquire_sale_bank_finance_lock(v_a.sale_id);
  SELECT * INTO v_a FROM public.sale_due_date_amendments WHERE id = p_amendment_id FOR UPDATE;

  IF v_a.status = 'APPLIED' THEN
    RETURN jsonb_build_object('ok', true, 'already', true, 'status', 'APPLIED', 'appliedAt', v_a.applied_at);
  END IF;
  IF v_a.status NOT IN ('SIGNED_PENDING_APPLY', 'APPLY_BLOCKED') THEN
    RETURN jsonb_build_object('ok', false, 'code', 'not_signed', 'message', 'O aditivo ainda não foi assinado por todas as partes.');
  END IF;

  PERFORM 1 FROM public.sales WHERE id = v_a.sale_id FOR UPDATE;
  PERFORM 1 FROM public.finance_receipts WHERE sale_id = v_a.sale_id FOR UPDATE;

  SELECT s.id, s.contract_id, s.signed_document_type, s.signature_status INTO v_sig
  FROM public.contract_signatures s WHERE s.id = v_a.signature_id;
  IF NOT FOUND
     OR v_sig.contract_id IS DISTINCT FROM v_a.contract_id
     OR upper(COALESCE(v_sig.signed_document_type, '')) <> 'ADITIVO_VENCIMENTOS'
     OR upper(COALESCE(v_sig.signature_status, '')) <> 'SIGNED' THEN
    v_fail_code := 'signature_invalid';
    v_fail_message := 'A assinatura eletrônica do aditivo não está concluída ou não corresponde a este documento.';
  END IF;

  IF v_fail_code IS NULL THEN
    SELECT count(*)::integer INTO v_pending
    FROM public.contract_signature_parties p
    WHERE p.contract_signature_id = v_a.signature_id
      AND upper(COALESCE(p.status, '')) <> 'SIGNED';
    SELECT jsonb_array_length(COALESCE(v_a.plan->'signers', '[]'::jsonb)) INTO v_expected_signers;
    SELECT count(*)::integer INTO v_matched_signers
    FROM jsonb_array_elements(COALESCE(v_a.plan->'signers', '[]'::jsonb)) e
    WHERE EXISTS (
      SELECT 1 FROM public.contract_signature_parties p
      WHERE p.contract_signature_id = v_a.signature_id
        AND upper(COALESCE(p.status, '')) = 'SIGNED'
        AND upper(p.role) = upper(e->>'role')
        AND regexp_replace(COALESCE(p.signer_cpf, ''), '\D', '', 'g') = regexp_replace(COALESCE(e->>'document', ''), '\D', '', 'g')
    );
    IF v_pending > 0 OR v_expected_signers = 0 OR v_matched_signers <> v_expected_signers THEN
      v_fail_code := 'signers_mismatch';
      v_fail_message := 'Nem todas as partes previstas no aditivo assinaram com a identificação esperada.';
    END IF;
  END IF;

  IF v_fail_code IS NULL AND v_a.plan_hash IS DISTINCT FROM encode(sha256(convert_to(v_a.plan::text, 'UTF8')), 'hex') THEN
    v_fail_code := 'plan_hash';
    v_fail_message := 'O plano aprovado do aditivo não confere com a impressão digital registrada.';
  END IF;

  IF v_fail_code IS NULL THEN
    v_issue := public.sale_due_date_amendment_plan_issue(v_a.sale_id, v_a.company_id, v_a.contract_id, v_a.plan);
    IF v_issue IS NOT NULL THEN
      v_fail_code := v_issue->>'code';
      v_fail_message := v_issue->>'message';
    END IF;
  END IF;

  IF v_fail_code IS NOT NULL THEN
    UPDATE public.sale_due_date_amendments
    SET status = 'APPLY_BLOCKED',
        apply_attempts = apply_attempts + 1,
        last_apply_attempt_at = now(),
        apply_error_code = v_fail_code,
        apply_error = v_fail_message
    WHERE id = v_a.id;
    INSERT INTO public.audit_logs (tenant_id, company_id, user_id, action, module, reference_id, description)
    VALUES (
      v_a.company_id, v_a.company_id, p_actor_user_id,
      'sale_due_date_amendment_apply_blocked', 'SALES', v_a.sale_id,
      left('Aditivo ' || COALESCE(v_a.document_number, v_a.id::text) || ' assinado e não aplicado: ' || v_fail_code || ' — ' || v_fail_message, 4000)
    );
    RETURN jsonb_build_object('ok', false, 'code', v_fail_code, 'message', v_fail_message, 'status', 'APPLY_BLOCKED');
  END IF;

  FOR v_item IN SELECT value FROM jsonb_array_elements(v_a.plan->'updates') LOOP
    UPDATE public.finance_receipts
    SET due_date = (v_item->>'new_due_date')::date
    WHERE id = (v_item->>'id')::uuid
      AND sale_id = v_a.sale_id
      AND due_date = (v_item->>'old_due_date')::date;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Parcela do aditivo mudou durante a aplicação. Nenhuma alteração foi salva.';
    END IF;
    v_count := v_count + 1;
  END LOOP;

  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'sales' AND column_name = 'first_installment_due_date'
  ) THEN
    UPDATE public.sales SET first_installment_due_date = v_a.new_first_due_date WHERE id = v_a.sale_id;
  END IF;
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'sales' AND column_name = 'lot_schedule_first_due_date'
  ) THEN
    EXECUTE 'UPDATE public.sales SET lot_schedule_first_due_date = $1 WHERE id = $2 AND lot_schedule_first_due_date IS NOT NULL'
      USING v_a.new_first_due_date, v_a.sale_id;
  END IF;

  UPDATE public.sale_due_date_amendments
  SET status = 'APPLIED',
      applied_at = now(),
      applied_by = p_actor_user_id,
      apply_attempts = apply_attempts + 1,
      last_apply_attempt_at = now(),
      apply_error_code = NULL,
      apply_error = NULL
  WHERE id = v_a.id;

  INSERT INTO public.audit_logs (tenant_id, company_id, user_id, action, module, reference_id, description)
  VALUES (
    v_a.company_id, v_a.company_id, p_actor_user_id,
    'sale_due_date_amendment_applied', 'SALES', v_a.sale_id,
    left('Aditivo ' || COALESCE(v_a.document_number, v_a.id::text) || ' aplicado. parcelas=' || v_count::text
      || ' primeira_parcela ' || v_a.old_first_due_date::text || ' -> ' || v_a.new_first_due_date::text
      || ' ultima ' || COALESCE(v_a.old_last_due_date::text, '?') || ' -> ' || COALESCE(v_a.new_last_due_date::text, '?'), 4000)
  );

  RETURN jsonb_build_object('ok', true, 'already', false, 'status', 'APPLIED', 'updated', v_count);
END;
$$;

REVOKE ALL ON FUNCTION public.apply_sale_due_date_amendment(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_sale_due_date_amendment(uuid, uuid) TO service_role;

COMMIT;

NOTIFY pgrst, 'reload schema';
