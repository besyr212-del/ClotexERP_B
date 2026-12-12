-- تصحيح فاتورتَي شراء مواد تشغيلية (فرع مصر): FS0000003 (PVA1799 — 125 كغ) و FS0000004 (مادة تطرية — 25 كغ)
-- المشكلة: اعتُمدتا قبل إصلاح «المواد التشغيلية تدخل المستودع التشغيلي»، فدخلت كدفعات خيط في مستودع «خام» بدل «مواد البوش».
-- الإجراء (معاملة واحدة، حواجز تحقق): استلام RECEIVED مرتبط بالفاتورة/البند + إدخال للمستودع التشغيلي + حركة RECEIPT،
-- وتعطيل دفعة الخيط الخاطئة (INACTIVE + حركة عكس ADJUST) حتى لا تُضاعف الكمية. لا فواتير ولا قيود ولا ذمم جديدة.
-- معاينة:  psql -v commit=0 -f ...   |   تنفيذ: psql -v commit=1 -f ...  (بعد النسخة الاحتياطية وموافقة المالك فقط)
\set ON_ERROR_STOP on
\if :{?commit} \else \set commit 0 \endif
begin;
create temp table _fix (invoice_id uuid, invoice_no text, line_id uuid, catalog_id uuid, lot_id uuid, opwh uuid, qty numeric, unit text, descr text);
insert into _fix values
 ('31b83520-8ee1-44a6-8e89-1d08fba139a5','FS0000003','0bd0df01-e9c3-43fa-ae93-573a920af75b','f17815e0-eac5-4fec-ac3f-685dc0a9bc98','b75e2a25-a815-40be-b0b6-739dcdd736e9','91b4a3b5-71f9-4054-ae9b-8438cf2bce3d',125,'kg','PVA1799'),
 ('a7ef0a90-9574-4555-984e-7c5efc335271','FS0000004','9999ce2e-cb7d-425f-84d3-047b4acf4739','fe8d0a10-2509-4650-b685-efab5f93aa7f','f0416542-d5d7-4075-bf41-1e2a7b7b6093','91b4a3b5-71f9-4054-ae9b-8438cf2bce3d',25,'kg','مادة تطرية');

\echo == BEFORE (operating stock for مواد البوش / yarn lots)
select 'operating_stock' k, count(*) n, coalesce(sum(quantity),0) qty from operating_stock where company_id='523a8dde-e656-48fd-b968-7e8e7c5d7015' and catalog_item_id in (select catalog_id from _fix);
select y.barcode, y.weight_kg, y.status, w.name warehouse from yarn_lots y join warehouses w on w.id=y.warehouse_id where y.id in (select lot_id from _fix) order by y.barcode;

-- حواجز: لا استلام سابق للفاتورتين، لا مخزون/حركات تشغيلية سابقة للمادتين، الدفعة لم تُستهلك ولم تُحرَّك، الكمية = كمية البند
do $$ declare f record; begin
  for f in select * from _fix loop
    if exists (select 1 from purchase_receipts where invoice_id=f.invoice_id) then raise exception 'receipt already exists for %', f.invoice_no; end if;
    if exists (select 1 from operating_stock where catalog_item_id=f.catalog_id and quantity<>0) or exists (select 1 from operating_stock_movements where catalog_item_id=f.catalog_id) then raise exception 'operating stock already has movements for %', f.invoice_no; end if;
    if not exists (select 1 from yarn_lots where id=f.lot_id and status='AVAILABLE' and weight_kg=f.qty and purchase_invoice_id=f.invoice_id) then raise exception 'lot state unexpected for %', f.invoice_no; end if;
    if (select count(*) from yarn_lot_movements where yarn_lot_id=f.lot_id)<>1 then raise exception 'lot has extra movements for %', f.invoice_no; end if;
    if not exists (select 1 from purchase_invoice_lines where id=f.line_id and invoice_id=f.invoice_id and quantity=f.qty and yarn_lot_id=f.lot_id and catalog_item_id=f.catalog_id) then raise exception 'invoice line mismatch for %', f.invoice_no; end if;
    if not exists (select 1 from operating_warehouses where id=f.opwh and is_active) then raise exception 'operating warehouse missing'; end if;
  end loop;
end $$;

