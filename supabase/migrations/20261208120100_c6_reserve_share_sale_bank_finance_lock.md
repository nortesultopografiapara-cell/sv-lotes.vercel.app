# Follow-up (não é migration executável)

Objetivo: fazer `reserve_c6_bolepix` adquirir `acquire_sale_bank_finance_lock(sale_id)` **na mesma transação** da reserva.

`pg_advisory_xact_lock` só vale dentro da transação da função SQL. Chamada isolada via PostgREST a partir do TypeScript **não** protege a emissão.

## Patch mínimo proposto (aplicar só com autorização)

No corpo de `public.reserve_c6_bolepix`, após validar o recebível e antes do INSERT da reserva:

```sql
SELECT fr.sale_id INTO v_sale_id
FROM public.finance_receipts fr
WHERE fr.id = p_finance_receipt_id;

IF v_sale_id IS NOT NULL THEN
  PERFORM public.acquire_sale_bank_finance_lock(v_sale_id);
END IF;
```

Dependência: `20261208120000_apply_sale_due_date_edit.sql` já aplicada.

## Demais emissores

- Inter / Asaas em TypeScript puro: garantir SELECT `finance_receipts ... FOR UPDATE` via RPC wrapper futura, ou bloquear due-date por charge checks (já na RPC due-date).
- Cancelamento / pagamento: já conflitam com checks paid/charges da RPC due-date.

Não aplicar automaticamente neste hotfix sem revisão do corpo completo de `reserve_c6_bolepix`.
