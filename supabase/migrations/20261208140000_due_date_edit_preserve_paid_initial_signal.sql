-- Hotfix: apply_sale_due_date_edit permite alteração de vencimentos futuros
-- quando o único pagamento é o recebível inicial do sinal (SIGNAL #0 / entrada)
-- integralmente pago e preservado. Fail-closed em ambiguidade.
-- Não altera migrations históricas. Não aplicar em Production sem autorização.

CREATE OR REPLACE FUNCTION public.apply_sale_due_date_edit(
  p_sale_id uuid,
  p_actor_user_id uuid,
  p_expected_tenant_id uuid,
  p_sale_patch jsonb,
  p_updates jsonb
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
  v_charge_block text;
  v_role_u text;
  v_platform boolean := false;
  v_admin_like boolean := false;
  v_allowed text[] := ARRAY[
    'signal_first_due_date',
    'first_installment_due_date',
    'down_payment_due_date'
  ];
  v_updated_ids uuid[] := ARRAY[]::uuid[];
  v_preserved_id uuid := NULL;
  v_candidate_count integer := 0;
  v_expected_paid numeric := 0;
  v_separate boolean := false;
BEGIN
  IF p_sale_id IS NULL OR p_actor_user_id IS NULL OR p_expected_tenant_id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'invalid', 'message', 'Parâmetros obrigatórios ausentes.');
  END IF;

  IF p_sale_patch IS NULL OR jsonb_typeof(p_sale_patch) <> 'object' THEN
    p_sale_patch := '{}'::jsonb;
  END IF;
  IF p_updates IS NULL OR jsonb_typeof(p_updates) <> 'array' THEN
    RETURN jsonb_build_object('ok', false, 'code', 'invalid', 'message', 'Lista de atualizações de vencimento inválida.');
  END IF;

  FOR v_key IN SELECT * FROM jsonb_object_keys(p_sale_patch) LOOP
    IF NOT (v_key = ANY (v_allowed)) THEN
      RETURN jsonb_build_object(
        'ok', false,
        'code', 'forbidden_field',
        'message', 'Somente datas de vencimento autorizadas podem ser alteradas nesta operação.'
      );
    END IF;
  END LOOP;

  PERFORM public.acquire_sale_bank_finance_lock(p_sale_id);

  SELECT * INTO v_sale FROM public.sales WHERE id = p_sale_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'not_found', 'message', 'Venda não encontrada.');
  END IF;

  IF v_sale.tenant_id IS DISTINCT FROM p_expected_tenant_id
     AND COALESCE(v_sale.company_id, v_sale.tenant_id) IS DISTINCT FROM p_expected_tenant_id THEN
    RETURN jsonb_build_object(
      'ok', false,
      'code', 'tenant_mismatch',
      'message', 'A venda não pertence à empresa informada.'
    );
  END IF;

  PERFORM 1 FROM public.finance_receipts WHERE sale_id = p_sale_id FOR UPDATE;

  SELECT u.role, u.status, u.tenant_id INTO v_role, v_status, v_tenant
  FROM public.users u WHERE u.id = p_actor_user_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'unauthorized', 'message', 'Usuário não encontrado.');
  END IF;

  v_role_u := upper(COALESCE(v_role, ''));
  v_platform := v_role_u IN ('SUPER_ADMIN', 'MASTER', 'MASTER_ADMIN', 'MASTER-ADMIN')
    OR v_role_u LIKE 'MASTER%';
  v_admin_like := v_role_u IN ('ADMIN', 'ADMIN_EMPRESA', 'COMPANY_ADMIN', 'GESTOR', 'MANAGER')
    OR (v_role_u LIKE '%ADMIN%' AND v_role_u NOT LIKE '%BROKER%');

  IF lower(COALESCE(v_status, 'active')) IN ('inactive', 'inativo', 'disabled', 'bloqueado') THEN
    RETURN jsonb_build_object('ok', false, 'code', 'forbidden', 'message', 'Usuário inativo.');
  END IF;

  IF NOT v_platform THEN
    IF v_tenant IS DISTINCT FROM v_sale.tenant_id OR NOT v_admin_like THEN
      RETURN jsonb_build_object(
        'ok', false,
        'code', 'forbidden',
        'message', 'Somente um administrador da empresa pode alterar vencimentos.'
      );
    END IF;
  END IF;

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
      'message', 'Não é possível alterar os vencimentos: o contrato desta venda já está assinado.'
    );
  END IF;

  -- Exceção controlada: preservar SIGNAL #0 / entrada inicial integralmente paga
  -- alinhada a sales.signal_paid_at_sale. Qualquer outro pagamento ou ambiguidade bloqueia.
  v_expected_paid := COALESCE(v_sale.signal_paid_at_sale, 0);
  v_separate := upper(trim(COALESCE(v_sale.signal_schedule_mode, ''))) = 'SEPARATE';

  IF v_expected_paid > 0.009 THEN
    SELECT COUNT(*)::integer INTO v_candidate_count
    FROM public.finance_receipts fr
    WHERE fr.sale_id = p_sale_id
      AND lower(trim(COALESCE(fr.status, ''))) NOT LIKE '%cancel%'
      AND COALESCE(fr.installment_number, -1) <= 0
      AND abs(
        COALESCE(NULLIF(fr.paid_amount, 0), fr.amount, 0) - v_expected_paid
      ) <= 0.009
      AND (
        lower(trim(COALESCE(fr.status, ''))) IN ('pago', 'paid', 'paga')
        OR fr.paid_at IS NOT NULL
        OR COALESCE(fr.paid_amount, 0) > 0.009
      )
      AND (
        CASE
          WHEN COALESCE(fr.paid_amount, 0) > 0.009 THEN
            COALESCE(fr.paid_amount, 0) + 0.009 >= COALESCE(fr.amount, 0)
          ELSE
            COALESCE(fr.amount, 0) > 0.009
        END
      )
      AND (
        CASE
          WHEN v_separate THEN upper(trim(COALESCE(fr.schedule_group, ''))) = 'SIGNAL'
          ELSE upper(trim(COALESCE(fr.schedule_group, ''))) IS DISTINCT FROM 'LOT'
        END
      );

    IF v_candidate_count = 1 THEN
      SELECT fr.id INTO v_preserved_id
      FROM public.finance_receipts fr
      WHERE fr.sale_id = p_sale_id
        AND lower(trim(COALESCE(fr.status, ''))) NOT LIKE '%cancel%'
        AND COALESCE(fr.installment_number, -1) <= 0
        AND abs(
          COALESCE(NULLIF(fr.paid_amount, 0), fr.amount, 0) - v_expected_paid
        ) <= 0.009
        AND (
          lower(trim(COALESCE(fr.status, ''))) IN ('pago', 'paid', 'paga')
          OR fr.paid_at IS NOT NULL
          OR COALESCE(fr.paid_amount, 0) > 0.009
        )
        AND (
          CASE
            WHEN COALESCE(fr.paid_amount, 0) > 0.009 THEN
              COALESCE(fr.paid_amount, 0) + 0.009 >= COALESCE(fr.amount, 0)
            ELSE
              COALESCE(fr.amount, 0) > 0.009
          END
        )
        AND (
          CASE
            WHEN v_separate THEN upper(trim(COALESCE(fr.schedule_group, ''))) = 'SIGNAL'
            ELSE upper(trim(COALESCE(fr.schedule_group, ''))) IS DISTINCT FROM 'LOT'
          END
        )
      LIMIT 1;
    ELSIF v_candidate_count > 1 THEN
      -- Preferir installment_number = 0 se único; senão inconclusivo.
      SELECT COUNT(*)::integer INTO v_candidate_count
      FROM public.finance_receipts fr
      WHERE fr.sale_id = p_sale_id
        AND lower(trim(COALESCE(fr.status, ''))) NOT LIKE '%cancel%'
        AND COALESCE(fr.installment_number, -999) = 0
        AND abs(
          COALESCE(NULLIF(fr.paid_amount, 0), fr.amount, 0) - v_expected_paid
        ) <= 0.009
        AND (
          lower(trim(COALESCE(fr.status, ''))) IN ('pago', 'paid', 'paga')
          OR fr.paid_at IS NOT NULL
          OR COALESCE(fr.paid_amount, 0) > 0.009
        )
        AND (
          CASE
            WHEN COALESCE(fr.paid_amount, 0) > 0.009 THEN
              COALESCE(fr.paid_amount, 0) + 0.009 >= COALESCE(fr.amount, 0)
            ELSE
              COALESCE(fr.amount, 0) > 0.009
          END
        )
        AND (
          CASE
            WHEN v_separate THEN upper(trim(COALESCE(fr.schedule_group, ''))) = 'SIGNAL'
            ELSE upper(trim(COALESCE(fr.schedule_group, ''))) IS DISTINCT FROM 'LOT'
          END
        );

      IF v_candidate_count = 1 THEN
        SELECT fr.id INTO v_preserved_id
        FROM public.finance_receipts fr
        WHERE fr.sale_id = p_sale_id
          AND lower(trim(COALESCE(fr.status, ''))) NOT LIKE '%cancel%'
          AND COALESCE(fr.installment_number, -999) = 0
          AND abs(
            COALESCE(NULLIF(fr.paid_amount, 0), fr.amount, 0) - v_expected_paid
          ) <= 0.009
          AND (
            lower(trim(COALESCE(fr.status, ''))) IN ('pago', 'paid', 'paga')
            OR fr.paid_at IS NOT NULL
            OR COALESCE(fr.paid_amount, 0) > 0.009
          )
          AND (
            CASE
              WHEN COALESCE(fr.paid_amount, 0) > 0.009 THEN
                COALESCE(fr.paid_amount, 0) + 0.009 >= COALESCE(fr.amount, 0)
              ELSE
                COALESCE(fr.amount, 0) > 0.009
            END
          )
          AND (
            CASE
              WHEN v_separate THEN upper(trim(COALESCE(fr.schedule_group, ''))) = 'SIGNAL'
              ELSE upper(trim(COALESCE(fr.schedule_group, ''))) IS DISTINCT FROM 'LOT'
            END
          )
        LIMIT 1;
      ELSE
        RETURN jsonb_build_object(
          'ok', false,
          'code', 'inconclusive',
          'message', 'Não é possível alterar os vencimentos: a situação bancária ou financeira desta venda está inconclusiva. Nenhuma data foi alterada.'
        );
      END IF;
    END IF;
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.finance_receipts fr
    WHERE fr.sale_id = p_sale_id
      AND (v_preserved_id IS NULL OR fr.id IS DISTINCT FROM v_preserved_id)
      AND (
        lower(trim(COALESCE(fr.status, ''))) IN ('pago', 'paid', 'paga')
        OR fr.paid_at IS NOT NULL
        OR COALESCE(fr.paid_amount, 0) > 0.009
      )
  ) THEN
    RETURN jsonb_build_object(
      'ok', false,
      'code', 'paid',
      'message', 'Não é possível alterar os vencimentos: existem pagamentos totais ou parciais nesta venda.'
    );
  END IF;

  IF to_regprocedure('public.sale_finance_charge_activity_block_reason(uuid)') IS NULL THEN
    RETURN jsonb_build_object(
      'ok', false,
      'code', 'schema',
      'message', 'Helper de atividade bancária ausente. Aplique a migration de reservas antes desta.'
    );
  END IF;
  v_charge_block := public.sale_finance_charge_activity_block_reason(p_sale_id);
  IF v_charge_block IS NOT NULL THEN
    RETURN jsonb_build_object(
      'ok', false,
      'code', 'charges',
      'message', 'Não é possível alterar os vencimentos: ' || v_charge_block
    );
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
    ELSE
      EXECUTE format('UPDATE public.sales SET %I = $1::date WHERE id = $2', v_key)
        USING p_sale_patch ->> v_key, p_sale_id;
    END IF;
  END LOOP;

  FOR v_item IN SELECT value FROM jsonb_array_elements(p_updates) LOOP
    IF EXISTS (
      SELECT 1 FROM jsonb_object_keys(v_item) AS obj_key
      WHERE obj_key NOT IN ('id', 'due_date')
    ) THEN
      RAISE EXCEPTION 'Atualização de parcela contém campos não autorizados. Nenhuma alteração foi salva.';
    END IF;
    IF NOT (v_item ? 'id') OR NOT (v_item ? 'due_date') OR NULLIF(v_item->>'due_date', '') IS NULL THEN
      RAISE EXCEPTION 'Cada atualização deve informar id e due_date. Nenhuma alteração foi salva.';
    END IF;

    v_id := (v_item->>'id')::uuid;
    IF v_preserved_id IS NOT NULL AND v_id = v_preserved_id THEN
      RAISE EXCEPTION 'Recebível inicial pago do sinal não pode ter vencimento alterado. Nenhuma alteração foi salva.';
    END IF;
    SELECT * INTO v_row FROM public.finance_receipts WHERE id = v_id AND sale_id = p_sale_id FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Parcela informada não pertence a esta venda. Nenhuma alteração foi salva.';
    END IF;

    v_paid := lower(trim(COALESCE(v_row.status, ''))) IN ('pago', 'paid', 'paga')
      OR v_row.paid_at IS NOT NULL
      OR COALESCE(v_row.paid_amount, 0) > 0.009;
    IF v_paid THEN
      RAISE EXCEPTION 'Parcela paga não pode ter vencimento alterado. Nenhuma alteração foi salva.';
    END IF;

    v_charged := false;
    IF to_regclass('public.bank_charges') IS NOT NULL THEN
      v_charged := EXISTS (
        SELECT 1 FROM public.bank_charges bc
        WHERE bc.finance_receipt_id = v_row.id
          AND upper(COALESCE(nullif(btrim(bc.status), ''), 'OPEN')) NOT IN (
            'CANCELLED', 'CANCELED', 'CANCELADO', 'DELETED', 'VOID', 'ANULADO'
          )
      );
    END IF;
    IF NOT v_charged AND to_regclass('public.company_asaas_charges') IS NOT NULL
       AND EXISTS (
         SELECT 1 FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'company_asaas_charges' AND column_name = 'installment_id'
       ) THEN
      v_charged := EXISTS (
        SELECT 1 FROM public.company_asaas_charges ac
        WHERE ac.installment_id = v_row.id
          AND upper(COALESCE(nullif(btrim(ac.status), ''), 'OPEN')) NOT IN (
            'CANCELLED', 'CANCELED', 'CANCELADO', 'DELETED', 'VOID', 'ANULADO'
          )
      );
    END IF;
    IF v_charged THEN
      RAISE EXCEPTION 'Parcela com cobrança bancária não pode ter vencimento alterado. Nenhuma alteração foi salva.';
    END IF;

    UPDATE public.finance_receipts
    SET due_date = (v_item->>'due_date')::date
    WHERE id = v_row.id AND sale_id = p_sale_id;

    v_updated_ids := array_append(v_updated_ids, v_row.id);
  END LOOP;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'contracts' AND column_name = 'needs_regenerar'
  ) THEN
    RAISE EXCEPTION 'contracts.needs_regenerar ausente. Aplique a migration de coluna antes de alterar vencimentos.';
  END IF;

  UPDATE public.contracts c
  SET needs_regenerar = true
  WHERE c.sale_id = p_sale_id
    AND lower(trim(COALESCE(c.status, ''))) NOT IN ('assinado', 'signed', 'superseded', 'cancelado', 'cancelled', 'canceled')
    AND upper(trim(COALESCE(c.signature_status, ''))) IS DISTINCT FROM 'SIGNED'
    AND nullif(btrim(COALESCE(c.pdf_signed_url, '')), '') IS NULL;

  INSERT INTO public.audit_logs (
    tenant_id, company_id, user_id, action, module, reference_id, description
  ) VALUES (
    v_sale.tenant_id,
    COALESCE(v_sale.company_id, v_sale.tenant_id),
    p_actor_user_id,
    'sale_due_dates_updated',
    'SALES',
    p_sale_id,
    left(
      'Vencimentos atualizados atomicamente (due-date-only).'
      || ' atualizacoes=' || COALESCE(jsonb_array_length(p_updates), 0)::text
      || ' sale_patch=' || p_sale_patch::text,
      4000
    )
  );

  RETURN jsonb_build_object(
    'ok', true,
    'message', 'Vencimentos atualizados.',
    'updatedReceiptIds', to_jsonb(v_updated_ids),
    'salePatch', p_sale_patch,
    'preservedPaidInitialId', to_jsonb(v_preserved_id)
  );
EXCEPTION
  WHEN OTHERS THEN
    RAISE;
END;
$$;

COMMENT ON FUNCTION public.apply_sale_due_date_edit(uuid, uuid, uuid, jsonb, jsonb) IS
  'Atualiza somente vencimentos elegíveis; preserva SIGNAL#0/entrada inicial pago inequívoco; bloqueia demais pagamentos/cobranças; marca needs_regenerar. service_role only.';

REVOKE ALL ON FUNCTION public.apply_sale_due_date_edit(uuid, uuid, uuid, jsonb, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_sale_due_date_edit(uuid, uuid, uuid, jsonb, jsonb) TO service_role;

NOTIFY pgrst, 'reload schema';
