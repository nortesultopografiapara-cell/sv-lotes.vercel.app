-- Alinha reserva C6 ao lock compartilhado sale-bank-and-finance na mesma transação de INSERT.
-- A proteção cross-request permanece na linha persistida c6_bolepix_reservations.
-- Não reescreve reserve_c6_bolepix. Não aplicar em Production sem autorização.

CREATE OR REPLACE FUNCTION public.trg_c6_bolepix_reservation_acquire_sale_lock()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_sale_id uuid;
BEGIN
  SELECT fr.sale_id INTO v_sale_id
  FROM public.finance_receipts fr
  WHERE fr.id = NEW.finance_receipt_id;

  IF v_sale_id IS NOT NULL
     AND to_regprocedure('public.acquire_sale_bank_finance_lock(uuid)') IS NOT NULL THEN
    PERFORM public.acquire_sale_bank_finance_lock(v_sale_id);
  END IF;

  RETURN NEW;
END;
$$;

DO $$
BEGIN
  IF to_regclass('public.c6_bolepix_reservations') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS trg_c6_bolepix_reservation_acquire_sale_lock
      ON public.c6_bolepix_reservations;
    CREATE TRIGGER trg_c6_bolepix_reservation_acquire_sale_lock
      BEFORE INSERT ON public.c6_bolepix_reservations
      FOR EACH ROW
      EXECUTE PROCEDURE public.trg_c6_bolepix_reservation_acquire_sale_lock();
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.trg_c6_bolepix_reservation_acquire_sale_lock()
  FROM PUBLIC, anon, authenticated;

NOTIFY pgrst, 'reload schema';
