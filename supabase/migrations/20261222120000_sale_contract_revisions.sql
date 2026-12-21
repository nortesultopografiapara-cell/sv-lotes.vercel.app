-- Nova versão integral do contrato assinado (alteração de vencimentos).
-- Aditiva: cria tabela própria, funções service_role e gatilhos de bloqueio de emissão.
-- Não altera funções existentes, parcelas, cobranças nem contratos já gravados.
-- O contrato assinado permanece vigente e intacto até todas as partes assinarem a nova versão;
-- só então o cronograma é aplicado e a versão vigente é trocada, na mesma transação.
-- Aplicar somente no Develop até autorização expressa para Production.

BEGIN;

CREATE TABLE IF NOT EXISTS public.sale_contract_revisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  sale_id uuid NOT NULL,
  source_contract_id uuid NOT NULL,
  new_contract_id uuid NULL,
  customer_id uuid NULL,
  project_id uuid NULL,
  block_id uuid NULL,
  kind text NOT NULL DEFAULT 'DUE_DATES',
  status text NOT NULL DEFAULT 'PENDING',
  reason text NULL,
  old_first_due_date date NOT NULL,
  new_first_due_date date NOT NULL,
  old_last_due_date date NULL,
  new_last_due_date date NULL,
  installments_count integer NOT NULL,
  plan jsonb NOT NULL,
  plan_hash text NULL,
  source_html_hash text NULL,
  new_html_hash text NULL,
  comparison jsonb NULL,
  signature_id uuid NULL,
  idempotency_key text NULL,
  operator_user_id uuid NOT NULL,
  generated_at timestamptz NULL,
  generated_by uuid NULL,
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
  CONSTRAINT sale_contract_revisions_status_check CHECK (
    status IN (
      'PENDING',
      'GENERATED',
      'AWAITING_SIGNATURE',
      'SIGNED_PENDING_APPLY',
      'APPLIED',
      'APPLY_BLOCKED',
      'CANCELLED'
    )
  ),
  CONSTRAINT sale_contract_revisions_kind_check CHECK (kind IN ('DUE_DATES')),
  CONSTRAINT sale_contract_revisions_reason_len CHECK (reason IS NULL OR char_length(reason) <= 2000),
  CONSTRAINT sale_contract_revisions_count_check CHECK (installments_count > 0),
  CONSTRAINT sale_contract_revisions_plan_object CHECK (jsonb_typeof(plan) = 'object')
);

COMMENT ON TABLE public.sale_contract_revisions IS
  'Nova versão integral de contrato assinado. O contrato vigente é preservado; o novo cronograma e a nova versão só passam a valer depois da assinatura de todas as partes e da aplicação atômica.';

CREATE UNIQUE INDEX IF NOT EXISTS sale_contract_revisions_inflight_uidx
  ON public.sale_contract_revisions (sale_id)
  WHERE status IN ('PENDING', 'GENERATED', 'AWAITING_SIGNATURE', 'SIGNED_PENDING_APPLY', 'APPLY_BLOCKED');

