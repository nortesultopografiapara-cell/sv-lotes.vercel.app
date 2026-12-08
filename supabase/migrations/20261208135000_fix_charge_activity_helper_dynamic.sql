-- Corrige sale_finance_charge_activity_block_reason: tabelas opcionais via EXECUTE
-- (Postgres planeja EXISTS estático mesmo com to_regclass IS NOT NULL).
-- Develop: company_asaas_charge_attempts / c6_bolepix_reservations podem não existir.

CREATE OR REPLACE FUNCTION public.sale_finance_charge_activity_block_reason(p_sale_id uuid)
RETURNS text
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_open integer := 0;
  v_hit boolean := false;
BEGIN
  IF p_sale_id IS NULL THEN
    RETURN 'sale_id obrigatório.';
  END IF;

  IF to_regclass('public.bank_charges') IS NOT NULL THEN
    EXECUTE $q$
      SELECT count(*)::integer
      FROM public.bank_charges bc
      WHERE bc.finance_receipt_id IN (SELECT id FROM public.finance_receipts WHERE sale_id = $1)
        AND upper(COALESCE(nullif(btrim(bc.status), ''), 'OPEN')) NOT IN (
          'CANCELLED', 'CANCELED', 'CANCELADO', 'DELETED', 'VOID', 'ANULADO'
        )
    $q$ INTO v_open USING p_sale_id;
    IF v_open > 0 THEN
      RETURN 'Existem cobranças bancárias vinculadas a esta venda.';
    END IF;
  END IF;

  IF to_regclass('public.company_asaas_charges') IS NOT NULL THEN
    v_open := 0;
    IF EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'company_asaas_charges' AND column_name = 'sale_id'
    ) THEN
      EXECUTE $q$
        SELECT count(*)::integer FROM public.company_asaas_charges ac
        WHERE ac.sale_id = $1
          AND upper(COALESCE(nullif(btrim(ac.status), ''), 'OPEN')) NOT IN (
            'CANCELLED', 'CANCELED', 'CANCELADO', 'DELETED', 'VOID', 'ANULADO'
          )
      $q$ INTO v_open USING p_sale_id;
    ELSIF EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'company_asaas_charges' AND column_name = 'installment_id'
    ) THEN
      EXECUTE $q$
        SELECT count(*)::integer FROM public.company_asaas_charges ac
        WHERE ac.installment_id IN (SELECT id FROM public.finance_receipts WHERE sale_id = $1)
          AND upper(COALESCE(nullif(btrim(ac.status), ''), 'OPEN')) NOT IN (
            'CANCELLED', 'CANCELED', 'CANCELADO', 'DELETED', 'VOID', 'ANULADO'
          )
      $q$ INTO v_open USING p_sale_id;
    END IF;
    IF v_open > 0 THEN
      RETURN 'Existem cobranças Asaas vinculadas a esta venda.';
    END IF;
  END IF;

  IF to_regclass('public.company_asaas_charge_attempts') IS NOT NULL THEN
    EXECUTE $q$
      SELECT EXISTS (
        SELECT 1 FROM public.company_asaas_charge_attempts a
        WHERE a.sale_id = $1
          AND lower(COALESCE(a.status, '')) IN ('reserved', 'unknown')
      )
    $q$ INTO v_hit USING p_sale_id;
    IF v_hit THEN
      RETURN 'Há emissão Asaas em andamento (reserva/unknown) para esta venda.';
    END IF;
  END IF;

  IF to_regclass('public.c6_bolepix_reservations') IS NOT NULL THEN
    EXECUTE $q$
      SELECT EXISTS (
        SELECT 1 FROM public.c6_bolepix_reservations r
        WHERE r.finance_receipt_id IN (SELECT id FROM public.finance_receipts WHERE sale_id = $1)
          AND upper(COALESCE(r.status, '')) IN (
            'RESERVED', 'PROCESSING', 'UNKNOWN', 'PENDING', 'IN_FLIGHT', 'OPEN'
          )
      )
    $q$ INTO v_hit USING p_sale_id;
    IF v_hit THEN
      RETURN 'Há reserva Bolepix C6 em andamento para esta venda.';
    END IF;
  END IF;

  IF to_regclass('public.sale_charge_emission_reservations') IS NOT NULL THEN
    EXECUTE $q$
      SELECT EXISTS (
        SELECT 1 FROM public.sale_charge_emission_reservations r
        WHERE r.sale_id = $1
          AND r.status IN ('RESERVED', 'PROCESSING')
      )
    $q$ INTO v_hit USING p_sale_id;
    IF v_hit THEN
      RETURN 'Há reserva de emissão bancária em andamento para esta venda.';
    END IF;
  END IF;

  IF to_regclass('public.charge_emission_jobs') IS NOT NULL
     AND EXISTS (
       SELECT 1 FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'charge_emission_jobs' AND column_name = 'sale_id'
     ) THEN
    EXECUTE $q$
      SELECT EXISTS (
        SELECT 1 FROM public.charge_emission_jobs j
        WHERE j.sale_id = $1
          AND upper(COALESCE(j.status, '')) NOT IN (
            'CANCELLED', 'CANCELED', 'CANCELADO', 'DONE', 'COMPLETED', 'FAILED', 'SUCCESS'
          )
      )
    $q$ INTO v_hit USING p_sale_id;
    IF v_hit THEN
      RETURN 'Há job de emissão bancária em andamento para esta venda.';
    END IF;
  END IF;

  IF to_regclass('public.bank_charge_jobs') IS NOT NULL
     AND EXISTS (
       SELECT 1 FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'bank_charge_jobs' AND column_name = 'sale_id'
     ) THEN
    EXECUTE $q$
      SELECT EXISTS (
        SELECT 1 FROM public.bank_charge_jobs j
        WHERE j.sale_id = $1
          AND upper(COALESCE(j.status, '')) NOT IN (
            'CANCELLED', 'CANCELED', 'CANCELADO', 'DONE', 'COMPLETED', 'FAILED', 'SUCCESS'
          )
      )
    $q$ INTO v_hit USING p_sale_id;
    IF v_hit THEN
      RETURN 'Há job bancário em andamento para esta venda.';
    END IF;
  END IF;

  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.sale_finance_charge_activity_block_reason(uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sale_finance_charge_activity_block_reason(uuid) TO service_role;

NOTIFY pgrst, 'reload schema';
