-- تصحيح عملة كشف «وليد شعبان» (فرع مصر): USD → EGP بنفس القيم الرقمية (بلا تحويل سعر صرف على المبالغ)
-- الاستخدام: psql -v commit=0 -f egypt_walid_usd_to_egp.sql   (معاينة: تنتهي بـ ROLLBACK)
--            psql -v commit=1 -f egypt_walid_usd_to_egp.sql   (تنفيذ فعلي — بعد النسخة الاحتياطية وموافقة المالك فقط)
\set ON_ERROR_STOP on
\if :{?commit} \else \set commit 0 \endif
begin;
\echo == BEFORE
select 'invoices' k, count(*) n, sum(total_amount) amt, string_agg(distinct currency_code,',') ccy from sales_invoices where customer_id='5c1e8c5b-31f1-41a1-a802-1e614baf4e0d' and company_id='523a8dde-e656-48fd-b968-7e8e7c5d7015' and document_status='CONFIRMED';
select jl.currency_code, count(*) n, sum(jl.debit-jl.credit) bal from journal_lines jl where jl.company_id='523a8dde-e656-48fd-b968-7e8e7c5d7015' and jl.party_type='CUSTOMER' and jl.party_id='5c1e8c5b-31f1-41a1-a802-1e614baf4e0d' group by 1;

create temp table _w_inv as select id from sales_invoices where company_id='523a8dde-e656-48fd-b968-7e8e7c5d7015' and customer_id='5c1e8c5b-31f1-41a1-a802-1e614baf4e0d' and currency_code='USD' and notes like 'مستورد من كشف حساب قديم%' and document_status='CONFIRMED';
create temp table _w_je as select distinct je.id from journal_entries je join journal_lines jl on jl.entry_id=je.id where je.company_id='523a8dde-e656-48fd-b968-7e8e7c5d7015' and jl.party_type='CUSTOMER' and jl.party_id='5c1e8c5b-31f1-41a1-a802-1e614baf4e0d' and jl.currency_code='USD';
do $$ begin
  if (select count(*) from _w_inv)<>18 then raise exception 'expected 18 invoices, got %', (select count(*) from _w_inv); end if;
  if (select count(*) from _w_je)<>32 then raise exception 'expected 32 entries (18 inv+13 manual+1 opening), got %', (select count(*) from _w_je); end if;
  if exists (select 1 from journal_lines jl join _w_je j on j.id=jl.entry_id where jl.currency_code<>'USD') then raise exception 'entry has non-USD line'; end if;
end $$;

-- 1) رأس الفاتورة: العملة EGP، والمبالغ الرقمية كما هي، ومكافئ الدولار بسعر 55 (كسائر فواتير مصر المستوردة)
update sales_invoices set currency_code='EGP', exchange_rate_to_usd=55, usd_converted=true,
  subtotal_usd=round(subtotal/55,2), discount_total_usd=round(discount_total/55,2), tax_total_usd=round(tax_total/55,2),
  total_amount_usd=round(total_amount/55,2), paid_amount_usd=round(paid_amount/55,2), remaining_amount_usd=round(remaining_amount/55,2)
where id in (select id from _w_inv);
-- 2) بنود الفاتورة (مكافئ الدولار فقط؛ unit_price/line_total كما هي)
update sales_invoice_lines set unit_price_usd=round(unit_price/55,4), line_discount_usd=round(line_discount/55,2), line_tax_usd=round(line_tax/55,2), line_total_usd=round(line_total/55,2)
where invoice_id in (select id from _w_inv);
-- 3) سطور القيود (فواتير + قيود يدوية + افتتاحي): تغيير رمز العملة فقط
update journal_lines set currency_code='EGP' where entry_id in (select id from _w_je) and currency_code='USD';

\echo == AFTER
select 'invoices' k, count(*) n, sum(total_amount) amt, sum(total_amount_usd) usd, string_agg(distinct currency_code,',') ccy from sales_invoices where id in (select id from _w_inv);
select jl.currency_code, count(*) n, sum(jl.debit-jl.credit) bal from journal_lines jl where jl.company_id='523a8dde-e656-48fd-b968-7e8e7c5d7015' and jl.party_type='CUSTOMER' and jl.party_id='5c1e8c5b-31f1-41a1-a802-1e614baf4e0d' group by 1;
do $$ begin
  if (select sum(jl.debit-jl.credit) from journal_lines jl where jl.company_id='523a8dde-e656-48fd-b968-7e8e7c5d7015' and jl.party_type='CUSTOMER' and jl.party_id='5c1e8c5b-31f1-41a1-a802-1e614baf4e0d' and jl.currency_code='EGP')<>1598985.03 then raise exception 'EGP balance mismatch'; end if;
  if exists (select 1 from journal_lines jl where jl.party_id='5c1e8c5b-31f1-41a1-a802-1e614baf4e0d' and jl.currency_code<>'EGP') then raise exception 'non-EGP line left'; end if;
  if exists (select 1 from journal_entries je join journal_lines jl on jl.entry_id=je.id where je.id in (select id from _w_je) group by je.id having sum(jl.debit)<>sum(jl.credit)) then raise exception 'unbalanced entry'; end if;
end $$;
\if :commit
  \echo COMMIT
  commit;
\else
  \echo ROLLBACK (preview only)
  rollback;
\endif
