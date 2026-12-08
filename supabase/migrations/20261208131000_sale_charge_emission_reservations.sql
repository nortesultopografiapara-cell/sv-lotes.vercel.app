-- Reservas persistidas de emissão bancária (Inter / Asaas complementar / genérico).
-- Impedem edição de vencimentos enquanto a operação HTTP externa não concluir ou falhar de forma segura.
-- C6 continua em c6_bolepix_reservations; Asaas attempts em company_asaas_charge_attempts.
-- Não aplicar em Production sem autorização.

CREATE TABLE IF NOT EXISTS public.sale_charge_emission_reservations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  sale_id uuid NOT NULL,
  finance_receipt_id uuid NOT NULL,
  provider text NOT NULL,
  status text NOT NULL DEFAULT 'RESERVED'
    CHECK (status IN ('RESERVED', 'PROCESSING', 'SUCCEEDED', 'FAILED', 'CANCELLED')),
  owner_token text NOT NULL,
  lease_until timestamptz NOT NULL,
  last_error text NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_sale_charge_emission_open
  ON public.sale_charge_emission_reservations (company_id, finance_receipt_id, provider)
  WHERE status IN ('RESERVED', 'PROCESSING');

CREATE INDEX IF NOT EXISTS idx_sale_charge_emission_sale
  ON public.sale_charge_emission_reservations (sale_id, status);

CREATE INDEX IF NOT EXISTS idx_sale_charge_emission_lease
  ON public.sale_charge_emission_reservations (lease_until)
  WHERE status IN ('RESERVED', 'PROCESSING');

ALTER TABLE public.sale_charge_emission_reservations ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS sale_charge_emission_reservations_deny_all
  ON public.sale_charge_emission_reservations;
CREATE POLICY sale_charge_emission_reservations_deny_all
  ON public.sale_charge_emission_reservations
  FOR ALL
  USING (false)
  WITH CHECK (false);

REVOKE ALL ON TABLE public.sale_charge_emission_reservations FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.sale_charge_emission_reservations TO service_role;

COMMENT ON TABLE public.sale_charge_emission_reservations IS
  'Reserva persistida antes de HTTP de emissão. Bloqueia edição de vencimentos até SUCCEEDED/FAILED/CANCELLED.';

