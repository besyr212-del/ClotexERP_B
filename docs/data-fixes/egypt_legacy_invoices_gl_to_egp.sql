-- (مقترح — غير معتمد بعد) إعادة تسجيل قيود فواتير مصر المستوردة بالجنيه بدل مكافئ الدولار (÷55)
-- المنطق المعتمد من المالك: الفواتير والقيود والذمم بالجنيه؛ الدولار عرض اختياري فقط.
-- معاينة:  psql -v commit=0 -f egypt_legacy_invoices_gl_to_egp.sql   (تنتهي بـ ROLLBACK)
-- لا يُنفَّذ (commit=1) إلا بعد: نسخة احتياطية + معاينة على الإنتاج + موافقة المالك الصريحة، وبعد تنفيذ سكربت وليد شعبان.
\set ON_ERROR_STOP on
\if :{?commit} \else \set commit 0 \endif
begin;
\echo == BEFORE (1120/4001 by currency)
select a.code, jl.currency_code, count(*) n, sum(jl.debit)::numeric(18,2) dr, sum(jl.credit)::numeric(18,2) cr from journal_lines jl join gl_accounts a on a.id=jl.gl_account_id where jl.company_id='523a8dde-e656-48fd-b968-7e8e7c5d7015' and a.code in ('1120','4001') group by 1,2 order by 1,2;

create temp table _l_inv as
  select si.id, si.total_amount, je.id entry_id from sales_invoices si
  join journal_entries je on je.company_id=si.company_id and je.source_type='SALES_INVOICE' and je.source_id=si.id
  where si.company_id='523a8dde-e656-48fd-b968-7e8e7c5d7015' and si.currency_code='EGP' and si.usd_converted and si.document_status='CONFIRMED'
    and si.notes like 'مستورد من كشف حساب قديم%';
do $$ begin
  if exists (select 1 from _l_inv l join journal_lines jl on jl.entry_id=l.entry_id group by l.entry_id having count(*)<>2) then raise exception 'entry with more than 2 lines (COGS?) — stop'; end if;
  if exists (select 1 from _l_inv l join journal_lines jl on jl.entry_id=l.entry_id where jl.currency_code<>'USD') then raise exception 'non-USD line in scope'; end if;
  if exists (select 1 from _l_inv l join journal_lines jl on jl.entry_id=l.entry_id where abs(greatest(jl.debit,jl.credit)-round(l.total_amount/55,2))>0.011) then raise exception 'GL amount is not total/55'; end if;
end $$;
select count(*) invoices_in_scope, sum(total_amount)::numeric(18,2) egp_total from _l_inv;

insert into audit_logs (company_id, user_id, action, entity_type, entity_id, details)
select '523a8dde-e656-48fd-b968-7e8e7c5d7015', null, 'DATA_FIX_GL_REDENOMINATE_TO_EGP', 'COMPANY', '523a8dde-e656-48fd-b968-7e8e7c5d7015',
 jsonb_build_object('reason','قيود فواتير مصر المستوردة سُجّلت بمكافئ الدولار (÷55) بدل الجنيه — قرار المالك: التسجيل بالجنيه والدولار للعرض فقط',
   'invoices', count(*), 'egpTotal', sum(total_amount), 'glUsdBefore', (select sum(jl.debit) from _l_inv l2 join journal_lines jl on jl.entry_id=l2.entry_id and jl.debit>0)) from _l_inv;

-- قيود الفواتير: المبلغ = إجمالي الفاتورة بالجنيه والعملة EGP (نفس القيد ونفس المصدر؛ لا قيود جديدة)
update journal_lines jl set debit = case when jl.debit>0 then l.total_amount else 0 end,
                            credit = case when jl.credit>0 then l.total_amount else 0 end,
                            currency_code='EGP'
from _l_inv l where jl.entry_id=l.entry_id;
-- رأس الفاتورة وبنودها: إزالة مكافئ الدولار المخزَّن (صيغة الفاتورة غير المحوّلة)
update sales_invoices set exchange_rate_to_usd=1, usd_converted=false, subtotal_usd=0, discount_total_usd=0, tax_total_usd=0, total_amount_usd=0, paid_amount_usd=0, remaining_amount_usd=0 where id in (select id from _l_inv);
update sales_invoice_lines set unit_price_usd=0, line_discount_usd=0, line_tax_usd=0, line_total_usd=0 where invoice_id in (select id from _l_inv);

\echo == AFTER
select a.code, jl.currency_code, count(*) n, sum(jl.debit)::numeric(18,2) dr, sum(jl.credit)::numeric(18,2) cr from journal_lines jl join gl_accounts a on a.id=jl.gl_account_id where jl.company_id='523a8dde-e656-48fd-b968-7e8e7c5d7015' and a.code in ('1120','4001') group by 1,2 order by 1,2;
do $$ begin
  if exists (select 1 from journal_entries je join journal_lines jl on jl.entry_id=je.id where je.id in (select entry_id from _l_inv) group by je.id having sum(jl.debit)<>sum(jl.credit)) then raise exception 'unbalanced entry'; end if;
  if exists (select 1 from sales_invoices where id in (select id from _l_inv) and total_amount<>(select total_amount from _l_inv where id=sales_invoices.id)) then raise exception 'invoice changed'; end if;
end $$;
\if :commit
  \echo COMMIT
  commit;
\else
  \echo ROLLBACK (preview only)
  rollback;
\endif
