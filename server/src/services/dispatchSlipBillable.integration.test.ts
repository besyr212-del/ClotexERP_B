import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('dispatch slip: item code, manual billable qty (meter/kg), supplier-price suggestion', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  try {
    await db.query('BEGIN');
    const schema = 'ds_' + randomUUID().replaceAll('-', '');
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET LOCAL search_path TO ${schema},public`);
    const dir = new URL('../db/migrations/', import.meta.url);
    for (const f of (await readdir(dir)).filter((x) => x.endsWith('.sql')).sort()) await db.query(await readFile(new URL(f, dir), 'utf8'));
    const { getDispatchSlipWithLines, updateDispatchSlipLinePrices } = await import('./intakeDispatchSlipService.js');
    const q = async (s: string, p: unknown[] = []) => (await db.query(s, p)).rows;
    const co = randomUUID();
    await q("INSERT INTO companies(id,code,name) VALUES ($1,'DS','a')", [co]);
    const wh = (await q("INSERT INTO warehouses(company_id,code,name) VALUES ($1,'W','w') RETURNING id", [co]))[0].id;
    const sup = (await q("INSERT INTO suppliers(company_id,code,name) VALUES ($1,'S1','مصبغة حصني') RETURNING id", [co]))[0].id;
    const item = (await q("INSERT INTO fabric_items(company_id,internal_code,supplier_code,name) VALUES ($1,'IMP-AUTO-1','262950','POPLIN STRIPE') RETURNING id", [co]))[0].id;
    const roll = async (bc: string, len: number, kg: number) => (await q(
      "INSERT INTO fabric_rolls(company_id,barcode,item_id,warehouse_id,length_m,actual_weight_kg,unit_cost,currency_code,status) VALUES ($1,$2,$3,$4,$5,$6,0,'USD','AVAILABLE') RETURNING id", [co, bc, item, wh, len, kg]))[0].id as string;
    const r1 = await roll('B1', 49, 20), r2 = await roll('B2', 56, 25);
    const job = (await q("INSERT INTO external_jobs(company_id,job_no,supplier_id,sent_date,document_status,job_kind) VALUES ($1,'J1',$2,current_date,'CONFIRMED','LEGACY_RECEIPT') RETURNING id", [co, sup]))[0];
    const slip = (await q("INSERT INTO intake_dispatch_slips(company_id,slip_no,slip_type,warehouse_id,supplier_id,external_job_id) VALUES ($1,'DS1','EXTERNAL',$2,$3,$4) RETURNING id", [co, wh, sup, job.id]))[0].id;
    const l1 = (await q("INSERT INTO intake_dispatch_slip_lines(slip_id,fabric_roll_id) VALUES ($1,$2) RETURNING id", [slip, r1]))[0].id;
    const l2 = (await q("INSERT INTO intake_dispatch_slip_lines(slip_id,fabric_roll_id) VALUES ($1,$2) RETURNING id", [slip, r2]))[0].id;
    const got = await getDispatchSlipWithLines(db as never, co, slip);
    assert.equal(got!.lines[0].item_code, '262950', 'commercial item code returned');

    // سعر بالمتر: الإجمالي = السعر × طول التوب افتراضياً، وبالكمية اليدوية إن حُدِّدت
    await updateDispatchSlipLinePrices(db as never, co, slip, { lines: [{ lineId: l1, unitPrice: 2, basis: 'METER' }, { lineId: l2, unitPrice: 2, basis: 'METER', billableQty: 50.5 }] });
    const t = async () => Object.fromEntries((await q('SELECT id, line_total::float t, billable_qty::float b FROM intake_dispatch_slip_lines WHERE slip_id=$1', [slip])).map((x) => [x.id, x]));
    let m = await t();
    assert.equal(m[l1].t, 98); assert.equal(m[l1].b, null);
    assert.equal(m[l2].t, 101); assert.equal(m[l2].b, 50.5);
    // بالكيلو مع كمية يدوية مختلفة عن وزن التوب (يذهب بوزن ويعود بآخر)
    await updateDispatchSlipLinePrices(db as never, co, slip, { lines: [{ lineId: l1, unitPrice: 3, basis: 'KG', billableQty: 18.4 }, { lineId: l2, unitPrice: 3, basis: 'KG', billableQty: null }] });
    m = await t();
    assert.equal(m[l1].t, 55.2); assert.equal(m[l2].t, 75); assert.equal(m[l2].b, null, 'null clears override');
    await assert.rejects(updateDispatchSlipLinePrices(db as never, co, slip, { lines: [{ lineId: l1, unitPrice: 1, billableQty: -1 }] }));
    // توب مُدخل بالوزن: لا تُحسب كيلوغراماته أمتاراً، والرفض لا يحفظ أي سطر
    await q("UPDATE fabric_rolls SET entry_basis='WEIGHT', length_m=25 WHERE id=$1", [r2]);
    const before = await t();
    await assert.rejects(updateDispatchSlipLinePrices(db as never, co, slip, { lines: [{ lineId: l1, unitPrice: 9, basis: 'METER' }, { lineId: l2, unitPrice: 9, basis: 'METER', billableQty: null }] }), /مُدخل بالوزن/);
    assert.deepEqual(await t(), before, 'rejection saves nothing');
    await updateDispatchSlipLinePrices(db as never, co, slip, { lines: [{ lineId: l2, unitPrice: 2, basis: 'METER', billableQty: 60 }] });
    assert.equal((await t())[l2].t, 120, 'typed metres are priced');
    await q("UPDATE fabric_rolls SET entry_basis='LENGTH', length_m=56 WHERE id=$1", [r2]);
    // الأتواب لم تتغير
    assert.deepEqual((await q('SELECT barcode,length_m::float l,actual_weight_kg::float k FROM fabric_rolls ORDER BY barcode')), [{ barcode: 'B1', l: 49, k: 20 }, { barcode: 'B2', l: 56, k: 25 }]);

    // اقتراح السعر من أسعار الخدمات عند هذه المصبغة (بالمتر)
    const svc = (await q("INSERT INTO external_job_preparation_types(company_id,name,sort_order) VALUES ($1,'رام عرض 150',1) RETURNING id", [co]))[0].id;
    await q("INSERT INTO supplier_external_services(company_id,supplier_id,service_id) VALUES ($1,$2,$3)", [co, sup, svc]);
    await q("INSERT INTO supplier_service_prices(company_id,supplier_id,service_id,unit_price,currency_code,pricing_unit) VALUES ($1,$2,$3,0.35,'USD','METER')", [co, sup, svc]);
    {
      const js = (await q("INSERT INTO external_job_services(company_id,job_id,name,quantity,basis,service_id) VALUES ($1,$2,'رام عرض 150',105,'METER',$3) RETURNING id", [co, job.id, svc]))[0].id;
      const batch = (await q("INSERT INTO external_job_return_batches(company_id,job_id,request_id,request_hash,dye_paper_no) VALUES ($1,$2,gen_random_uuid(),'h','D1') RETURNING id", [co, job.id]))[0].id;
      const rl = (await q("INSERT INTO external_job_return_lines(company_id,batch_id,job_id,result_roll_id,length_m,original_barcode) VALUES ($1,$2,$3,$4,49,'B1') RETURNING id", [co, batch, job.id, r1]))[0];
      {
        await q("INSERT INTO external_job_return_line_services(return_line_id,service_id) VALUES ($1,$2)", [rl.id, js]);
        const g2 = await getDispatchSlipWithLines(db as never, co, slip);
        assert.deepEqual(g2!.suggestedPrices!.map((x) => [x.itemName, x.pricingUnit, x.unitPrice, x.currency, x.itemSpecific]), [['POPLIN STRIPE', 'METER', 0.35, 'USD', false]], 'general service price when no item price');
        // سعر خاص بالخامة يتقدّم على العام؛ وسعر خامة أخرى لا يؤثر
        const other = (await q("INSERT INTO fabric_items(company_id,internal_code,name) VALUES ($1,'OTH','MASSIMO') RETURNING id", [co]))[0].id;
        await q("INSERT INTO supplier_service_prices(company_id,supplier_id,service_id,fabric_item_id,unit_price,currency_code,pricing_unit) VALUES ($1,$2,$3,$4,0.9,'USD','METER')", [co, sup, svc, other]);
        assert.equal((await getDispatchSlipWithLines(db as never, co, slip))!.suggestedPrices![0].unitPrice, 0.35, 'other item price ignored');
        await q("INSERT INTO supplier_service_prices(company_id,supplier_id,service_id,fabric_item_id,unit_price,currency_code,pricing_unit) VALUES ($1,$2,$3,$4,0.5,'USD','METER')", [co, sup, svc, item]);
        const g3 = await getDispatchSlipWithLines(db as never, co, slip);
        assert.deepEqual(g3!.suggestedPrices!.map((x) => [x.unitPrice, x.itemSpecific]), [[0.5, true]], 'item-specific price wins');
        const { listProcessingSuppliersOverview } = await import('./externalMfgService.js');
        const ov = (await listProcessingSuppliersOverview(db as never, co, true)).find((x) => x.id === sup)!.services[0] as any;
        assert.equal(ov.price.unit_price, 0.35); assert.deepEqual(ov.item_prices.map((x: any) => [x.item_name, x.unit_price]).sort(), [['MASSIMO', 0.9], ['POPLIN STRIPE', 0.5]]);
      }
    }
    // الترحيل لفاتورة: صافي الفاتورة = مجموع الإرسالية في كل طرق التسعير، وكمية السطر = كمية التوب، والأتواب لا تتغير
    {
      const { createPurchaseInvoiceFromDispatchSlip } = await import('./intakeDispatchSlipService.js');
      const { getPurchaseInvoiceById, updatePurchaseInvoiceConfirmed } = await import('./purchaseInvoiceService.js');
      const { buildInvoiceFormLineDraftsFromDbLines } = await import('../../../src/lib/invoiceDbMappers.js');
      // خامة أقدم بالاسم نفسه وكود آخر: يجب ألا تنتقل الأتواب إليها
      await q("INSERT INTO fabric_items(company_id,internal_code,name,created_at) VALUES ($1,'TWIN','POPLIN STRIPE','2020-01-01')", [co]);
      const user = randomUUID();
      await q("INSERT INTO users(id,company_id,username,password_hash,role) VALUES ($1,$2,'u','x','admin')", [user, co]);
      const kgRoll = async (bc: string, kg: number) => (await q(
        "INSERT INTO fabric_rolls(company_id,barcode,item_id,warehouse_id,length_m,actual_weight_kg,unit_cost,currency_code,status,entry_basis) VALUES ($1,$2,$3,$4,$5,$5,0,'USD','AVAILABLE','WEIGHT') RETURNING id", [co, bc, item, wh, kg]))[0].id as string;
      type Case = { rolls: string[]; price: number; basis: 'METER' | 'KG'; billable?: number[]; total: number; unit: string };
      const cases: Case[] = [
        { rolls: [await roll('C1', 49.5, 20)], price: 2.37, basis: 'METER', total: 117.32, unit: 'meter' },
        { rolls: [await roll('C2', 11, 4)], price: 2, basis: 'METER', billable: [70], total: 140, unit: 'meter' },
        { rolls: [await kgRoll('C3', 21.4)], price: 3.37, basis: 'KG', total: 72.12, unit: 'kg' },
        { rolls: [await kgRoll('C4', 25)], price: 2, basis: 'METER', billable: [60], total: 120, unit: 'kg' },
        { rolls: [await roll('C5', 943, 105.85), await roll('C6', 943, 105.85)], price: 3.37, basis: 'KG', total: 713.42, unit: 'meter' },
      ];
      let sumTotals = 0;
      for (const [i, c] of cases.entries()) {
        const op = (await q("INSERT INTO intake_operations(company_id,order_no,warehouse_id,supplier_id,action_type,status) VALUES ($1,$2,$3,$4,'PURCHASE','COMPLETED') RETURNING id", [co, `OP${i}`, wh, sup]))[0].id;
        const ps = (await q("INSERT INTO intake_dispatch_slips(company_id,slip_no,slip_type,warehouse_id,supplier_id,intake_operation_id) VALUES ($1,$2,'PURCHASE',$3,$4,$5) RETURNING id", [co, `PS${i}`, wh, sup, op]))[0].id;
        const ids: string[] = [];
        for (const r of c.rolls) ids.push((await q("INSERT INTO intake_dispatch_slip_lines(slip_id,fabric_roll_id) VALUES ($1,$2) RETURNING id", [ps, r]))[0].id);
        await updateDispatchSlipLinePrices(db as never, co, ps, { lines: ids.map((lineId, n) => ({ lineId, unitPrice: c.price, basis: c.basis, billableQty: c.billable?.[n] ?? null })) });
        const before = await q('SELECT id,length_m,actual_weight_kg,status,warehouse_id FROM fabric_rolls WHERE id=ANY($1::uuid[]) ORDER BY id', [c.rolls]);
        const slipTotal = (await q('SELECT sum(line_total)::float t FROM intake_dispatch_slip_lines WHERE slip_id=$1', [ps]))[0].t;
        assert.equal(slipTotal, c.total, `slip ${i}`);
        const inv = await createPurchaseInvoiceFromDispatchSlip(db as never, co, user, ps);
        const [head] = await q('SELECT total_amount::float t, remaining_amount::float r, document_status s FROM purchase_invoices WHERE id=$1', [inv.id]);
        assert.deepEqual(head, { t: c.total, r: c.total, s: 'CONFIRMED' }, `invoice ${i}`);
        const invLines = await q('SELECT l.quantity::float q, r.length_m::float len, l.unit, l.line_total::float t, l.yarn_lot_id FROM purchase_invoice_lines l JOIN fabric_rolls r ON r.id=l.fabric_roll_id WHERE l.invoice_id=$1', [inv.id]);
        assert.equal(invLines.length, c.rolls.length);
        for (const l of invLines) { assert.equal(l.q, l.len); assert.equal(l.unit, c.unit); assert.equal(l.yarn_lot_id, null); }
        assert.equal(Math.round(invLines.reduce((a, l) => a + l.t, 0) * 100) / 100, c.total);
        assert.deepEqual(await q('SELECT id,length_m,actual_weight_kg,status,warehouse_id FROM fabric_rolls WHERE id=ANY($1::uuid[]) ORDER BY id', [c.rolls]), before);
        // فتح الفاتورة بشاشة التعديل وحفظها بلا تغيير: نفس الأتواب والخامات والإجمالي (الشاشة تبني الأسطر من هذا المحوّل)
        const items = (await q('SELECT count(*)::int n FROM fabric_items WHERE company_id=$1', [co]))[0].n;
        const detail = (await getPurchaseInvoiceById(db as never, co, inv.id))!;
        const drafts = buildInvoiceFormLineDraftsFromDbLines(detail.lines);
        const formLines = drafts.map((d) => ({
          fabricRollId: d.internalRollId || null, description: d.materialName, quantity: Number(d.length), unit: d.unit, unitPrice: Number(d.price), lineDiscount: 0, lineTax: 0,
          ...(d.unit === 'kg' ? { commodityType: 'FABRIC' } : {}), lineTotal: Math.round(Number(d.length) * Number(d.price) * 100) / 100,
          metadata: { materialName: d.materialName, designCode: d.dsamNumber, colorName: d.colorName, colorCode: d.colorCode, weightKg: Number(d.unit === 'kg' ? d.length : d.weight), note: d.note || undefined },
        }));
        const subtotal = Math.round(formLines.reduce((a, l) => a + l.lineTotal, 0) * 100) / 100, discountTotal = Number(detail.header.discount_total);
        await updatePurchaseInvoiceConfirmed(db as never, co, user, inv.id, { supplierId: sup, warehouseId: wh, currencyCode: 'USD', subtotal, discountTotal, taxTotal: 0, totalAmount: Math.round((subtotal - discountTotal) * 100) / 100, remainingAmount: c.total, invoiceNo: 'x', invoiceDate: '2026-12-09', lines: formLines });
        assert.deepEqual(await q('SELECT id,length_m,actual_weight_kg,status,warehouse_id FROM fabric_rolls WHERE id=ANY($1::uuid[]) ORDER BY id', [c.rolls]), before, `resave ${i}`);
        assert.equal((await q('SELECT count(*)::int n FROM fabric_items WHERE company_id=$1', [co]))[0].n, items, `no new material ${i}`);
        assert.deepEqual((await q('SELECT DISTINCT item_id FROM fabric_rolls WHERE id=ANY($1::uuid[])', [c.rolls])).map((r) => r.item_id), [item]);
        assert.equal((await q('SELECT total_amount::float t FROM purchase_invoices WHERE id=$1', [inv.id]))[0].t, c.total);
        assert.deepEqual((await q('SELECT unit, metadata->>\'note\' note FROM purchase_invoice_lines WHERE invoice_id=$1', [inv.id])).map((l) => [l.unit, Boolean(l.note)]), c.rolls.map(() => [c.unit, i === 1 || i >= 3]));
        sumTotals += c.total;
      }
      const [gl] = await q('SELECT sum(l.debit)::float d, sum(l.credit)::float c FROM journal_lines l JOIN journal_entries e ON e.id=l.entry_id WHERE e.company_id=$1', [co]);
      assert.equal(Math.round((gl.d - gl.c) * 10000), 0);
      const [net] = await q("SELECT sum(remaining_amount)::float r FROM purchase_invoices WHERE company_id=$1", [co]);
      assert.equal(Math.round(net.r * 100), Math.round(sumTotals * 100));
    }
    await db.query('ROLLBACK');
  } finally { await db.end(); }
});
