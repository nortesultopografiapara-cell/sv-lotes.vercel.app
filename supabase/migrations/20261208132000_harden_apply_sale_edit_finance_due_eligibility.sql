-- Proteção complementar: apply_sale_edit_finance respeita elegibilidade de vencimentos
-- (contrato assinado + cobranças/reservas) sem depender de GUC e sem REVOKE indiscriminado.
-- Preserva edição financeira plena legítima. Não aplicar em Production sem autorização.

CREATE OR REPLACE FUNCTION public.apply_sale_edit_finance(
  p_sale_id uuid,
  p_sale_patch jsonb,
  p_updates jsonb,
  p_delete_ids uuid[],
  p_inserts jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_sale public.sales%ROWTYPE;
  v_role text;
  v_status text;
  v_tenant uuid;
  v_key text;
  v_type text;
  v_item jsonb;
  v_row public.finance_receipts%ROWTYPE;
  v_id uuid;
  v_paid boolean;
  v_charged boolean;
  v_group text;
  v_number integer;
  v_touches_due boolean := false;
  v_charge_block text;
  v_allowed text[] := ARRAY[
    'customer_id', 'agreed_price', 'lot_price', 'discount', 'total_value', 'payment_type',
    'down_payment', 'installments_count', 'installment_correction_type', 'broker_id',
    'signal_contract_value', 'signal_paid_at_sale', 'signal_remaining_value',
    'signal_remaining_payment_mode', 'signal_remaining_installments', 'signal_remaining_installment_value',
    'financial_account_id', 'use_balloon_installments', 'balloon_mode', 'balloon_config',
    'installment_definition_mode', 'regular_installment_amount', 'has_residual_installment',
    'residual_installment_amount', 'first_installment_due_date', 'down_payment_due_date',
    'signal_first_due_date'
  ];
BEGIN
  IF auth.uid() IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'unauthorized', 'message', 'Sessão inválida.');
  END IF;
  IF p_sale_patch ? 'signal_schedule_mode' THEN
    RETURN jsonb_build_object('ok', false, 'code', 'invalid', 'message', 'Esta edição não grava o modo SEPARATE.');
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'finance_receipts' AND column_name = 'schedule_group'
  ) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'schema', 'message', 'A coluna finance_receipts.schedule_group não existe neste banco. Nenhuma parcela foi alterada.');
  END IF;

  IF to_regprocedure('public.acquire_sale_bank_finance_lock(uuid)') IS NOT NULL THEN
    PERFORM public.acquire_sale_bank_finance_lock(p_sale_id);
  ELSE
    PERFORM pg_advisory_xact_lock(hashtext('sale-edit-finance:' || p_sale_id::text));
  END IF;

  SELECT * INTO v_sale FROM public.sales WHERE id = p_sale_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'not_found', 'message', 'Venda não encontrada.');
  END IF;
  PERFORM 1 FROM public.finance_receipts WHERE sale_id = p_sale_id FOR UPDATE;

  SELECT u.role, u.status, u.tenant_id INTO v_role, v_status, v_tenant
  FROM public.users u WHERE u.id = auth.uid();
  IF v_tenant IS DISTINCT FROM v_sale.tenant_id
     OR upper(COALESCE(v_role, '')) NOT IN ('ADMIN', 'ADMIN_EMPRESA', 'COMPANY_ADMIN')
     OR lower(COALESCE(v_status, 'active')) IN ('inactive', 'inativo', 'disabled', 'bloqueado') THEN
    RETURN jsonb_build_object('ok', false, 'code', 'forbidden', 'message', 'Somente um administrador da empresa pode gravar esta edição.');
  END IF;

  v_touches_due :=
    (p_sale_patch ? 'first_installment_due_date')
    OR (p_sale_patch ? 'down_payment_due_date')
    OR (p_sale_patch ? 'signal_first_due_date')
    OR (
      p_updates IS NOT NULL AND jsonb_typeof(p_updates) = 'array'
      AND EXISTS (
        SELECT 1 FROM jsonb_array_elements(p_updates) u
        WHERE u.value ? 'due_date'
      )
    );

  IF v_touches_due THEN
    IF EXISTS (
      SELECT 1 FROM public.contracts c
      WHERE c.sale_id = p_sale_id
        AND (
          lower(trim(COALESCE(c.status, ''))) IN ('assinado', 'signed')
          OR upper(trim(COALESCE(c.signature_status, ''))) = 'SIGNED'
          OR nullif(btrim(COALESCE(c.pdf_signed_url, '')), '') IS NOT NULL
        )
    ) THEN
      RETURN jsonb_build_object(
        'ok', false,
        'code', 'signed',
        'message', 'Não é possível alterar vencimentos: o contrato desta venda já está assinado.'
      );
    END IF;

    IF to_regprocedure('public.sale_finance_charge_activity_block_reason(uuid)') IS NOT NULL THEN
      v_charge_block := public.sale_finance_charge_activity_block_reason(p_sale_id);
      IF v_charge_block IS NOT NULL THEN
        RETURN jsonb_build_object(
          'ok', false,
          'code', 'charges',
          'message', 'Não é possível alterar vencimentos: ' || v_charge_block
        );
      END IF;
    END IF;
  END IF;

  FOREACH v_key IN ARRAY v_allowed LOOP
    IF NOT (p_sale_patch ? v_key) THEN
      CONTINUE;
    END IF;
    SELECT data_type INTO v_type
    FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'sales' AND column_name = v_key;
    IF v_type IS NULL THEN
      CONTINUE;
    END IF;
    IF jsonb_typeof(p_sale_patch -> v_key) = 'null' OR NULLIF(p_sale_patch ->> v_key, '') IS NULL THEN
      EXECUTE format('UPDATE public.sales SET %I = NULL WHERE id = $1', v_key) USING p_sale_id;
    ELSIF v_type IN ('numeric', 'integer', 'bigint', 'double precision', 'real', 'smallint') THEN
      EXECUTE format('UPDATE public.sales SET %I = $1::numeric WHERE id = $2', v_key) USING p_sale_patch ->> v_key, p_sale_id;
    ELSIF v_type = 'boolean' THEN
      EXECUTE format('UPDATE public.sales SET %I = $1::boolean WHERE id = $2', v_key) USING p_sale_patch ->> v_key, p_sale_id;
    ELSIF v_type IN ('json', 'jsonb') THEN
      EXECUTE format('UPDATE public.sales SET %I = $1 WHERE id = $2', v_key) USING p_sale_patch -> v_key, p_sale_id;
    ELSIF v_type = 'uuid' THEN
      EXECUTE format('UPDATE public.sales SET %I = $1::uuid WHERE id = $2', v_key) USING p_sale_patch ->> v_key, p_sale_id;
    ELSE
      EXECUTE format('UPDATE public.sales SET %I = $1 WHERE id = $2', v_key) USING p_sale_patch ->> v_key, p_sale_id;
    END IF;
  END LOOP;

  IF p_delete_ids IS NOT NULL THEN
    FOREACH v_id IN ARRAY p_delete_ids LOOP
      SELECT * INTO v_row FROM public.finance_receipts WHERE id = v_id AND sale_id = p_sale_id FOR UPDATE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'Parcela informada não pertence a esta venda.';
      END IF;
      v_paid := lower(trim(COALESCE(v_row.status, ''))) IN ('pago', 'paid') OR v_row.paid_at IS NOT NULL;
      v_charged := (to_regclass('public.bank_charges') IS NOT NULL AND EXISTS (
        SELECT 1 FROM public.bank_charges bc WHERE bc.finance_receipt_id = v_row.id
          AND upper(COALESCE(bc.status, '')) NOT IN ('CANCELLED', 'CANCELED', 'CANCELADO')
      )) OR (to_regclass('public.company_asaas_charges') IS NOT NULL AND EXISTS (
        SELECT 1 FROM public.company_asaas_charges ac WHERE ac.installment_id = v_row.id
          AND upper(COALESCE(ac.status, '')) NOT IN ('CANCELLED', 'CANCELED', 'CANCELADO')
      ));
      IF v_paid OR v_charged THEN
        RAISE EXCEPTION 'Parcela protegida não pode ser removida. Nenhuma alteração foi salva.';
      END IF;
      DELETE FROM public.finance_receipts WHERE id = v_row.id AND sale_id = p_sale_id;
    END LOOP;
  END IF;

  IF p_updates IS NOT NULL AND jsonb_typeof(p_updates) = 'array' THEN
    FOR v_item IN SELECT value FROM jsonb_array_elements(p_updates) LOOP
      v_id := (v_item->>'id')::uuid;
      SELECT * INTO v_row FROM public.finance_receipts WHERE id = v_id AND sale_id = p_sale_id FOR UPDATE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'Parcela informada não pertence a esta venda.';
      END IF;
      v_paid := lower(trim(COALESCE(v_row.status, ''))) IN ('pago', 'paid') OR v_row.paid_at IS NOT NULL;
      v_charged := (to_regclass('public.bank_charges') IS NOT NULL AND EXISTS (
        SELECT 1 FROM public.bank_charges bc WHERE bc.finance_receipt_id = v_row.id
          AND upper(COALESCE(bc.status, '')) NOT IN ('CANCELLED', 'CANCELED', 'CANCELADO')
      )) OR (to_regclass('public.company_asaas_charges') IS NOT NULL AND EXISTS (
        SELECT 1 FROM public.company_asaas_charges ac WHERE ac.installment_id = v_row.id
          AND upper(COALESCE(ac.status, '')) NOT IN ('CANCELLED', 'CANCELED', 'CANCELADO')
      ));
      IF (v_paid OR v_charged) AND (
        (v_item ? 'amount' AND abs(COALESCE((v_item->>'amount')::numeric, v_row.amount) - v_row.amount) > 0.009)
        OR (v_item ? 'due_date' AND (v_item->>'due_date') IS DISTINCT FROM to_char(v_row.due_date, 'YYYY-MM-DD'))
        OR (v_item ? 'status' AND lower(COALESCE(v_item->>'status', '')) NOT IN ('pago', 'paid'))
      ) THEN
        RAISE EXCEPTION 'Parcela paga ou com cobrança bancária não pode ser alterada. Nenhuma alteração foi salva.';
      END IF;
      IF NOT v_paid AND (
        (v_item ? 'status' AND lower(trim(COALESCE(v_item->>'status', ''))) IN ('pago', 'paid', 'paga'))
        OR (v_item ? 'paid_at' AND NULLIF(v_item->>'paid_at', '') IS NOT NULL)
        OR (v_item ? 'paid_amount' AND COALESCE(NULLIF(v_item->>'paid_amount', '')::numeric, 0) <> 0)
      ) THEN
        RAISE EXCEPTION 'A edição da venda não quita parcela. A baixa continua no Financeiro, com autorização do Administrador Principal. Nenhuma alteração foi salva.';
      END IF;
      UPDATE public.finance_receipts
      SET
        due_date = CASE WHEN v_item ? 'due_date' AND NULLIF(v_item->>'due_date', '') IS NOT NULL THEN (v_item->>'due_date')::date ELSE due_date END,
        amount = CASE WHEN v_item ? 'amount' THEN (v_item->>'amount')::numeric ELSE amount END,
        status = CASE
          WHEN v_item ? 'status' AND lower(trim(COALESCE(v_item->>'status', ''))) IN ('pendente', 'atrasado', 'cancelado')
            THEN lower(trim(v_item->>'status'))
          ELSE status
        END,
        paid_amount = paid_amount,
        paid_at = paid_at,
        schedule_group = CASE WHEN v_item ? 'schedule_group' THEN NULLIF(v_item->>'schedule_group', '') ELSE schedule_group END,
        base_amount = CASE WHEN v_item ? 'amount' AND EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'finance_receipts' AND column_name = 'base_amount'
        ) THEN (v_item->>'amount')::numeric ELSE base_amount END,
        signal_addon_amount = CASE WHEN v_item ? 'amount' AND EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'finance_receipts' AND column_name = 'signal_addon_amount'
        ) THEN 0 ELSE signal_addon_amount END
      WHERE id = v_row.id AND sale_id = p_sale_id;
    END LOOP;
  END IF;

  IF p_inserts IS NOT NULL AND jsonb_typeof(p_inserts) = 'array' THEN
    FOR v_item IN SELECT value FROM jsonb_array_elements(p_inserts) LOOP
      v_group := NULLIF(v_item->>'schedule_group', '');
      v_number := (v_item->>'installment_number')::integer;
      IF v_group IS NOT NULL AND v_group NOT IN ('SIGNAL', 'LOT') THEN
        RAISE EXCEPTION 'Grupo de parcela inválido.';
      END IF;
      IF EXISTS (
        SELECT 1 FROM public.finance_receipts fr
        WHERE fr.sale_id = p_sale_id
          AND fr.installment_number = v_number
          AND COALESCE(fr.schedule_group, '') = COALESCE(v_group, '')
          AND lower(trim(COALESCE(fr.status, ''))) NOT IN ('cancelado', 'canceled', 'cancelled', 'cancelada')
      ) THEN
        RAISE EXCEPTION 'A parcela já existe. A edição não foi gravada de novo.';
      END IF;
      IF lower(trim(COALESCE(NULLIF(v_item->>'status', ''), 'pendente'))) IN ('pago', 'paid', 'paga')
         OR NULLIF(v_item->>'paid_at', '') IS NOT NULL
         OR COALESCE(NULLIF(v_item->>'paid_amount', '')::numeric, 0) <> 0
      THEN
        RAISE EXCEPTION 'A edição da venda não quita parcela. A baixa continua no Financeiro, com autorização do Administrador Principal. Nenhuma alteração foi salva.';
      END IF;
      INSERT INTO public.finance_receipts (
        tenant_id, company_id, sale_id, customer_id, broker_id, project_id, block_id,
        financial_account_id, installment_number, amount, due_date, status, paid_amount, paid_at, schedule_group
      ) VALUES (
        v_sale.tenant_id,
        COALESCE(v_sale.company_id, v_sale.tenant_id),
        p_sale_id,
        NULLIF(v_item->>'customer_id', '')::uuid,
        NULLIF(v_item->>'broker_id', '')::uuid,
        NULLIF(v_item->>'project_id', '')::uuid,
        NULLIF(v_item->>'block_id', '')::uuid,
        NULLIF(v_item->>'financial_account_id', '')::uuid,
        v_number,
        (v_item->>'amount')::numeric,
        (v_item->>'due_date')::date,
        'pendente',
        NULL,
        NULL,
        v_group
      );
    END LOOP;
  END IF;

  IF v_touches_due
     AND EXISTS (
       SELECT 1 FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'contracts' AND column_name = 'needs_regenerar'
     ) THEN
    UPDATE public.contracts c
    SET needs_regenerar = true
    WHERE c.sale_id = p_sale_id
      AND lower(trim(COALESCE(c.status, ''))) NOT IN (
        'assinado', 'signed', 'superseded', 'cancelado', 'cancelled', 'canceled'
      )
      AND upper(trim(COALESCE(c.signature_status, ''))) IS DISTINCT FROM 'SIGNED'
      AND nullif(btrim(COALESCE(c.pdf_signed_url, '')), '') IS NULL;
  END IF;

  INSERT INTO public.audit_logs (
    tenant_id, company_id, user_id, action, module, reference_id, description
  ) VALUES (
    v_sale.tenant_id,
    v_sale.tenant_id,
    auth.uid(),
    'sale_finance_updated',
    'FINANCE',
    p_sale_id,
    left(
      'Edição financeira da venda gravada em uma transação.'
      || ' atualizacoes=' || COALESCE(jsonb_array_length(p_updates), 0)::text
      || ' exclusoes=' || COALESCE(array_length(p_delete_ids, 1), 0)::text
      || ' inclusoes=' || COALESCE(jsonb_array_length(p_inserts), 0)::text
      || ' touches_due=' || v_touches_due::text,
      4000
    )
  );

  RETURN jsonb_build_object('ok', true, 'message', 'Venda e parcelas gravadas.');
EXCEPTION
  WHEN OTHERS THEN
    RAISE;
END;
$$;

REVOKE ALL ON FUNCTION public.apply_sale_edit_finance(uuid, jsonb, jsonb, uuid[], jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.apply_sale_edit_finance(uuid, jsonb, jsonb, uuid[], jsonb) TO authenticated, service_role;

COMMENT ON FUNCTION public.apply_sale_edit_finance(uuid, jsonb, jsonb, uuid[], jsonb) IS
  'Grava edição financeira. Vencimentos exigem contrato não assinado e ausência de cobrança/reserva. Sem REVOKE de fluxos legítimos.';

NOTIFY pgrst, 'reload schema';
