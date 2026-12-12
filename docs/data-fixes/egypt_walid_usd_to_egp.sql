-- تصحيح عملة كشف «وليد شعبان» (فرع مصر): USD → EGP بنفس القيم الرقمية (بلا أي تحويل لمبالغ)
-- معاينة:  psql -v commit=0 -f egypt_walid_usd_to_egp.sql   (تنتهي بـ ROLLBACK)
-- تنفيذ:   psql -v commit=1 -f egypt_walid_usd_to_egp.sql   (بعد النسخة الاحتياطية وموافقة المالك الصريحة فقط)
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

-- سجل التدقيق (قبل التغيير: لقطة الحالة السابقة)
insert into audit_logs (company_id, user_id, action, entity_type, entity_id, details)
values ('523a8dde-e656-48fd-b968-7e8e7c5d7015', null, 'DATA_FIX_CURRENCY_USD_TO_EGP', 'CUSTOMER', '5c1e8c5b-31f1-41a1-a802-1e614baf4e0d',
 jsonb_build_object('reason','استيراد كشف وليد شعبان بعملة خاطئة (USD بدل EGP) — تأكيد المالك',
   'invoices', (select count(*) from _w_inv), 'invoicesTotal', (select sum(total_amount) from sales_invoices where id in (select id from _w_inv)),
   'entries', (select count(*) from _w_je), 'balanceBefore', '1598985.03 USD', 'balanceAfter', '1598985.03 EGP',
   'invoiceNos', (select jsonb_agg(invoice_no order by invoice_no) from sales_invoices where id in (select id from _w_inv)),
   'note','تغيير رمز العملة فقط؛ القيم الرقمية والأسعار والكميات والتواريخ كما هي'));

-- 1) رأس الفاتورة: العملة EGP والمبالغ الرقمية كما هي. بلا مكافئ دولار مخزَّن (صيغة فواتير الجنيه غير المحوّلة: usd_converted=false، سعر 1، حقول _usd = 0)
update sales_invoices set currency_code='EGP', exchange_rate_to_usd=1, usd_converted=false,
  subtotal_usd=0, discount_total_usd=0, tax_total_usd=0, total_amount_usd=0, paid_amount_usd=0, remaining_amount_usd=0
where id in (select id from _w_inv);
-- 2) بنود الفاتورة: الأسعار والكميات كما هي؛ تصفير حقول مكافئ الدولار فقط
update sales_invoice_lines set unit_price_usd=0, line_discount_usd=0, line_tax_usd=0, line_total_usd=0
where invoice_id in (select id from _w_inv);
-- 3) سطور القيود (فواتير + قيود يدوية + افتتاحي): تغيير رمز العملة فقط
update journal_lines set currency_code='EGP' where entry_id in (select id from _w_je) and currency_code='USD';

\echo == AFTER
select 'invoices' k, count(*) n, sum(total_amount) amt, sum(total_amount_usd) usd_stored, string_agg(distinct currency_code,',') ccy from sales_invoices where id in (select id from _w_inv);
select jl.currency_code, count(*) n, sum(jl.debit-jl.credit) bal from journal_lines jl where jl.company_id='523a8dde-e656-48fd-b968-7e8e7c5d7015' and jl.party_type='CUSTOMER' and jl.party_id='5c1e8c5b-31f1-41a1-a802-1e614baf4e0d' group by 1;
do $$ begin
  if (select sum(jl.debit-jl.credit) from journal_lines jl where jl.company_id='523a8dde-e656-48fd-b968-7e8e7c5d7015' and jl.party_type='CUSTOMER' and jl.party_id='5c1e8c5b-31f1-41a1-a802-1e614baf4e0d' and jl.currency_code='EGP')<>1598985.03 then raise exception 'EGP balance mismatch'; end if;
  if exists (select 1 from journal_lines jl where jl.party_id='5c1e8c5b-31f1-41a1-a802-1e614baf4e0d' and jl.currency_code<>'EGP') then raise exception 'non-EGP line left'; end if;
  if exists (select 1 from journal_entries je join journal_lines jl on jl.entry_id=je.id where je.id in (select id from _w_je) group by je.id having sum(jl.debit)<>sum(jl.credit)) then raise exception 'unbalanced entry'; end if;
  if (select sum(total_amount) from sales_invoices where id in (select id from _w_inv))<>2583579.75 then raise exception 'invoice total changed'; end if;
end $$;
\if :commit
  \echo COMMIT
  commit;
\else
  \echo ROLLBACK (preview only)
  rollback;
\endif