CREATE UNIQUE INDEX IF NOT EXISTS sale_contract_revisions_idempotency_uidx
  ON public.sale_contract_revisions (company_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS sale_contract_revisions_new_contract_uidx
  ON public.sale_contract_revisions (new_contract_id)
  WHERE new_contract_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS sale_contract_revisions_sale_idx
  ON public.sale_contract_revisions (sale_id, created_at DESC);

CREATE INDEX IF NOT EXISTS sale_contract_revisions_company_status_idx
  ON public.sale_contract_revisions (company_id, status);

ALTER TABLE public.sale_contract_revisions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS sale_contract_revisions_tenant_select ON public.sale_contract_revisions;
CREATE POLICY sale_contract_revisions_tenant_select
  ON public.sale_contract_revisions
  FOR SELECT
  USING (public.is_super_admin() OR company_id = public.current_tenant_id());

REVOKE ALL ON TABLE public.sale_contract_revisions FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.sale_contract_revisions TO authenticated;
GRANT ALL ON TABLE public.sale_contract_revisions TO service_role;

-- Integridade: plano imutável, versão gerada imutável, transições controladas, sem exclusão.
CREATE OR REPLACE FUNCTION public.sale_contract_revisions_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_ok boolean := false;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Versões contratuais não podem ser excluídas. O histórico permanece preservado.';
  END IF;

  IF TG_OP = 'INSERT' THEN
    NEW.status := COALESCE(NEW.status, 'PENDING');
    IF NEW.status <> 'PENDING' OR NEW.new_contract_id IS NOT NULL THEN
      RAISE EXCEPTION 'A alteração contratual deve nascer pendente, sem nova versão gerada.';
    END IF;
    NEW.plan_hash := encode(sha256(convert_to(NEW.plan::text, 'UTF8')), 'hex');
    NEW.created_at := now();
    NEW.updated_at := now();
    RETURN NEW;
  END IF;

  IF NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.sale_id IS DISTINCT FROM OLD.sale_id
     OR NEW.source_contract_id IS DISTINCT FROM OLD.source_contract_id
     OR NEW.kind IS DISTINCT FROM OLD.kind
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
    RAISE EXCEPTION 'O plano aprovado da alteração contratual é imutável.';
  END IF;

  IF OLD.new_contract_id IS NOT NULL AND NEW.new_contract_id IS DISTINCT FROM OLD.new_contract_id THEN
    RAISE EXCEPTION 'A nova versão do contrato vinculada é imutável.';
  END IF;
  IF OLD.new_html_hash IS NOT NULL AND NEW.new_html_hash IS DISTINCT FROM OLD.new_html_hash THEN
    RAISE EXCEPTION 'A impressão digital da nova versão é imutável.';
  END IF;
  IF OLD.source_html_hash IS NOT NULL AND NEW.source_html_hash IS DISTINCT FROM OLD.source_html_hash THEN
    RAISE EXCEPTION 'A impressão digital do contrato assinado é imutável.';
  END IF;
  IF NEW.signature_id IS DISTINCT FROM OLD.signature_id
     AND OLD.status NOT IN ('GENERATED', 'AWAITING_SIGNATURE') THEN
    RAISE EXCEPTION 'O processo de assinatura vinculado não pode ser trocado nesta fase.';
  END IF;

  IF NEW.status IS DISTINCT FROM OLD.status THEN
    v_ok := CASE OLD.status
      WHEN 'PENDING' THEN NEW.status IN ('GENERATED', 'CANCELLED')
      WHEN 'GENERATED' THEN NEW.status IN ('AWAITING_SIGNATURE', 'CANCELLED')
      WHEN 'AWAITING_SIGNATURE' THEN NEW.status IN ('SIGNED_PENDING_APPLY', 'CANCELLED')
      WHEN 'SIGNED_PENDING_APPLY' THEN NEW.status IN ('APPLIED', 'APPLY_BLOCKED')
      WHEN 'APPLY_BLOCKED' THEN NEW.status IN ('APPLIED', 'CANCELLED')
      ELSE false
    END;
    IF NOT v_ok THEN
      RAISE EXCEPTION 'Transição de situação da alteração contratual não permitida: % → %.', OLD.status, NEW.status;
    END IF;
    IF NEW.status = 'GENERATED' AND (NEW.new_contract_id IS NULL OR NEW.new_html_hash IS NULL) THEN
      RAISE EXCEPTION 'A nova versão do contrato precisa estar vinculada antes de seguir.';
    END IF;
  ELSIF OLD.status IN ('CANCELLED', 'APPLIED') THEN
    RAISE EXCEPTION 'Alteração contratual encerrada não pode ser alterada.';
  END IF;

  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.sale_contract_revisions_guard() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS sale_contract_revisions_guard_ins ON public.sale_contract_revisions;
CREATE TRIGGER sale_contract_revisions_guard_ins
  BEFORE INSERT ON public.sale_contract_revisions
  FOR EACH ROW EXECUTE FUNCTION public.sale_contract_revisions_guard();

DROP TRIGGER IF EXISTS sale_contract_revisions_guard_upd ON public.sale_contract_revisions;
CREATE TRIGGER sale_contract_revisions_guard_upd
  BEFORE UPDATE ON public.sale_contract_revisions
  FOR EACH ROW EXECUTE FUNCTION public.sale_contract_revisions_guard();

DROP TRIGGER IF EXISTS sale_contract_revisions_guard_del ON public.sale_contract_revisions;
CREATE TRIGGER sale_contract_revisions_guard_del
  BEFORE DELETE ON public.sale_contract_revisions
  FOR EACH ROW EXECUTE FUNCTION public.sale_contract_revisions_guard();

-- Alteração em tramitação: bloqueia emissões bancárias da mesma venda.
CREATE OR REPLACE FUNCTION public.sale_contract_revision_block_reason(p_sale_id uuid)
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT CASE
    WHEN r.status = 'APPLY_BLOCKED' THEN
      'A nova versão do contrato foi assinada, mas o novo cronograma ainda não foi aplicado ao financeiro. Resolva o impedimento antes de emitir cobranças.'
    WHEN r.status = 'SIGNED_PENDING_APPLY' THEN
      'A nova versão do contrato está sendo aplicada ao financeiro. Aguarde a conclusão para emitir cobranças.'
    ELSE
      'Existe uma alteração de vencimentos pendente para esta venda, com nova versão do contrato em preparação. As cobranças só podem ser emitidas depois da assinatura da nova versão por todas as partes, ou após o cancelamento da alteração.'
  END
  FROM public.sale_contract_revisions r
  WHERE r.sale_id = p_sale_id
    AND r.status IN ('PENDING', 'GENERATED', 'AWAITING_SIGNATURE', 'SIGNED_PENDING_APPLY', 'APPLY_BLOCKED')
  ORDER BY r.created_at DESC
  LIMIT 1
$$;

REVOKE ALL ON FUNCTION public.sale_contract_revision_block_reason(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sale_contract_revision_block_reason(uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.guard_charge_emission_during_contract_revision()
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
  -- não enxergaria uma alteração sendo criada em transação ainda aberta.
  IF to_regprocedure('public.acquire_sale_bank_finance_lock(uuid)') IS NOT NULL THEN
    PERFORM public.acquire_sale_bank_finance_lock(v_sale);
  ELSE
    PERFORM pg_advisory_xact_lock(hashtext('sale-bank-and-finance:' || v_sale::text));
  END IF;
  v_reason := public.sale_contract_revision_block_reason(v_sale);
  IF v_reason IS NOT NULL THEN
    RAISE EXCEPTION 'CONTRACT_REVISION_PENDING: %', v_reason USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.guard_charge_emission_during_contract_revision() FROM PUBLIC, anon, authenticated;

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
        'DROP TRIGGER IF EXISTS contract_revision_charge_guard ON public.%I', v_table
      );
      EXECUTE format(
        'CREATE TRIGGER contract_revision_charge_guard BEFORE INSERT ON public.%I '
        'FOR EACH ROW EXECUTE FUNCTION public.guard_charge_emission_during_contract_revision()',
        v_table
      );
    END IF;
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION public.sale_contract_is_signed(p_contract_id uuid)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_j jsonb;
BEGIN
  SELECT to_jsonb(c) INTO v_j FROM public.contracts c WHERE c.id = p_contract_id;
  IF v_j IS NULL THEN
    RETURN false;
  END IF;
  RETURN lower(btrim(COALESCE(v_j->>'status', ''))) IN ('assinado', 'signed')
    OR upper(btrim(COALESCE(v_j->>'signature_status', ''))) = 'SIGNED'
    OR COALESCE(v_j->>'pdf_signed_url', '') <> '';
END;
$$;

REVOKE ALL ON FUNCTION public.sale_contract_is_signed(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sale_contract_is_signed(uuid) TO service_role;

-- Conferência única usada na criação, na geração, antes de cada assinatura e na aplicação.
-- Retorna NULL quando o plano continua íntegro; senão {code, message}.
CREATE OR REPLACE FUNCTION public.sale_contract_revision_plan_issue(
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
    RETURN jsonb_build_object('code', 'plan_invalid', 'message', 'Plano da alteração inválido.');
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
    RETURN jsonb_build_object('code', 'sale_closed', 'message', 'A venda não está ativa. A alteração não pode ser aplicada.');
  END IF;
  IF (p_plan->>'saleId') IS DISTINCT FROM p_sale_id::text
     OR (p_plan->>'companyId') IS DISTINCT FROM p_company_id::text
     OR (p_plan->>'contractId') IS DISTINCT FROM p_contract_id::text THEN
    RETURN jsonb_build_object('code', 'plan_mismatch', 'message', 'O plano da alteração não corresponde a esta venda.');
  END IF;

  SELECT c.id, c.sale_id, c.status, c.is_current INTO v_contract
  FROM public.contracts c WHERE c.id = p_contract_id;
  IF NOT FOUND OR v_contract.sale_id IS DISTINCT FROM p_sale_id THEN
    RETURN jsonb_build_object('code', 'contract_missing', 'message', 'O contrato assinado não foi encontrado para esta venda.');
  END IF;
  IF v_contract.is_current IS FALSE
     OR lower(COALESCE(v_contract.status, '')) IN ('cancelado', 'cancelled', 'canceled', 'superseded') THEN
    RETURN jsonb_build_object('code', 'contract_changed', 'message', 'O contrato assinado deixou de ser o vigente. A alteração não pode prosseguir.');
  END IF;
  IF NOT public.sale_contract_is_signed(p_contract_id) THEN
    RETURN jsonb_build_object('code', 'contract_not_signed', 'message', 'O contrato vigente não está assinado. Altere os vencimentos pela edição da venda.');
  END IF;

  IF COALESCE((v_sale_j->>'use_balloon_installments')::boolean, false)
     OR (to_regclass('public.sale_balloon_installments') IS NOT NULL
         AND EXISTS (SELECT 1 FROM public.sale_balloon_installments b WHERE b.sale_id = p_sale_id)) THEN
    RETURN jsonb_build_object('code', 'balloon', 'message', 'Vendas com parcelas balão ainda não podem ter vencimentos alterados em contrato assinado.');
  END IF;
  v_correction := upper(regexp_replace(COALESCE(v_sale_j->>'installment_correction_type', ''), '[\s-]', '', 'g'));
  IF v_correction IN ('IPCA', 'IGPM', 'IGPMFGV', 'INCC') THEN
    RETURN jsonb_build_object('code', 'indexed', 'message', 'Vendas com correção por índice ainda não podem ter vencimentos alterados em contrato assinado.');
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
      RETURN jsonb_build_object('code', 'receipt_cancelled', 'message', 'Uma parcela do plano foi cancelada depois da preparação da nova versão.');
    END IF;
    IF lower(btrim(COALESCE(v_row.status, ''))) IN ('pago', 'paid', 'paga')
       OR lower(COALESCE(v_row.status, '')) ~ '(parcial|partial)'
       OR v_row.paid_at IS NOT NULL OR COALESCE(v_row.paid_amount, 0) > 0.009 THEN
      RETURN jsonb_build_object('code', 'paid', 'message',
        'A parcela ' || COALESCE(v_row.installment_number::text, '?') || ' recebeu pagamento depois da preparação da nova versão. Parcelas pagas não têm vencimento alterado.');
    END IF;
    IF abs(COALESCE(v_row.amount, 0) - COALESCE((v_item->>'amount')::numeric, -1)) > 0.009 THEN
      RETURN jsonb_build_object('code', 'amount_changed', 'message',
        'O valor da parcela ' || COALESCE(v_row.installment_number::text, '?') || ' mudou depois da preparação da nova versão.');
    END IF;
    IF v_row.installment_number IS DISTINCT FROM (v_item->>'installment_number')::integer THEN
      RETURN jsonb_build_object('code', 'number_changed', 'message', 'A numeração das parcelas mudou depois da preparação da nova versão.');
    END IF;
    IF v_row.due_date IS DISTINCT FROM (v_item->>'old_due_date')::date THEN
      RETURN jsonb_build_object('code', 'due_changed', 'message',
        'O vencimento da parcela ' || COALESCE(v_row.installment_number::text, '?') || ' foi alterado por outra operação depois da preparação da nova versão.');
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
      RETURN jsonb_build_object('code', 'receipt_cancelled', 'message', 'A entrada ou o sinal preservado foi cancelado depois da preparação da nova versão.');
    END IF;
    IF abs(COALESCE(v_row.amount, 0) - COALESCE((v_item->>'amount')::numeric, -1)) > 0.009
       OR v_row.due_date IS DISTINCT FROM NULLIF(v_item->>'due_date', '')::date THEN
      RETURN jsonb_build_object('code', 'preserved_changed', 'message', 'A entrada ou o sinal foi alterado depois da preparação da nova versão.');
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
    RETURN jsonb_build_object('code', 'receipts_changed', 'message', 'As parcelas desta venda mudaram depois da preparação da nova versão.');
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

REVOKE ALL ON FUNCTION public.sale_contract_revision_plan_issue(uuid, uuid, uuid, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sale_contract_revision_plan_issue(uuid, uuid, uuid, jsonb) TO service_role;

CREATE OR REPLACE FUNCTION public.create_sale_contract_revision(p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_sale_id uuid := NULLIF(p_payload->>'sale_id', '')::uuid;
  v_company uuid := NULLIF(p_payload->>'company_id', '')::uuid;
  v_contract uuid := NULLIF(p_payload->>'source_contract_id', '')::uuid;
  v_key text := NULLIF(btrim(COALESCE(p_payload->>'idempotency_key', '')), '');
  v_existing public.sale_contract_revisions%ROWTYPE;
  v_issue jsonb;
  v_id uuid;
BEGIN
  IF COALESCE(auth.role(), '') <> 'service_role' THEN
    RAISE EXCEPTION 'A alteração contratual só pode ser criada pelo servidor.';
  END IF;
  IF v_sale_id IS NULL OR v_company IS NULL OR v_contract IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'invalid', 'message', 'Dados obrigatórios ausentes.');
  END IF;

  PERFORM public.acquire_sale_bank_finance_lock(v_sale_id);

  IF v_key IS NOT NULL THEN
    SELECT * INTO v_existing FROM public.sale_contract_revisions
    WHERE company_id = v_company AND idempotency_key = v_key;
    IF FOUND THEN
      IF v_existing.sale_id IS DISTINCT FROM v_sale_id THEN
        RETURN jsonb_build_object('ok', false, 'code', 'idempotency_conflict', 'message', 'Chave de repetição já usada em outra venda.');
      END IF;
      RETURN jsonb_build_object('ok', true, 'id', v_existing.id, 'reused', true, 'status', v_existing.status);
    END IF;
  END IF;

  SELECT * INTO v_existing FROM public.sale_contract_revisions
  WHERE sale_id = v_sale_id
    AND status IN ('PENDING', 'GENERATED', 'AWAITING_SIGNATURE', 'SIGNED_PENDING_APPLY', 'APPLY_BLOCKED')
  LIMIT 1;
  IF FOUND THEN
    RETURN jsonb_build_object(
      'ok', false,
      'code', 'in_flight',
      'message', 'Já existe uma alteração de vencimentos pendente para esta venda.',
      'id', v_existing.id
    );
  END IF;

  v_issue := public.sale_contract_revision_plan_issue(v_sale_id, v_company, v_contract, p_payload->'plan');
  IF v_issue IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false) || v_issue;
  END IF;

  INSERT INTO public.sale_contract_revisions (
    company_id, sale_id, source_contract_id, customer_id, project_id, block_id,
    status, reason, old_first_due_date, new_first_due_date, old_last_due_date, new_last_due_date,
    installments_count, plan, idempotency_key, operator_user_id
  ) VALUES (
    v_company, v_sale_id, v_contract,
    NULLIF(p_payload->>'customer_id', '')::uuid,
    NULLIF(p_payload->>'project_id', '')::uuid,
    NULLIF(p_payload->>'block_id', '')::uuid,
    'PENDING',
    NULLIF(btrim(COALESCE(p_payload->>'reason', '')), ''),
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
    'sale_contract_revision_created', 'SALES', v_sale_id,
    left('Alteração de vencimentos pendente (contrato assinado preservado). alteracao=' || v_id::text
      || ' primeira_parcela ' || (p_payload->'plan'->>'oldFirstDueDate') || ' -> ' || (p_payload->'plan'->>'newFirstDueDate')
      || ' parcelas=' || jsonb_array_length(p_payload->'plan'->'updates')::text, 4000)
  );

  RETURN jsonb_build_object('ok', true, 'id', v_id, 'reused', false, 'status', 'PENDING');
EXCEPTION
  WHEN unique_violation THEN
    RETURN jsonb_build_object('ok', false, 'code', 'in_flight', 'message', 'Já existe uma alteração de vencimentos pendente para esta venda.');
END;
$$;

REVOKE ALL ON FUNCTION public.create_sale_contract_revision(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_sale_contract_revision(jsonb) TO service_role;

CREATE OR REPLACE FUNCTION public.check_sale_contract_revision(p_revision_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_r public.sale_contract_revisions%ROWTYPE;
  v_issue jsonb;
BEGIN
  IF COALESCE(auth.role(), '') <> 'service_role' THEN
    RAISE EXCEPTION 'A conferência da alteração contratual só pode ser feita pelo servidor.';
  END IF;
  SELECT * INTO v_r FROM public.sale_contract_revisions WHERE id = p_revision_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'not_found', 'message', 'Alteração contratual não encontrada.');
  END IF;
  PERFORM public.acquire_sale_bank_finance_lock(v_r.sale_id);
  IF v_r.plan_hash IS DISTINCT FROM encode(sha256(convert_to(v_r.plan::text, 'UTF8')), 'hex') THEN
    RETURN jsonb_build_object('ok', false, 'code', 'plan_hash', 'message', 'O plano aprovado não confere com a impressão digital registrada.');
  END IF;
  v_issue := public.sale_contract_revision_plan_issue(v_r.sale_id, v_r.company_id, v_r.source_contract_id, v_r.plan);
  IF v_issue IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false) || v_issue;
  END IF;
  RETURN jsonb_build_object('ok', true, 'status', v_r.status);
END;
$$;

REVOKE ALL ON FUNCTION public.check_sale_contract_revision(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.check_sale_contract_revision(uuid) TO service_role;

-- Cria a nova versão (linha própria em contracts, não vigente) a partir do contrato assinado.
-- O contrato assinado não é alterado.
CREATE OR REPLACE FUNCTION public.register_sale_contract_revision_version(
  p_revision_id uuid,
  p_html text,
  p_source_html_hash text,
  p_comparison jsonb,
  p_actor_user_id uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_r public.sale_contract_revisions%ROWTYPE;
  v_source public.contracts%ROWTYPE;
  v_new public.contracts%ROWTYPE;
  v_issue jsonb;
  v_version integer;
  v_column text;
  v_row jsonb;
  v_html_hash text;
  v_source_hash text;
BEGIN
  IF COALESCE(auth.role(), '') <> 'service_role' THEN
    RAISE EXCEPTION 'A nova versão do contrato só pode ser gerada pelo servidor.';
  END IF;
  IF p_html IS NULL OR btrim(p_html) = '' THEN
    RETURN jsonb_build_object('ok', false, 'code', 'invalid', 'message', 'Conteúdo da nova versão ausente.');
  END IF;

  SELECT * INTO v_r FROM public.sale_contract_revisions WHERE id = p_revision_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'not_found', 'message', 'Alteração contratual não encontrada.');
  END IF;
  PERFORM public.acquire_sale_bank_finance_lock(v_r.sale_id);
  PERFORM pg_advisory_xact_lock(hashtext('contract-version:' || v_r.sale_id::text));
  SELECT * INTO v_r FROM public.sale_contract_revisions WHERE id = p_revision_id FOR UPDATE;

  IF v_r.status <> 'PENDING' THEN
    IF v_r.new_contract_id IS NOT NULL THEN
      RETURN jsonb_build_object('ok', true, 'already', true, 'id', v_r.new_contract_id, 'status', v_r.status);
    END IF;
    RETURN jsonb_build_object('ok', false, 'code', 'status', 'message', 'A alteração não está pendente de geração.');
  END IF;

  IF v_r.plan_hash IS DISTINCT FROM encode(sha256(convert_to(v_r.plan::text, 'UTF8')), 'hex') THEN
    RETURN jsonb_build_object('ok', false, 'code', 'plan_hash', 'message', 'O plano aprovado não confere com a impressão digital registrada.');
  END IF;
  v_issue := public.sale_contract_revision_plan_issue(v_r.sale_id, v_r.company_id, v_r.source_contract_id, v_r.plan);
  IF v_issue IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false) || v_issue;
  END IF;

  SELECT * INTO v_source FROM public.contracts WHERE id = v_r.source_contract_id FOR UPDATE;
  v_source_hash := encode(sha256(convert_to(COALESCE(v_source.generated_html, ''), 'UTF8')), 'hex');
  IF p_source_html_hash IS NULL OR v_source_hash IS DISTINCT FROM p_source_html_hash THEN
    RETURN jsonb_build_object('ok', false, 'code', 'source_changed', 'message', 'O contrato assinado mudou durante a geração. Gere novamente.');
  END IF;

  SELECT COALESCE(MAX(version), 0) + 1 INTO v_version
  FROM public.contracts
  WHERE sale_id = v_r.sale_id;

  -- Cópia do contrato assinado como base (partes, snapshots, modelo), sem nenhum dado de assinatura.
  -- jsonb_populate_record ignora chaves de colunas que não existem neste ambiente.
  v_row := to_jsonb(v_source) || jsonb_build_object(
    'id', gen_random_uuid(),
    'status', 'ativo',
    'is_current', false,
    'version', v_version,
    'regenerated_from', v_source.id,
    'regenerated_at', timezone('utc', now()),
    'regenerated_by', p_actor_user_id,
    'created_at', timezone('utc', now()),
    'generated_html', p_html,
    'needs_regenerar', false,
    'pdf_url', NULL,
    'pdf_signed_url', NULL,
    'signature_token', NULL,
    'signature_status', NULL,
    'signature_sent_at', NULL,
    'signature_viewed_at', NULL,
    'signed_at', NULL,
    'signed_by_name', NULL,
    'signed_by_cpf', NULL,
    'signed_ip', NULL,
    'signed_user_agent', NULL,
    'signature_expires_at', NULL,
    'superseded_by', NULL
  );
  FOREACH v_column IN ARRAY ARRAY['html_content', 'contract_html', 'content', 'html'] LOOP
    IF v_row ? v_column THEN
      v_row := v_row || jsonb_build_object(v_column, p_html);
    END IF;
  END LOOP;

  INSERT INTO public.contracts
  SELECT * FROM jsonb_populate_record(NULL::public.contracts, v_row)
  RETURNING * INTO v_new;

  IF encode(sha256(convert_to(COALESCE((SELECT generated_html FROM public.contracts WHERE id = v_source.id), ''), 'UTF8')), 'hex')
     IS DISTINCT FROM v_source_hash THEN
    RAISE EXCEPTION 'O contrato assinado foi alterado durante a geração. Nada foi gravado.';
  END IF;

  v_html_hash := encode(sha256(convert_to(p_html, 'UTF8')), 'hex');
  UPDATE public.sale_contract_revisions
  SET status = 'GENERATED',
      new_contract_id = v_new.id,
      new_html_hash = v_html_hash,
      source_html_hash = v_source_hash,
      comparison = p_comparison,
      generated_at = now(),
      generated_by = p_actor_user_id
  WHERE id = v_r.id;

  INSERT INTO public.audit_logs (tenant_id, company_id, user_id, action, module, reference_id, description)
  VALUES (
    v_r.company_id, v_r.company_id, p_actor_user_id,
    'sale_contract_revision_generated', 'CONTRACTS', v_r.sale_id,
    left('Nova versão ' || v_version::text || ' do contrato ' || COALESCE(v_source.contract_number, '') || ' gerada (aguarda assinatura). Versão assinada ' || COALESCE(v_source.version::text, '?') || ' preservada e vigente.', 4000)
  );

  RETURN jsonb_build_object('ok', true, 'already', false, 'id', v_new.id, 'version', v_version, 'status', 'GENERATED');
END;
$$;

REVOKE ALL ON FUNCTION public.register_sale_contract_revision_version(uuid, text, text, jsonb, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.register_sale_contract_revision_version(uuid, text, text, jsonb, uuid) TO service_role;

-- Efetiva a nova versão assinada: cronograma, troca de versão vigente e vínculos, numa transação.
CREATE OR REPLACE FUNCTION public.apply_sale_contract_revision(
  p_revision_id uuid,
  p_actor_user_id uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_r public.sale_contract_revisions%ROWTYPE;
  v_new public.contracts%ROWTYPE;
  v_source public.contracts%ROWTYPE;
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
    RAISE EXCEPTION 'A aplicação da nova versão só pode ser feita pelo servidor.';
  END IF;

  SELECT * INTO v_r FROM public.sale_contract_revisions WHERE id = p_revision_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'not_found', 'message', 'Alteração contratual não encontrada.');
  END IF;

  PERFORM public.acquire_sale_bank_finance_lock(v_r.sale_id);
  PERFORM pg_advisory_xact_lock(hashtext('contract-version:' || v_r.sale_id::text));
  SELECT * INTO v_r FROM public.sale_contract_revisions WHERE id = p_revision_id FOR UPDATE;

  IF v_r.status = 'APPLIED' THEN
    RETURN jsonb_build_object('ok', true, 'already', true, 'status', 'APPLIED', 'appliedAt', v_r.applied_at);
  END IF;
  IF v_r.status NOT IN ('AWAITING_SIGNATURE', 'SIGNED_PENDING_APPLY', 'APPLY_BLOCKED') OR v_r.new_contract_id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'not_signed', 'message', 'A nova versão ainda não foi assinada por todas as partes.');
  END IF;

  SELECT s.id, s.contract_id, s.signed_document_type, s.signature_status INTO v_sig
  FROM public.contract_signatures s WHERE s.id = v_r.signature_id;
  IF v_r.status = 'AWAITING_SIGNATURE' THEN
    IF NOT FOUND OR upper(COALESCE(v_sig.signature_status, '')) <> 'SIGNED' THEN
      RETURN jsonb_build_object('ok', false, 'code', 'not_signed', 'message', 'A nova versão ainda não foi assinada por todas as partes.');
    END IF;
    UPDATE public.sale_contract_revisions
    SET status = 'SIGNED_PENDING_APPLY', signed_at = COALESCE(signed_at, now())
    WHERE id = v_r.id;
    SELECT * INTO v_r FROM public.sale_contract_revisions WHERE id = p_revision_id;
  END IF;

  PERFORM 1 FROM public.sales WHERE id = v_r.sale_id FOR UPDATE;
  PERFORM 1 FROM public.finance_receipts WHERE sale_id = v_r.sale_id FOR UPDATE;
  SELECT * INTO v_new FROM public.contracts WHERE id = v_r.new_contract_id FOR UPDATE;
  SELECT * INTO v_source FROM public.contracts WHERE id = v_r.source_contract_id FOR UPDATE;

  IF v_sig.id IS NULL
     OR v_sig.contract_id IS DISTINCT FROM v_r.new_contract_id
     OR upper(COALESCE(v_sig.signed_document_type, 'CONTRATO_VENDA')) <> 'CONTRATO_VENDA'
     OR upper(COALESCE(v_sig.signature_status, '')) <> 'SIGNED' THEN
    v_fail_code := 'signature_invalid';
    v_fail_message := 'A assinatura eletrônica da nova versão não está concluída ou não corresponde a este documento.';
  END IF;

  IF v_fail_code IS NULL AND NOT public.sale_contract_is_signed(v_r.new_contract_id) THEN
    v_fail_code := 'signature_invalid';
    v_fail_message := 'A nova versão ainda não tem o documento assinado registrado.';
  END IF;

  IF v_fail_code IS NULL THEN
    SELECT count(*)::integer INTO v_pending
    FROM public.contract_signature_parties p
    WHERE p.contract_signature_id = v_r.signature_id
      AND upper(COALESCE(p.status, '')) NOT IN ('SIGNED', 'CANCELLED');
    SELECT jsonb_array_length(COALESCE(v_r.plan->'signers', '[]'::jsonb)) INTO v_expected_signers;
    SELECT count(*)::integer INTO v_matched_signers
    FROM jsonb_array_elements(COALESCE(v_r.plan->'signers', '[]'::jsonb)) e
    WHERE EXISTS (
      SELECT 1 FROM public.contract_signature_parties p
      WHERE p.contract_signature_id = v_r.signature_id
        AND upper(COALESCE(p.status, '')) = 'SIGNED'
        AND upper(p.role) = upper(e->>'role')
        AND regexp_replace(COALESCE(p.signer_cpf, ''), '\D', '', 'g') = regexp_replace(COALESCE(e->>'document', ''), '\D', '', 'g')
    );
    IF v_pending > 0 OR v_expected_signers = 0 OR v_matched_signers <> v_expected_signers THEN
      v_fail_code := 'signers_mismatch';
      v_fail_message := 'Nem todas as partes do contrato assinado assinaram a nova versão com a identificação esperada.';
    END IF;
  END IF;

  IF v_fail_code IS NULL
     AND encode(sha256(convert_to(COALESCE(v_new.generated_html, ''), 'UTF8')), 'hex') IS DISTINCT FROM v_r.new_html_hash THEN
    v_fail_code := 'content_changed';
    v_fail_message := 'O conteúdo da nova versão não confere com o documento gerado.';
  END IF;
  IF v_fail_code IS NULL
     AND encode(sha256(convert_to(COALESCE(v_source.generated_html, ''), 'UTF8')), 'hex') IS DISTINCT FROM v_r.source_html_hash THEN
    v_fail_code := 'source_changed';
    v_fail_message := 'O contrato assinado anterior foi alterado. A troca de versão foi bloqueada.';
  END IF;

  IF v_fail_code IS NULL AND v_r.plan_hash IS DISTINCT FROM encode(sha256(convert_to(v_r.plan::text, 'UTF8')), 'hex') THEN
    v_fail_code := 'plan_hash';
    v_fail_message := 'O plano aprovado não confere com a impressão digital registrada.';
  END IF;

  IF v_fail_code IS NULL THEN
    v_issue := public.sale_contract_revision_plan_issue(v_r.sale_id, v_r.company_id, v_r.source_contract_id, v_r.plan);
    IF v_issue IS NOT NULL THEN
      v_fail_code := v_issue->>'code';
      v_fail_message := v_issue->>'message';
    END IF;
  END IF;

  IF v_fail_code IS NOT NULL THEN
    UPDATE public.sale_contract_revisions
    SET status = 'APPLY_BLOCKED',
        apply_attempts = apply_attempts + 1,
        last_apply_attempt_at = now(),
        apply_error_code = v_fail_code,
        apply_error = v_fail_message
    WHERE id = v_r.id;
    INSERT INTO public.audit_logs (tenant_id, company_id, user_id, action, module, reference_id, description)
    VALUES (
      v_r.company_id, v_r.company_id, p_actor_user_id,
      'sale_contract_revision_apply_blocked', 'CONTRACTS', v_r.sale_id,
      left('Nova versão ' || COALESCE(v_new.version::text, '?') || ' assinada e não efetivada: ' || v_fail_code || ' — ' || v_fail_message, 4000)
    );
    RETURN jsonb_build_object('ok', false, 'code', v_fail_code, 'message', v_fail_message, 'status', 'APPLY_BLOCKED');
  END IF;

  FOR v_item IN SELECT value FROM jsonb_array_elements(v_r.plan->'updates') LOOP
    UPDATE public.finance_receipts
    SET due_date = (v_item->>'new_due_date')::date
    WHERE id = (v_item->>'id')::uuid
      AND sale_id = v_r.sale_id
      AND due_date = (v_item->>'old_due_date')::date;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Parcela do plano mudou durante a aplicação. Nenhuma alteração foi salva.';
    END IF;
    v_count := v_count + 1;
  END LOOP;

  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'sales' AND column_name = 'first_installment_due_date'
  ) THEN
    UPDATE public.sales SET first_installment_due_date = v_r.new_first_due_date WHERE id = v_r.sale_id;
  END IF;
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'sales' AND column_name = 'lot_schedule_first_due_date'
  ) THEN
    EXECUTE 'UPDATE public.sales SET lot_schedule_first_due_date = $1 WHERE id = $2 AND lot_schedule_first_due_date IS NOT NULL'
      USING v_r.new_first_due_date, v_r.sale_id;
  END IF;

  -- Troca de versão vigente. O contrato anterior mantém conteúdo, PDF, assinaturas e tokens;
  -- só deixa de ser o vigente e passa a constar como substituído no histórico.
  UPDATE public.contracts
  SET is_current = false
  WHERE sale_id = v_r.sale_id
    AND id <> v_new.id
    AND is_current IS TRUE;
  UPDATE public.contracts
  SET status = 'superseded'
  WHERE id = v_source.id;
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'contracts' AND column_name = 'superseded_by'
  ) THEN
    EXECUTE 'UPDATE public.contracts SET superseded_by = $1 WHERE id = $2' USING v_new.id, v_source.id;
  END IF;
  UPDATE public.contracts
  SET is_current = true
  WHERE id = v_new.id;

  UPDATE public.blocks SET contract_id = v_new.id
  WHERE contract_id = v_source.id;
  UPDATE public.sales SET contract_id = v_new.id
  WHERE id = v_r.sale_id AND (contract_id IS NULL OR contract_id = v_source.id);

  IF encode(sha256(convert_to(COALESCE((SELECT generated_html FROM public.contracts WHERE id = v_source.id), ''), 'UTF8')), 'hex')
     IS DISTINCT FROM v_r.source_html_hash THEN
    RAISE EXCEPTION 'O contrato assinado anterior foi alterado durante a troca. Nada foi salvo.';
  END IF;

  UPDATE public.sale_contract_revisions
  SET status = 'APPLIED',
      applied_at = now(),
      applied_by = p_actor_user_id,
      apply_attempts = apply_attempts + 1,
      last_apply_attempt_at = now(),
      apply_error_code = NULL,
      apply_error = NULL
  WHERE id = v_r.id;

  INSERT INTO public.audit_logs (tenant_id, company_id, user_id, action, module, reference_id, description)
  VALUES (
    v_r.company_id, v_r.company_id, p_actor_user_id,
    'sale_contract_revision_applied', 'CONTRACTS', v_r.sale_id,
    left('Contrato ' || COALESCE(v_new.contract_number, '') || ': versão ' || COALESCE(v_new.version::text, '?')
      || ' assinada e vigente; versão ' || COALESCE(v_source.version::text, '?') || ' substituída e preservada. parcelas=' || v_count::text
      || ' primeira_parcela ' || v_r.old_first_due_date::text || ' -> ' || v_r.new_first_due_date::text
      || ' ultima ' || COALESCE(v_r.old_last_due_date::text, '?') || ' -> ' || COALESCE(v_r.new_last_due_date::text, '?'), 4000)
  );

  RETURN jsonb_build_object('ok', true, 'already', false, 'status', 'APPLIED', 'updated', v_count, 'contractId', v_new.id);
END;
$$;

REVOKE ALL ON FUNCTION public.apply_sale_contract_revision(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_sale_contract_revision(uuid, uuid) TO service_role;

-- Encerra a alteração sem efetivar. O contrato assinado vigente não é tocado.
-- Nova versão não assinada passa a cancelada; nova versão já assinada é preservada como estava.
CREATE OR REPLACE FUNCTION public.cancel_sale_contract_revision(
  p_revision_id uuid,
  p_actor_user_id uuid,
  p_reason text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_r public.sale_contract_revisions%ROWTYPE;
  v_sig_ids uuid[];
BEGIN
  IF COALESCE(auth.role(), '') <> 'service_role' THEN
    RAISE EXCEPTION 'O cancelamento da alteração contratual só pode ser feito pelo servidor.';
  END IF;
  SELECT * INTO v_r FROM public.sale_contract_revisions WHERE id = p_revision_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'not_found', 'message', 'Alteração contratual não encontrada.');
  END IF;
  PERFORM public.acquire_sale_bank_finance_lock(v_r.sale_id);
  PERFORM pg_advisory_xact_lock(hashtext('contract-version:' || v_r.sale_id::text));
  SELECT * INTO v_r FROM public.sale_contract_revisions WHERE id = p_revision_id FOR UPDATE;

  IF v_r.status = 'CANCELLED' THEN
    RETURN jsonb_build_object('ok', true, 'already', true, 'status', 'CANCELLED');
  END IF;
  IF v_r.status NOT IN ('PENDING', 'GENERATED', 'AWAITING_SIGNATURE', 'APPLY_BLOCKED') THEN
    RETURN jsonb_build_object('ok', false, 'code', 'status', 'message', 'Esta alteração não pode mais ser cancelada.');
  END IF;
  IF v_r.status = 'APPLY_BLOCKED' AND char_length(btrim(COALESCE(p_reason, ''))) < 10 THEN
    RETURN jsonb_build_object('ok', false, 'code', 'reason_required', 'message', 'Informe a justificativa (mínimo de 10 caracteres) para encerrar uma nova versão já assinada sem efetivá-la.');
  END IF;

  IF v_r.new_contract_id IS NOT NULL THEN
    IF to_regclass('public.contract_signatures') IS NOT NULL THEN
      SELECT array_agg(s.id) INTO v_sig_ids
      FROM public.contract_signatures s
      WHERE s.contract_id = v_r.new_contract_id
        AND upper(COALESCE(s.signature_status, '')) IN ('PENDING', 'VIEWED', 'CLIENT_SIGNED', 'PARTIALLY_SIGNED');
      IF v_sig_ids IS NOT NULL THEN
        UPDATE public.contract_signatures
        SET signature_status = 'CANCELLED', updated_at = now()
        WHERE id = ANY (v_sig_ids);
        IF to_regclass('public.contract_signature_parties') IS NOT NULL THEN
          UPDATE public.contract_signature_parties
          SET status = 'CANCELLED', cancelled_at = now(), updated_at = now()
          WHERE contract_signature_id = ANY (v_sig_ids)
            AND upper(COALESCE(status, '')) IN ('PENDING', 'VIEWED');
        END IF;
      END IF;
    END IF;
    IF NOT public.sale_contract_is_signed(v_r.new_contract_id) THEN
      UPDATE public.contracts
      SET status = 'cancelado', is_current = false
      WHERE id = v_r.new_contract_id AND is_current IS NOT TRUE;
      IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'contracts' AND column_name = 'signature_status'
      ) THEN
        EXECUTE 'UPDATE public.contracts SET signature_status = ''CANCELLED'' WHERE id = $1 AND upper(COALESCE(signature_status, '''')) IN (''PENDING'', ''VIEWED'', ''CLIENT_SIGNED'', ''PARTIALLY_SIGNED'')'
          USING v_r.new_contract_id;
      END IF;
    END IF;
  END IF;

  UPDATE public.sale_contract_revisions
  SET status = 'CANCELLED',
      cancelled_at = now(),
      cancelled_by = p_actor_user_id,
      cancel_reason = NULLIF(btrim(COALESCE(p_reason, '')), '')
  WHERE id = v_r.id;

  INSERT INTO public.audit_logs (tenant_id, company_id, user_id, action, module, reference_id, description)
  VALUES (
    v_r.company_id, v_r.company_id, p_actor_user_id,
    'sale_contract_revision_cancelled', 'CONTRACTS', v_r.sale_id,
    left('Alteração de vencimentos cancelada (' || v_r.status || '). Contrato assinado vigente preservado. ' || COALESCE(p_reason, ''), 4000)
  );

  RETURN jsonb_build_object('ok', true, 'already', false, 'status', 'CANCELLED');
END;
$$;

REVOKE ALL ON FUNCTION public.cancel_sale_contract_revision(uuid, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cancel_sale_contract_revision(uuid, uuid, text) TO service_role;

COMMIT;

NOTIFY pgrst, 'reload schema';
