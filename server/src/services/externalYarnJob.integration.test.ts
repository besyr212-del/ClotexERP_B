import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('external yarn job: yarn lots → fabric, partial receipts, consumed/returned/waste, cost once; tooth pricing; sell/buy link', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  try {
    await db.query('BEGIN');
    const schema = 'yj_' + randomUUID().replaceAll('-', '');
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET LOCAL search_path TO ${schema},public`);
    const dir = new URL('../db/migrations/', import.meta.url);
    for (const f of (await readdir(dir)).filter((x) => x.endsWith('.sql')).sort()) await db.query(await readFile(new URL(f, dir), 'utf8'));
    const { createYarnJob, receiveYarnJob, getYarnJob } = await import('./externalYarnJobService.js');
    const { setJobToothCount, listBillingLines, addSupplierPrice, normalizeJobServices } = await import('./externalMfgService.js');
    const { createSellBuyOrder, linkSellBuyDoc, getSellBuyOrder } = await import('./externalSellBuyService.js');
    const q = async (s: string, p: unknown[] = []) => (await db.query(s, p)).rows;
    const co = randomUUID(), user = randomUUID();
    await q("INSERT INTO companies(id,code,name) VALUES ($1,'YJ','a')", [co]);
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES ($1,$2,'u','x','admin',true)", [user, co]);
    const wh = (await q("INSERT INTO warehouses(company_id,code,name) VALUES ($1,'W','w') RETURNING id", [co]))[0].id;
    const sup = (await q("INSERT INTO suppliers(company_id,code,name,is_processing_party) VALUES ($1,'S1','مصنع دائري',true) RETURNING id", [co]))[0].id;
    const yarnItem = (await q("INSERT INTO fabric_items(company_id,internal_code,name,unit) VALUES ($1,'Y1','خيط 30/1','kg') RETURNING id", [co]))[0].id;
    const outItem = (await q("INSERT INTO fabric_items(company_id,internal_code,name,unit) VALUES ($1,'F1','سنجل جيرسيه','meter') RETURNING id", [co]))[0].id;
    const lot = (await q("INSERT INTO yarn_lots(company_id,barcode,item_id,warehouse_id,weight_kg,unit_cost,currency_code) VALUES ($1,'1000001',$2,$3,100,5,'USD') RETURNING id", [co, yarnItem, wh]))[0].id;
    const spare = (await q("INSERT INTO yarn_lots(company_id,barcode,item_id,warehouse_id,weight_kg,unit_cost,currency_code) VALUES ($1,'1000002',$2,$3,5,5,'USD') RETURNING id", [co, yarnItem, wh]))[0].id;
    const svc = (await q("INSERT INTO external_job_preparation_types(company_id,name,sort_order,domain) VALUES ($1,'تدوير دائري',1,'FABRIC') RETURNING id", [co]))[0].id;
    await q('INSERT INTO supplier_external_services(company_id,supplier_id,service_id) VALUES ($1,$2,$3)', [co, sup, svc]);

    // 1) إرسال 60 كغ من لوت قائم، بخدمة خيوط وخدمة نسيج معاً (خدمة الخيوط تبقى مرفوضة في مصنعية الأقمشة)
    const rk = randomUUID();
    const yarnSvc = (await q("INSERT INTO external_job_preparation_types(company_id,name,sort_order,domain) VALUES ($1,'خيوط',2,'YARN') RETURNING id", [co]))[0].id;
    await q('INSERT INTO supplier_external_services(company_id,supplier_id,service_id) VALUES ($1,$2,$3)', [co, sup, yarnSvc]);
    await assert.rejects(normalizeJobServices(db as never, co, sup, [{ serviceId: yarnSvc, quantity: 1, basis: 'KG', scopeType: 'JOB' }]), /خاصة بالخيوط/);
    const yarnOnly = await createYarnJob(db as never, co, user, { requestKey: randomUUID(), supplierId: sup, serviceIds: [yarnSvc], issues: [{ lotId: spare, weightKg: 1 }] });
    assert.equal((await q('SELECT name FROM external_job_services WHERE job_id=$1', [yarnOnly.jobId]))[0].name, 'خيوط');
    const job = await createYarnJob(db as never, co, user, { requestKey: rk, supplierId: sup, processKind: 'CIRCULAR', qtyUnit: 'M', serviceIds: [svc], issues: [{ lotId: lot, weightKg: 60 }] });
    assert.equal((await createYarnJob(db as never, co, user, { requestKey: rk, supplierId: sup, serviceIds: [svc], issues: [{ lotId: lot, weightKg: 60 }] })).duplicate, true);
    assert.equal(Number((await q('SELECT weight_kg FROM yarn_lots WHERE id=$1', [lot]))[0].weight_kg), 40, 'الخيط خرج من اللوت');
    const disp = (await q('SELECT id, external_job_id FROM yarn_external_dispatches WHERE external_job_id=$1', [job.jobId]))[0];
    assert.ok(disp);
    const rcv = (b: Record<string, unknown>) => receiveYarnJob(db as never, co, user, job.jobId, { supplierReceiptNo: 'R', destinationWarehouseId: wh, ...b });
    const roll = (len: number, name = 'أخضر') => ({ itemId: outItem, lengthM: len, colorName: name, colorCode: name === 'أخضر' ? 'G1' : 'B2' });

    // 2) دفعة 1: مستهلك 20، راجع 5، هدر 1، ناتج 100م بخامة/لون مختلفين عن الخيط
    const b1 = await rcv({ requestId: randomUUID(), yarn: [{ dispatchId: disp.id, consumedKg: 20, returnedKg: 5, wasteKg: 1 }], lines: [roll(100)] });
    assert.equal(b1.unitCost, 1.05, 'تكلفة المتر = (20 مستهلك + 1 هدر طبيعي)كغ × 5 ÷ 100م — الهدر لا يضيع من التكلفة');
    let d = (await q('SELECT consumed_kg::float c, returned_kg::float r, shortage_kg::float s FROM yarn_external_dispatches WHERE id=$1', [disp.id]))[0];
    assert.deepEqual([d.c, d.r, d.s], [20, 5, 1]);
    assert.equal(Number((await q("SELECT sum(weight_kg) w FROM yarn_lots WHERE parent_yarn_lot_id=$1", [lot]))[0].w), 5, 'لوت راجع بالخيط المتبقي');
    const r1 = (await q('SELECT unit_cost::float uc, currency_code, item_id FROM fabric_rolls WHERE id=$1', [b1.rollIds[0]]))[0];
    assert.deepEqual([r1.uc, r1.currency_code, r1.item_id], [1.05, 'USD', outItem]);
    // إعادة نفس الطلب لا تكرر
    // 3) دفعة 2 جزئية: مستهلك 30 → ناتج 150م؛ والتجاوز مرفوض
    await db.query('SAVEPOINT over');
    await assert.rejects(rcv({ requestId: randomUUID(), yarn: [{ dispatchId: disp.id, consumedKg: 40, returnedKg: 0, wasteKg: 0 }], lines: [] }), /يتجاوزون/);
    await db.query('ROLLBACK TO SAVEPOINT over');
    const b2 = await rcv({ requestId: randomUUID(), yarn: [{ dispatchId: disp.id, consumedKg: 30 }], lines: [roll(150)] });
    assert.equal(b2.unitCost, 1);
    // 4) استهلاك سُجّل قبل الناتج (4كغ=20$) ثم ناتج 8م → 2.5 للمتر (ترحيل التكلفة، لا ضياع ولا تكرار)
    await rcv({ requestId: randomUUID(), yarn: [{ dispatchId: disp.id, consumedKg: 4 }], lines: [] });
    const b4 = await rcv({ requestId: randomUUID(), lines: [roll(8, 'أزرق')] });
    assert.equal(b4.unitCost, 2.5);
    const b5 = await rcv({ requestId: randomUUID(), lines: [roll(10)] });
    assert.equal(b5.unitCost, null, 'لا كلفة خيط غير محمّلة → لا تكلفة مضافة (منع التكرار)');
    // مجموع كلفة الخيط المحمّلة على الأتواب = كلفة المستهلك (20+1 هدر+30+4)×5 = 275$
    const tot = Number((await q("SELECT sum(unit_cost*length_m)::float t FROM fabric_rolls WHERE item_id=$1 AND unit_cost IS NOT NULL", [outItem]))[0].t);
    assert.equal(Math.round(tot * 100) / 100, 275);
    const sum = await getYarnJob(db as never, co, job.jobId);
    assert.equal(sum.dispatches[0].remaining_kg, 0); assert.equal(sum.batches.length, 5);
    // الباركود: الأتواب الناتجة بباركود جديد، ومخزون الخيط الأصل لم يُمس بعد الإرسال
    assert.equal(Number((await q('SELECT weight_kg FROM yarn_lots WHERE id=$1', [lot]))[0].weight_kg), 40);

    // 5) التسعير بالسن: سعر السن 1 × عدد السن 15 = 15 للمتر
    await addSupplierPrice(db as never, co, user, sup, { serviceId: svc, unitPrice: 1, currencyCode: 'USD', pricingUnit: 'TOOTH', billingBasis: 'RECEIVED' });
    let lines = (await listBillingLines(db as never, co, { jobId: job.jobId })) as Array<Record<string, unknown>>;
    assert.ok(lines.length > 0 && lines.every((l) => l.suggested_price == null), 'بلا عدد سن لا اقتراح');
    await setJobToothCount(db as never, co, user, job.jobId, { items: [{ fabricItemId: outItem, toothCount: 15 }] });
    lines = (await listBillingLines(db as never, co, { jobId: job.jobId })) as Array<Record<string, unknown>>;
    assert.ok(lines.every((l) => Number(l.suggested_price) === 15 && l.pricing_unit === 'METER' && Number(l.tooth_count) === 15 && Number(l.tooth_unit_price) === 1));
    await setJobToothCount(db as never, co, user, job.jobId, { items: [{ fabricItemId: outItem, toothCount: 12 }] });
    lines = (await listBillingLines(db as never, co, { jobId: job.jobId })) as Array<Record<string, unknown>>;
    assert.ok(lines.every((l) => Number(l.suggested_price) === 12), 'تعديل السن يحدّث الاقتراح');

    // 6) بيع المواد ثم شراء الناتج: ربط مرجعي فقط، لا يغيّر تكلفة الأتواب
    const costBefore = JSON.stringify(await q('SELECT id, unit_cost FROM fabric_rolls ORDER BY id'));
    const cust = (await q("INSERT INTO customers(company_id,code,name) VALUES ($1,'C1','مصنع دائري (عميل)') RETURNING id", [co]))[0].id;
    const si = (await q("INSERT INTO sales_invoices(company_id,invoice_no,customer_id,total_amount,document_status) VALUES ($1,'FB1',$2,500,'CONFIRMED') RETURNING id", [co, cust]))[0].id;
    await q("INSERT INTO sales_invoice_lines(company_id,invoice_id,line_no,fabric_item_id,yarn_lot_id,description,quantity,unit,unit_price,line_total) VALUES ($1,$2,1,$3,$4,'خيط',100,'kg',5,500)", [co, si, yarnItem, lot]);
    const pi = (await q("INSERT INTO purchase_invoices(company_id,invoice_no,supplier_id,total_amount,document_status) VALUES ($1,'FS1',$2,1200,'CONFIRMED') RETURNING id", [co, sup]))[0].id;
    await q("INSERT INTO purchase_invoice_lines(company_id,invoice_id,line_no,fabric_item_id,description,quantity,unit,unit_cost,line_total) VALUES ($1,$2,1,$3,'سنجل',300,'meter',4,1200)", [co, pi, outItem]);
    const order = await createSellBuyOrder(db as never, co, user, { supplierId: sup, processKind: 'CIRCULAR' });
    await linkSellBuyDoc(db as never, co, user, order.id, { docType: 'SALES', invoiceId: si });
    await linkSellBuyDoc(db as never, co, user, order.id, { docType: 'PURCHASE', invoiceId: pi });
    const other = (await q("INSERT INTO suppliers(company_id,code,name) VALUES ($1,'S2','آخر') RETURNING id", [co]))[0].id;
    const pi2 = (await q("INSERT INTO purchase_invoices(company_id,invoice_no,supplier_id,document_status) VALUES ($1,'FS2',$2,'CONFIRMED') RETURNING id", [co, other]))[0].id;
    await assert.rejects(linkSellBuyDoc(db as never, co, user, order.id, { docType: 'PURCHASE', invoiceId: pi2 }), /نفس جهة التصنيع/);
    await assert.rejects(linkSellBuyDoc(db as never, co, user, order.id, { docType: 'SALES', invoiceId: si }), /مرتبطة بأمر آخر|duplicate|unique/i);
    const so = await getSellBuyOrder(db as never, co, order.id);
    assert.deepEqual([so.totals.soldQty, so.totals.soldAmount, so.totals.boughtQty, so.totals.boughtAmount], [100, 500, 300, 1200]);
    assert.equal(JSON.stringify(await q('SELECT id, unit_cost FROM fabric_rolls ORDER BY id')), costBefore, 'الربط لا يمس تكلفة الأتواب');
    await db.query('ROLLBACK');
  } finally { await db.end(); }
});