-- Bloqueio compartilhado: cobranças, jobs, tentativas Asaas, C6 e reservas genéricas.
CREATE OR REPLACE FUNCTION public.sale_finance_charge_activity_block_reason(p_sale_id uuid)
RETURNS text
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_open integer := 0;
BEGIN
  IF p_sale_id IS NULL THEN
    RETURN 'sale_id obrigatório.';
  END IF;

  IF to_regclass('public.bank_charges') IS NOT NULL THEN
    SELECT count(*)::integer INTO v_open
    FROM public.bank_charges bc
    WHERE bc.finance_receipt_id IN (SELECT id FROM public.finance_receipts WHERE sale_id = p_sale_id)
      AND upper(COALESCE(nullif(btrim(bc.status), ''), 'OPEN')) NOT IN (
        'CANCELLED', 'CANCELED', 'CANCELADO', 'DELETED', 'VOID', 'ANULADO'
      );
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

  IF to_regclass('public.company_asaas_charge_attempts') IS NOT NULL
     AND EXISTS (
       SELECT 1 FROM public.company_asaas_charge_attempts a
       WHERE a.sale_id = p_sale_id
         AND lower(COALESCE(a.status, '')) IN ('reserved', 'unknown')
     ) THEN
    RETURN 'Há emissão Asaas em andamento (reserva/unknown) para esta venda.';
  END IF;

  IF to_regclass('public.c6_bolepix_reservations') IS NOT NULL
     AND EXISTS (
       SELECT 1 FROM public.c6_bolepix_reservations r
       WHERE r.finance_receipt_id IN (SELECT id FROM public.finance_receipts WHERE sale_id = p_sale_id)
         AND upper(COALESCE(r.status, '')) IN (
           'RESERVED', 'PROCESSING', 'UNKNOWN', 'PENDING', 'IN_FLIGHT', 'OPEN'
         )
     ) THEN
    RETURN 'Há reserva Bolepix C6 em andamento para esta venda.';
  END IF;

  IF to_regclass('public.sale_charge_emission_reservations') IS NOT NULL
     AND EXISTS (
       SELECT 1 FROM public.sale_charge_emission_reservations r
       WHERE r.sale_id = p_sale_id
         AND r.status IN ('RESERVED', 'PROCESSING')
     ) THEN
    RETURN 'Há reserva de emissão bancária em andamento para esta venda.';
  END IF;

  IF to_regclass('public.charge_emission_jobs') IS NOT NULL
     AND EXISTS (
       SELECT 1 FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'charge_emission_jobs' AND column_name = 'sale_id'
     )
     AND EXISTS (
       SELECT 1 FROM public.charge_emission_jobs j
       WHERE j.sale_id = p_sale_id
         AND upper(COALESCE(j.status, '')) NOT IN (
           'CANCELLED', 'CANCELED', 'CANCELADO', 'DONE', 'COMPLETED', 'FAILED', 'SUCCESS'
         )
     ) THEN
    RETURN 'Há job de emissão bancária em andamento para esta venda.';
  END IF;

  IF to_regclass('public.bank_charge_jobs') IS NOT NULL
     AND EXISTS (
       SELECT 1 FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'bank_charge_jobs' AND column_name = 'sale_id'
     )
     AND EXISTS (
       SELECT 1 FROM public.bank_charge_jobs j
       WHERE j.sale_id = p_sale_id
         AND upper(COALESCE(j.status, '')) NOT IN (
           'CANCELLED', 'CANCELED', 'CANCELADO', 'DONE', 'COMPLETED', 'FAILED', 'SUCCESS'
         )
     ) THEN
    RETURN 'Há job bancário em andamento para esta venda.';
  END IF;

  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.sale_finance_charge_activity_block_reason(uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sale_finance_charge_activity_block_reason(uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.reserve_sale_charge_emission(
  p_company_id uuid,
  p_sale_id uuid,
  p_finance_receipt_id uuid,
  p_provider text,
  p_owner_token text,
  p_lease_ms integer DEFAULT 120000
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_provider text := upper(trim(COALESCE(p_provider, '')));
  v_lease timestamptz;
  v_existing public.sale_charge_emission_reservations%ROWTYPE;
  v_receipt public.finance_receipts%ROWTYPE;
BEGIN
  IF p_company_id IS NULL OR p_sale_id IS NULL OR p_finance_receipt_id IS NULL
     OR nullif(btrim(p_owner_token), '') IS NULL OR v_provider = '' THEN
    RETURN jsonb_build_object('ok', false, 'code', 'invalid', 'message', 'Parâmetros de reserva inválidos.');
  END IF;

  IF to_regclass('public.acquire_sale_bank_finance_lock') IS NOT NULL THEN
    PERFORM public.acquire_sale_bank_finance_lock(p_sale_id);
  ELSE
    PERFORM pg_advisory_xact_lock(hashtext('sale-bank-and-finance:' || p_sale_id::text));
  END IF;

  SELECT * INTO v_receipt
  FROM public.finance_receipts
  WHERE id = p_finance_receipt_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'not_found', 'message', 'Parcela não encontrada.');
  END IF;
  IF v_receipt.sale_id IS DISTINCT FROM p_sale_id THEN
    RETURN jsonb_build_object('ok', false, 'code', 'mismatch', 'message', 'Parcela não pertence à venda.');
  END IF;
  IF COALESCE(v_receipt.company_id, v_receipt.tenant_id) IS DISTINCT FROM p_company_id THEN
    RETURN jsonb_build_object('ok', false, 'code', 'tenant_mismatch', 'message', 'Parcela de outra empresa.');
  END IF;

  -- Expira reservas stale do mesmo recibo/provedor.
  UPDATE public.sale_charge_emission_reservations
  SET status = 'CANCELLED', updated_at = now(), last_error = 'lease expirado'
  WHERE company_id = p_company_id
    AND finance_receipt_id = p_finance_receipt_id
    AND provider = v_provider
    AND status IN ('RESERVED', 'PROCESSING')
    AND lease_until < now();

  SELECT * INTO v_existing
  FROM public.sale_charge_emission_reservations
  WHERE company_id = p_company_id
    AND finance_receipt_id = p_finance_receipt_id
    AND provider = v_provider
    AND status IN ('RESERVED', 'PROCESSING')
  LIMIT 1
  FOR UPDATE;

  IF FOUND THEN
    IF v_existing.owner_token = p_owner_token THEN
      v_lease := now() + make_interval(secs => GREATEST(COALESCE(p_lease_ms, 120000), 5000) / 1000.0);
      UPDATE public.sale_charge_emission_reservations
      SET lease_until = v_lease, updated_at = now(), status = 'PROCESSING'
      WHERE id = v_existing.id;
      RETURN jsonb_build_object('ok', true, 'reused', true, 'reservationId', v_existing.id);
    END IF;
    RETURN jsonb_build_object(
      'ok', false,
      'code', 'in_flight',
      'message', 'Emissão já reservada para esta parcela.'
    );
  END IF;

  v_lease := now() + make_interval(secs => GREATEST(COALESCE(p_lease_ms, 120000), 5000) / 1000.0);
  INSERT INTO public.sale_charge_emission_reservations (
    company_id, sale_id, finance_receipt_id, provider, status, owner_token, lease_until
  ) VALUES (
    p_company_id, p_sale_id, p_finance_receipt_id, v_provider, 'PROCESSING', p_owner_token, v_lease
  )
  RETURNING * INTO v_existing;

  RETURN jsonb_build_object('ok', true, 'reused', false, 'reservationId', v_existing.id);
EXCEPTION
  WHEN unique_violation THEN
    RETURN jsonb_build_object(
      'ok', false,
      'code', 'in_flight',
      'message', 'Emissão já reservada para esta parcela.'
    );
END;
$$;

CREATE OR REPLACE FUNCTION public.complete_sale_charge_emission(
  p_reservation_id uuid,
  p_owner_token text,
  p_success boolean,
  p_error text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_row public.sale_charge_emission_reservations%ROWTYPE;
BEGIN
  IF p_reservation_id IS NULL OR nullif(btrim(p_owner_token), '') IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'invalid');
  END IF;

  SELECT * INTO v_row
  FROM public.sale_charge_emission_reservations
  WHERE id = p_reservation_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'not_found');
  END IF;
  IF v_row.owner_token IS DISTINCT FROM p_owner_token THEN
    RETURN jsonb_build_object('ok', false, 'code', 'owner_mismatch');
  END IF;

  UPDATE public.sale_charge_emission_reservations
  SET
    status = CASE WHEN p_success THEN 'SUCCEEDED' ELSE 'FAILED' END,
    last_error = CASE WHEN p_success THEN NULL ELSE left(COALESCE(p_error, 'falha'), 2000) END,
    updated_at = now()
  WHERE id = p_reservation_id;

  RETURN jsonb_build_object('ok', true);
END;
$$;

REVOKE ALL ON FUNCTION public.reserve_sale_charge_emission(uuid, uuid, uuid, text, text, integer)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.complete_sale_charge_emission(uuid, text, boolean, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reserve_sale_charge_emission(uuid, uuid, uuid, text, text, integer)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.complete_sale_charge_emission(uuid, text, boolean, text)
  TO service_role;

NOTIFY pgrst, 'reload schema';