do $$ declare f record; rid uuid; rno text; n int; begin
  for f in select * from _fix order by invoice_no loop
    select coalesce(max(substring(receipt_no from '[0-9]+$')::int),0)+1 into n from purchase_receipts where company_id='523a8dde-e656-48fd-b968-7e8e7c5d7015' and receipt_no ~ '^RC[0-9]+$';
    rno := 'RC' || lpad(n::text, 7, '0');
    insert into purchase_receipts (company_id, receipt_no, invoice_id, supplier_id, warehouse_id, status, notes, operating_warehouse_id)
      select '523a8dde-e656-48fd-b968-7e8e7c5d7015', rno, pi.id, pi.supplier_id, null, 'RECEIVED', 'تصحيح: استلام مواد تشغيلية لفاتورة ' || pi.invoice_no || ' (اعتُمدت قبل إصلاح الاستلام التلقائي)', f.opwh from purchase_invoices pi where pi.id=f.invoice_id returning id into rid;
    insert into operating_stock (company_id, warehouse_id, catalog_item_id, quantity) values ('523a8dde-e656-48fd-b968-7e8e7c5d7015', f.opwh, f.catalog_id, f.qty)
      on conflict (warehouse_id, catalog_item_id) do update set quantity = operating_stock.quantity + excluded.quantity, updated_at = now();
    insert into operating_stock_movements (company_id, warehouse_id, catalog_item_id, movement_type, quantity, unit, receipt_id, notes)
      values ('523a8dde-e656-48fd-b968-7e8e7c5d7015', f.opwh, f.catalog_id, 'RECEIPT', f.qty, f.unit, rid, 'استلام ' || rno || ' — فاتورة ' || f.invoice_no || ' (تصحيح)');
    insert into purchase_receipt_lines (company_id, receipt_id, invoice_line_id, description, material_kind, unit, quantity, quantity_in_invoice_unit, details, roll_ids, yarn_lot_ids, catalog_item_id, operating_warehouse_id)
      values ('523a8dde-e656-48fd-b968-7e8e7c5d7015', rid, f.line_id, f.descr, 'OTHER', f.unit, f.qty, f.qty, jsonb_build_object('rolls',0,'lots',0,'supplierSideUnit',f.unit,'auto',true,'correction',true), '{}'::uuid[], '{}'::uuid[], f.catalog_id, f.opwh);
    -- تعطيل دفعة الخيط الخاطئة (عكس حركتها) وفك ربطها بالبند
    insert into yarn_lot_movements (company_id, yarn_lot_id, movement_type, weight_delta_kg, from_warehouse_id, reference_type, reference_id, notes)
      select '523a8dde-e656-48fd-b968-7e8e7c5d7015', y.id, 'ADJUST', -y.weight_kg, y.warehouse_id, 'PURCHASE_INVOICE', f.invoice_id, 'تصحيح: المادة تشغيلية وأُدخلت للمستودع التشغيلي بدل دفعة خيط — ' || rno from yarn_lots y where y.id=f.lot_id;
    update yarn_lots set status='INACTIVE', notes = coalesce(notes,'') || ' — تصحيح: دفعة أُنشئت بالخطأ لمادة تشغيلية؛ نُقلت للمستودع التشغيلي (' || rno || ')', updated_at=now() where id=f.lot_id;
    update purchase_invoice_lines set yarn_lot_id=null where id=f.line_id;
    insert into audit_logs (company_id, user_id, action, entity_type, entity_id, details)
      values ('523a8dde-e656-48fd-b968-7e8e7c5d7015', null, 'DATA_FIX_PURCHASE_RECEIPT_OPERATING', 'PURCHASE_INVOICE', f.invoice_id,
        jsonb_build_object('invoiceNo', f.invoice_no, 'receiptNo', rno, 'material', f.descr, 'qty', f.qty, 'unit', f.unit, 'operatingWarehouseId', f.opwh, 'deactivatedYarnLotId', f.lot_id,
          'reason', 'اعتُمدت الفاتورة قبل إصلاح الاستلام التلقائي للمواد التشغيلية؛ لا قيود/ذمم/فواتير جديدة'));
  end loop;
end $$;

-- اعتماد «مواد البوش» مستودعاً افتراضياً لمادة التطرية (قرار المالك) حتى تتوجّه فواتيرها المستقبلية تلقائياً
update purchase_catalog_items set operating_warehouse_id='91b4a3b5-71f9-4054-ae9b-8438cf2bce3d', updated_at=now()
 where id='fe8d0a10-2509-4650-b685-efab5f93aa7f' and company_id='523a8dde-e656-48fd-b968-7e8e7c5d7015' and operating_warehouse_id is null;
insert into audit_logs (company_id, user_id, action, entity_type, entity_id, details)
 values ('523a8dde-e656-48fd-b968-7e8e7c5d7015', null, 'DATA_FIX_CATALOG_DEFAULT_OPERATING_WAREHOUSE', 'PURCHASE_CATALOG_ITEM', 'fe8d0a10-2509-4650-b685-efab5f93aa7f',
   jsonb_build_object('material','مادة تطرية','operatingWarehouse','مواد البوش','reason','قرار المالك'));

\echo == AFTER
select r.receipt_no, pi.invoice_no, r.status, ow.name operating_warehouse, rl.quantity, rl.unit from purchase_receipts r join purchase_invoices pi on pi.id=r.invoice_id join purchase_receipt_lines rl on rl.receipt_id=r.id left join operating_warehouses ow on ow.id=rl.operating_warehouse_id where pi.id in (select invoice_id from _fix) order by 2;
select ow.name, ci.name material, s.quantity from operating_stock s join operating_warehouses ow on ow.id=s.warehouse_id join purchase_catalog_items ci on ci.id=s.catalog_item_id where s.catalog_item_id in (select catalog_id from _fix) order by 2;
select y.barcode, y.weight_kg, y.status from yarn_lots y where y.id in (select lot_id from _fix) order by 1;
select count(*) available_yarn_lots_kg_in_khaam, coalesce(sum(weight_kg),0) from yarn_lots where company_id='523a8dde-e656-48fd-b968-7e8e7c5d7015' and status='AVAILABLE';
do $$ begin
  if (select count(*) from journal_entries where source_id in (select invoice_id from _fix))<>2 then raise exception 'GL entries changed'; end if;
  if (select coalesce(sum(quantity),0) from operating_stock where catalog_item_id in (select catalog_id from _fix))<>150 then raise exception 'operating stock total <> 150'; end if;
end $$;
\if :commit
  \echo COMMIT
  commit;
\else
  \echo ROLLBACK (preview only)
  rollback;
\endif
