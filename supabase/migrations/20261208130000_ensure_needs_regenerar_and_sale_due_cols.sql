-- Garante colunas usadas pelo hotfix de vencimentos / regeneração documental.
-- Idempotente. Compatível com Production (onde needs_regenerar e algumas datas de sales faltam).
-- Não aplicar em Production sem autorização.

ALTER TABLE public.contracts
  ADD COLUMN IF NOT EXISTS needs_regenerar boolean NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS idx_contracts_needs_regenerar
  ON public.contracts(sale_id)
  WHERE needs_regenerar = true;

ALTER TABLE public.sales
  ADD COLUMN IF NOT EXISTS first_installment_due_date date;

ALTER TABLE public.sales
  ADD COLUMN IF NOT EXISTS down_payment_due_date date;

ALTER TABLE public.sales
  ADD COLUMN IF NOT EXISTS signal_first_due_date date;

COMMENT ON COLUMN public.contracts.needs_regenerar IS
  'true = contrato corrente desatualizado após edição financeira; bloquear assinatura até regenerar.';
