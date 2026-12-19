-- Fase 2 (19/12/2026): edição de venda. Somente Develop. Não aplicar em Production sem autorização expressa.
--
-- 1. apply_sale_edit_finance (base 20261217180000): contrato assinado não aceita mudança de valores.
--    Antes de qualquer gravação, recusa exclusão, inclusão, mudança de valor ou status de parcela
--    e mudança de preço, entrada, quantidade ou forma de pagamento. Vencimento já era recusado.
--    Classificação SIGNAL/LOT, conta recebedora e corretor continuam permitidos.
--
-- 2. apply_sale_due_date_edit (base 20261208140000): a entrada paga das vendas sem sinal separado
--    é preservada mesmo sem sales.signal_paid_at_sale (vale sales.down_payment). Sem isso a
--    alteração de vencimento futuro era recusada como "existem pagamentos" em vendas antigas.
--    Contrato assinado, cobrança ativa e qualquer outro pagamento continuam bloqueando.

BEGIN;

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
  v_missing_delete integer := 0;
  v_missing_update integer := 0;
  v_insert_total integer := 0;
  v_insert_already integer := 0;
  v_update_pending integer := 0;
  v_replay boolean := false;
  v_classification_only boolean := false;
  v_classification_proven boolean := false;
  v_class jsonb;
  v_owner uuid;
  v_update_ids uuid[] := ARRAY[]::uuid[];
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

  IF EXISTS (
    SELECT 1 FROM public.contracts c
    WHERE c.sale_id = p_sale_id
      AND (
        lower(trim(COALESCE(c.status, ''))) IN ('assinado', 'signed')
        OR upper(trim(COALESCE(c.signature_status, ''))) = 'SIGNED'
        OR nullif(btrim(COALESCE(c.pdf_signed_url, '')), '') IS NOT NULL
      )
  ) AND (
    COALESCE(array_length(p_delete_ids, 1), 0) > 0
    OR COALESCE(jsonb_array_length(CASE WHEN jsonb_typeof(p_inserts) = 'array' THEN p_inserts ELSE '[]'::jsonb END), 0) > 0
    OR EXISTS (
      SELECT 1
      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p_updates) = 'array' THEN p_updates ELSE '[]'::jsonb END) u
      JOIN public.finance_receipts fr
        ON fr.id = NULLIF(u.value->>'id', '')::uuid
       AND fr.sale_id = p_sale_id
      WHERE (u.value ? 'amount'
             AND abs(COALESCE(NULLIF(u.value->>'amount', '')::numeric, fr.amount) - COALESCE(fr.amount, 0)) > 0.009)
         OR (u.value ? 'status'
             AND lower(btrim(COALESCE(u.value->>'status', ''))) IS DISTINCT FROM lower(btrim(COALESCE(fr.status, ''))))
    )
    OR EXISTS (
      SELECT 1
      FROM unnest(ARRAY[
        'agreed_price', 'lot_price', 'discount', 'total_value', 'down_payment', 'installments_count',
        'signal_contract_value', 'signal_paid_at_sale', 'regular_installment_amount', 'residual_installment_amount'
      ]) AS k(col)
      WHERE p_sale_patch ? k.col
        AND to_jsonb(v_sale) ? k.col
        AND NULLIF(p_sale_patch->>k.col, '') IS NOT NULL
        AND abs((p_sale_patch->>k.col)::numeric - COALESCE(NULLIF(to_jsonb(v_sale)->>k.col, '')::numeric, 0)) > 0.009
    )
    OR (
      p_sale_patch ? 'payment_type'
      AND lower(btrim(COALESCE(p_sale_patch->>'payment_type', ''))) IS DISTINCT FROM lower(btrim(COALESCE(v_sale.payment_type, '')))
    )
  ) THEN
    RETURN jsonb_build_object(
      'ok', false,
      'code', 'signed_amounts',
      'message', 'O contrato desta venda está assinado. Valores, quantidade de parcelas, entrada e forma de pagamento só mudam por aditivo contratual. Nenhuma alteração foi salva.'
    );
  END IF;

  IF p_delete_ids IS NOT NULL AND p_updates IS NOT NULL AND jsonb_typeof(p_updates) = 'array' THEN
    SELECT COALESCE(array_agg((u.value->>'id')::uuid), ARRAY[]::uuid[])
      INTO v_update_ids
    FROM jsonb_array_elements(p_updates) u
    WHERE NULLIF(u.value->>'id', '') IS NOT NULL;
    IF v_update_ids && p_delete_ids THEN
      RAISE EXCEPTION 'A mesma parcela não pode ser atualizada e removida na mesma gravação. Nenhuma alteração foi salva.';
    END IF;
  END IF;

  v_classification_only :=
    COALESCE(array_length(p_delete_ids, 1), 0) = 0
    AND COALESCE(jsonb_array_length(CASE WHEN jsonb_typeof(p_inserts) = 'array' THEN p_inserts ELSE '[]'::jsonb END), 0) = 0
    AND jsonb_typeof(p_updates) = 'array'
    AND jsonb_array_length(p_updates) > 0
    AND (p_sale_patch IS NULL OR p_sale_patch = '{}'::jsonb)
    AND NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements(p_updates) u
      WHERE (u.value ?| ARRAY['amount', 'due_date', 'status', 'paid_at', 'paid_amount'])
         OR upper(btrim(COALESCE(u.value->>'schedule_group', ''))) NOT IN ('SIGNAL', 'LOT')
         OR NULLIF(u.value->>'id', '') IS NULL
    );

  IF v_classification_only THEN
    v_class := public.legacy_schedule_classification(p_sale_id);
    IF COALESCE(v_class->>'status', '') = 'ready' THEN
      IF EXISTS (
        SELECT 1
        FROM jsonb_array_elements(COALESCE(v_class->'assignments', '[]'::jsonb)) expected
        FULL OUTER JOIN jsonb_array_elements(p_updates) sent
          ON sent.value->>'id' = expected.value->>'id'
         AND upper(sent.value->>'schedule_group') = upper(expected.value->>'group')
        WHERE expected.value IS NULL OR sent.value IS NULL
      ) THEN
        RAISE EXCEPTION 'A identificação enviada não confere com as parcelas desta venda. Nada foi alterado.';
      END IF;
      v_classification_proven := true;
    ELSIF COALESCE(v_class->>'status', '') = 'none'
      AND NOT EXISTS (
        SELECT 1
        FROM jsonb_array_elements(p_updates) u
        LEFT JOIN public.finance_receipts fr
          ON fr.id = NULLIF(u.value->>'id', '')::uuid
         AND fr.sale_id = p_sale_id
        WHERE fr.id IS NULL
           OR upper(btrim(COALESCE(fr.schedule_group, ''))) IS DISTINCT FROM upper(btrim(COALESCE(u.value->>'schedule_group', '')))
      ) THEN
      v_replay := true;
    ELSE
      RAISE EXCEPTION '%', COALESCE(
        v_class->>'message',
        'As parcelas antigas não fecham com o valor do lote. Nada foi alterado. Confira se alguma parcela foi excluída ou se o valor da venda está diferente do cronograma.'
      );
    END IF;
  END IF;

  IF NOT v_classification_proven AND NOT v_replay AND EXISTS (
    SELECT 1
    FROM public.finance_receipts lot
    WHERE lot.sale_id = p_sale_id
      AND lot.schedule_group = 'LOT'
      AND lower(btrim(COALESCE(lot.status, ''))) NOT IN ('cancelado', 'canceled', 'cancelled', 'cancelada')
  ) AND (
    EXISTS (
      SELECT 1
      FROM public.finance_receipts fr
      WHERE fr.id = ANY(COALESCE(p_delete_ids, ARRAY[]::uuid[]))
        AND fr.sale_id = p_sale_id
        AND NULLIF(upper(btrim(COALESCE(fr.schedule_group, ''))), '') IS NULL
        AND lower(btrim(COALESCE(fr.status, ''))) NOT IN ('cancelado', 'canceled', 'cancelled', 'cancelada', 'pago', 'paid')
        AND fr.paid_at IS NULL
    ) OR EXISTS (
      SELECT 1
      FROM jsonb_array_elements(
        CASE WHEN jsonb_typeof(p_updates) = 'array' THEN p_updates ELSE '[]'::jsonb END
      ) u
      JOIN public.finance_receipts fr ON fr.id = NULLIF(u.value->>'id', '')::uuid
      WHERE fr.sale_id = p_sale_id
        AND NULLIF(upper(btrim(COALESCE(fr.schedule_group, ''))), '') IS NULL
        AND NULLIF(upper(btrim(COALESCE(u.value->>'schedule_group', ''))), '') IS NOT NULL
    )
  ) THEN
    RAISE EXCEPTION 'Há recebível sem grupo financeiro junto de parcelas de lote já identificadas. Nenhuma parcela sem grupo foi excluída. Nenhuma alteração foi salva.';
  END IF;

  IF p_delete_ids IS NOT NULL THEN
    FOREACH v_id IN ARRAY p_delete_ids LOOP
      SELECT sale_id INTO v_owner FROM public.finance_receipts WHERE id = v_id FOR UPDATE;
      IF FOUND AND v_owner IS DISTINCT FROM p_sale_id THEN
        RAISE EXCEPTION 'Parcela informada não pertence a esta venda.';
      END IF;
      IF NOT FOUND THEN
        v_missing_delete := v_missing_delete + 1;
      END IF;
    END LOOP;
  END IF;

  IF p_updates IS NOT NULL AND jsonb_typeof(p_updates) = 'array' THEN
    FOR v_item IN SELECT value FROM jsonb_array_elements(p_updates) LOOP
      v_id := NULLIF(v_item->>'id', '')::uuid;
      IF v_id IS NULL THEN
        RAISE EXCEPTION 'Parcela informada não existe nesta venda. Nenhuma alteração foi salva.';
      END IF;
      SELECT * INTO v_row FROM public.finance_receipts WHERE id = v_id FOR UPDATE;
      IF NOT FOUND THEN
        v_missing_update := v_missing_update + 1;
        CONTINUE;
      END IF;
      IF v_row.sale_id IS DISTINCT FROM p_sale_id THEN
        RAISE EXCEPTION 'Parcela informada não pertence a esta venda.';
      END IF;
      v_group := NULLIF(upper(btrim(COALESCE(v_item->>'schedule_group', ''))), '');
      IF v_group IS NOT NULL
         AND v_row.schedule_group IN ('SIGNAL', 'LOT')
         AND v_group IS DISTINCT FROM v_row.schedule_group THEN
        RAISE EXCEPTION 'Parcela de sinal e parcela de lote não podem trocar de grupo. Nenhuma alteração foi salva.';
      END IF;
      IF (v_item ? 'amount' AND abs(COALESCE((v_item->>'amount')::numeric, v_row.amount) - COALESCE(v_row.amount, 0)) > 0.009)
         OR (v_item ? 'due_date' AND NULLIF(v_item->>'due_date', '') IS NOT NULL
             AND (v_item->>'due_date') IS DISTINCT FROM to_char(v_row.due_date, 'YYYY-MM-DD'))
         OR (v_item ? 'schedule_group' AND NULLIF(v_item->>'schedule_group', '') IS DISTINCT FROM v_row.schedule_group)
         OR (v_item ? 'status' AND lower(btrim(COALESCE(v_item->>'status', ''))) IS DISTINCT FROM lower(btrim(COALESCE(v_row.status, ''))))
      THEN
        v_update_pending := v_update_pending + 1;
      END IF;
    END LOOP;
  END IF;

  IF p_inserts IS NOT NULL AND jsonb_typeof(p_inserts) = 'array' THEN
    v_insert_total := COALESCE(jsonb_array_length(p_inserts), 0);
    FOR v_item IN SELECT value FROM jsonb_array_elements(p_inserts) LOOP
      v_group := NULLIF(upper(btrim(COALESCE(v_item->>'schedule_group', ''))), '');
      v_number := (v_item->>'installment_number')::integer;
      IF EXISTS (
        SELECT 1 FROM public.finance_receipts fr
        WHERE fr.sale_id = p_sale_id
          AND fr.installment_number = v_number
          AND COALESCE(fr.schedule_group, '') = COALESCE(v_group, '')
          AND lower(btrim(COALESCE(fr.status, ''))) NOT IN ('cancelado', 'canceled', 'cancelled', 'cancelada')
          AND abs(COALESCE(fr.amount, 0) - COALESCE((v_item->>'amount')::numeric, 0)) <= 0.009
          AND to_char(fr.due_date, 'YYYY-MM-DD') IS NOT DISTINCT FROM left(COALESCE(v_item->>'due_date', ''), 10)
      ) THEN
        v_insert_already := v_insert_already + 1;
      END IF;
    END LOOP;
  END IF;

  IF v_missing_delete > 0 OR v_missing_update > 0 THEN
    IF v_missing_update = 0 AND v_update_pending = 0 AND v_insert_already = v_insert_total THEN
      v_replay := true;
    ELSE
      RAISE EXCEPTION 'Parcela informada não existe nesta venda. Nenhuma alteração foi salva.';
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

  IF NOT v_replay AND p_delete_ids IS NOT NULL THEN
    FOREACH v_id IN ARRAY p_delete_ids LOOP
      SELECT * INTO v_row FROM public.finance_receipts WHERE id = v_id FOR UPDATE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'Parcela informada não existe nesta venda. Nenhuma alteração foi salva.';
      END IF;
      IF v_row.sale_id IS DISTINCT FROM p_sale_id THEN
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

  IF NOT v_replay AND p_updates IS NOT NULL AND jsonb_typeof(p_updates) = 'array' THEN
    FOR v_item IN SELECT value FROM jsonb_array_elements(p_updates) LOOP
      v_id := (v_item->>'id')::uuid;
      SELECT * INTO v_row FROM public.finance_receipts WHERE id = v_id FOR UPDATE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'Parcela informada não existe nesta venda. Nenhuma alteração foi salva.';
      END IF;
      IF v_row.sale_id IS DISTINCT FROM p_sale_id THEN
        RAISE EXCEPTION 'Parcela informada não pertence a esta venda.';
      END IF;
      v_group := NULLIF(upper(btrim(COALESCE(v_item->>'schedule_group', ''))), '');
      IF v_group IS NOT NULL
         AND v_row.schedule_group IN ('SIGNAL', 'LOT')
         AND v_group IS DISTINCT FROM v_row.schedule_group THEN
        RAISE EXCEPTION 'Parcela de sinal e parcela de lote não podem trocar de grupo. Nenhuma alteração foi salva.';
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

  IF NOT v_replay AND p_inserts IS NOT NULL AND jsonb_typeof(p_inserts) = 'array' THEN
    FOR v_item IN SELECT value FROM jsonb_array_elements(p_inserts) LOOP
      v_group := NULLIF(upper(btrim(COALESCE(v_item->>'schedule_group', ''))), '');
      v_number := (v_item->>'installment_number')::integer;
      IF v_group IS NOT NULL AND v_group NOT IN ('SIGNAL', 'LOT') THEN
        RAISE EXCEPTION 'Grupo de parcela inválido.';
      END IF;
      IF v_group IS NULL AND EXISTS (
        SELECT 1 FROM public.finance_receipts fr
        WHERE fr.sale_id = p_sale_id
          AND fr.installment_number = v_number
          AND lower(btrim(COALESCE(fr.status, ''))) NOT IN ('cancelado', 'canceled', 'cancelled', 'cancelada')
      ) THEN
        RAISE EXCEPTION 'Há parcela antiga sem grupo financeiro com o mesmo número de uma parcela de sinal ou de lote. Nenhuma alteração foi salva. Classifique as parcelas do lote antes de separar o sinal.';
      END IF;
      IF v_group IS NOT NULL AND EXISTS (
        SELECT 1 FROM public.finance_receipts fr
        WHERE fr.sale_id = p_sale_id
          AND fr.installment_number = v_number
          AND fr.schedule_group IS NULL
          AND lower(btrim(COALESCE(fr.status, ''))) NOT IN ('cancelado', 'canceled', 'cancelled', 'cancelada')
      ) THEN
        RAISE EXCEPTION 'Há parcela antiga sem grupo financeiro com o mesmo número de uma parcela de sinal ou de lote. Nenhuma alteração foi salva. Classifique as parcelas do lote antes de separar o sinal.';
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
      CASE
        WHEN v_classification_proven OR (v_classification_only AND v_replay) THEN
          'Identificação das parcelas antigas. Somente o grupo foi gravado. Valores, vencimentos, pagamentos e cobranças preservados.'
        ELSE
          'Edição financeira da venda gravada em uma transação.'
      END
      || ' atualizacoes=' || COALESCE(jsonb_array_length(p_updates), 0)::text
      || ' exclusoes=' || COALESCE(array_length(p_delete_ids, 1), 0)::text
      || ' inclusoes=' || COALESCE(jsonb_array_length(p_inserts), 0)::text
      || ' touches_due=' || v_touches_due::text
      || ' reexecucao=' || v_replay::text,
      4000
    )
  );

  RETURN jsonb_build_object(
    'ok', true,
    'replayed', v_replay,
    'message', CASE
      WHEN v_classification_proven OR (v_classification_only AND v_replay) THEN
        'Parcelas antigas identificadas. Valores, vencimentos, pagamentos e boletos permanecem. O contrato não foi regenerado. Salve novamente para corrigir o sinal ou o parcelamento.'
      ELSE
        'Venda e parcelas gravadas.'
    END
  );
EXCEPTION
  WHEN OTHERS THEN
    RAISE;
END;
$$;

REVOKE ALL ON FUNCTION public.apply_sale_edit_finance(uuid, jsonb, jsonb, uuid[], jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.apply_sale_edit_finance(uuid, jsonb, jsonb, uuid[], jsonb) TO authenticated, service_role;

COMMENT ON FUNCTION public.apply_sale_edit_finance(uuid, jsonb, jsonb, uuid[], jsonb) IS
  'Grava edição financeira por id da parcela. Distingue SIGNAL e LOT, rejeita id de outra venda ou id inexistente e só reexecuta quando o estado já está gravado. Vencimentos exigem contrato não assinado e ausência de cobrança/reserva. Contrato assinado não aceita mudança de valores, parcelas ou forma de pagamento.';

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
  -- alinhada a sales.signal_paid_at_sale. Fora do sinal separado, sem esse campo,
  -- vale a entrada contratual (sales.down_payment). Qualquer outro pagamento ou ambiguidade bloqueia.
  v_separate := upper(trim(COALESCE(v_sale.signal_schedule_mode, ''))) = 'SEPARATE';
  v_expected_paid := COALESCE(v_sale.signal_paid_at_sale, 0);
  IF NOT v_separate AND v_expected_paid <= 0.009 THEN
    v_expected_paid := COALESCE(v_sale.down_payment, 0);
  END IF;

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
  'Atualiza somente vencimentos elegíveis; preserva SIGNAL#0/entrada inicial pago inequívoco (signal_paid_at_sale ou, fora do sinal separado, down_payment); bloqueia demais pagamentos/cobranças; marca needs_regenerar. service_role only.';

REVOKE ALL ON FUNCTION public.apply_sale_due_date_edit(uuid, uuid, uuid, jsonb, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_sale_due_date_edit(uuid, uuid, uuid, jsonb, jsonb) TO service_role;

COMMIT;

NOTIFY pgrst, 'reload schema';
