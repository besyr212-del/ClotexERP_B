import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

const SKIP = process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1';

async function runAllMigrations(client: pg.Client): Promise<void> {
  const dir = new URL('../db/migrations/', import.meta.url);
  for (const file of (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()) {
    await client.query(await readFile(new URL(file, dir), 'utf8'));
  }
}

test('C-116/C-117/C-118: النقل المباشر يمنع إلغاء الشراء، والقص يمنع تعديل كمية الإرسالية، والمورد يُحاسب على المستلَم لا الباقي', { skip: SKIP }, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  try {
    await db.query('BEGIN');
    const schema = 'c116_' + randomUUID().replaceAll('-', '');
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET LOCAL search_path TO ${schema},public`);
    await runAllMigrations(db);
    let sp = 0;
    const fakeClient = {
      query: (sql: string, params?: unknown[]) => {
        const s = String(sql).trim().toUpperCase();
        if (s === 'BEGIN' || s.startsWith('BEGIN ')) return db.query(`SAVEPOINT sp${++sp}`);
        if (s === 'COMMIT') return db.query(`RELEASE SAVEPOINT sp${sp--}`);
        if (s === 'ROLLBACK') return db.query(`ROLLBACK TO SAVEPOINT sp${sp--}`);
        return db.query(sql, params);
      },
      release: () => undefined,
      on: () => undefined,
    };
    setPoolOverrideForTests({ connect: async () => fakeClient, query: (sql: string, params?: unknown[]) => db.query(sql, params), on: () => undefined });
    const q = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows;

    const co = randomUUID(), adm = randomUUID(), wh1 = randomUUID(), wh2 = randomUUID(), cust = randomUUID(), supp = randomUUID(), item = randomUUID();
    await q("INSERT INTO companies(id,code,name,is_active,default_currency_code) VALUES ($1,'SY','سوريا',true,'USD')", [co]);
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES ($1,$2,'adm','x','admin',true)", [adm, co]);
    await q("INSERT INTO warehouses(id,company_id,code,name,fabric_stage) VALUES ($1,$3,'W1','مستودع 1','FINISHED'),($2,$3,'W2','مستودع 2','FINISHED')", [wh1, wh2, co]);
    await q("INSERT INTO customers(id,company_id,code,name) VALUES ($1,$2,'C1','عميل')", [cust, co]);
    await q("INSERT INTO suppliers(id,company_id,code,name) VALUES ($1,$2,'S1','مورد')", [supp, co]);
    await q("INSERT INTO fabric_items(id,company_id,name,internal_code,unit,fabric_stage,is_active) VALUES ($1,$2,'قطن','CT-116','meter','FINISHED',true)", [item, co]);

    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    await setCompanyActivationStatus(fakeClient as never, co, { planCode: 'FULL', activatedAt: new Date().toISOString(), keySuffix: 'C116' } as never);
    const { signAuthToken } = await import('../middleware/auth.js');
    const { buildApp } = await import('../app.js');
    const app = await buildApp();
    const token = signAuthToken({ sub: adm, companyId: co, username: 'adm', role: 'admin', permissions: [], isPlatformAdmin: false });

    const raw = (method: 'GET' | 'POST' | 'PUT' | 'PATCH', path: string, payload?: unknown) =>
      app.inject({ method, url: path, headers: { authorization: `Bearer ${token}` }, ...(payload !== undefined ? { payload: payload as never } : {}) });
    const call = async (method: 'GET' | 'POST' | 'PUT' | 'PATCH', path: string, payload?: unknown, status = 200) => {
      const r = await raw(method, path, payload);
      assert.equal(r.statusCode, status, `${method} ${path}: ${r.body}`);
      return r.json();
    };

    const roll = async (id: string) => (await q('SELECT length_m::float AS len, actual_weight_kg::float AS kg, status, warehouse_id, unit_cost::float AS cost FROM fabric_rolls WHERE id=$1', [id]))[0];
    let n = 0;
    /** إرسالية شراء غير مسعّرة بتوب واحد. */
    const receive = async (len: number, kg: number | null, basis: 'LENGTH' | 'WEIGHT' = 'LENGTH') => {
      n += 1;
      const op = (await q("INSERT INTO intake_operations(company_id,order_no,warehouse_id,supplier_id,action_type,status) VALUES ($1,$2,$3,$4,'PURCHASE','COMPLETED') RETURNING id", [co, `OP${n}`, wh1, supp]))[0].id as string;
      const rollId = (await q("INSERT INTO fabric_rolls(company_id,barcode,item_id,warehouse_id,length_m,actual_weight_kg,status,entry_basis,intake_operation_id,supplier_id) VALUES ($1,$2,$3,$4,$5,$6,'AVAILABLE',$7,$8,$9) RETURNING id", [co, `R116-${n}`, item, wh1, len, kg, basis, op, supp]))[0].id as string;
      await q("INSERT INTO inventory_movements(company_id,roll_id,movement_type,to_warehouse_id,new_status,reference_type,reference_id) VALUES ($1,$2,'MANUAL_CREATE',$3,'AVAILABLE','INTAKE_OPERATION',$4)", [co, rollId, wh1, op]);
      const slip = (await q("INSERT INTO intake_dispatch_slips(company_id,slip_no,slip_type,warehouse_id,supplier_id,intake_operation_id) VALUES ($1,$2,'PURCHASE',$3,$4,$5) RETURNING id", [co, `DS${n}`, wh1, supp, op]))[0].id as string;
      const line = (await q('INSERT INTO intake_dispatch_slip_lines(slip_id,fabric_roll_id) VALUES ($1,$2) RETURNING id', [slip, rollId]))[0].id as string;
      return { rollId, slip, line, barcode: `R116-${n}` };
    };
    const cut = async (rollId: string, len: number, unit: 'meter' | 'kg' = 'meter') => (await call('POST', '/api/inventory/rolls/cut', { originalRollId: rollId, cutLengthM: len, unit, customerId: cust, deferPricing: true, currencyCode: 'USD' }, 201)).data as { cutLogId: string; cutPiece: { id: string } };
    const price = (x: { slip: string; line: string }, unitPrice: number, basis: 'METER' | 'KG' = 'METER', billableQty: number | null = null, status = 200) => call('PATCH', `/api/intake-dispatch-slips/${x.slip}/lines`, { lines: [{ lineId: x.line, unitPrice, basis, billableQty }] }, status);
    const postInvoice = async (x: { slip: string }) => {
      const r = await raw('POST', `/api/intake-dispatch-slips/${x.slip}/create-purchase-invoice`, {});
      assert.ok(r.statusCode < 300, r.body);
      const id = r.json().data.id as string;
      const [inv] = await q('SELECT i.total_amount::float AS total, l.quantity::float AS qty, l.unit_cost::float AS price FROM purchase_invoices i JOIN purchase_invoice_lines l ON l.invoice_id=i.id WHERE i.id=$1', [id]);
      return { id, ...inv } as { id: string; total: number; qty: number; price: number };
    };
    const supplierCredit = async (invoiceId: string) => Number((await q("SELECT COALESCE(SUM(l.credit),0)::float AS c FROM journal_lines l JOIN journal_entries e ON e.id=l.entry_id WHERE e.company_id=$1 AND e.source_type='PURCHASE_INVOICE' AND e.source_id=$2", [co, invoiceId]))[0].c);
    const edit = (x: { slip: string; line: string }, patch: Record<string, unknown>) => raw('PATCH', `/api/intake-dispatch-slips/${x.slip}/edit`, { reason: 'تصحيح كمية', rolls: [{ lineId: x.line, ...patch }] });

    // C-117 وC-118، حالة سارة: 36 م، قص 6، محاولة جعل الباقي 31، ثم التسعير بـ5
    const a = await receive(36, 9);
    const aCut = await cut(a.rollId, 6);
    for (const patch of [{ lengthM: 31 }, { actualWeightKg: 8 }]) {
      const r = await edit(a, patch);
      assert.ok(r.statusCode >= 400 && r.statusCode < 500, r.body);
      assert.ok(r.body.includes(a.barcode), r.body);
    }
    assert.deepEqual([(await roll(a.rollId)).len, (await roll(a.rollId)).kg], [30, 7.5]);
    const shown = (await call('GET', `/api/intake-dispatch-slips/${a.slip}`)).data.lines[0];
    assert.deepEqual([Number(shown.length_m), Number(shown.received_length_m), Number(shown.received_weight_kg)], [30, 36, 9]);
    await price(a, 5);
    const aInv = await postInvoice(a);
    assert.deepEqual([aInv.total, aInv.qty, aInv.price], [180, 36, 5]);
    assert.equal(await supplierCredit(aInv.id), 180);
    assert.deepEqual([(await roll(a.rollId)).len, (await roll(a.rollId)).cost, (await roll(aCut.cutPiece.id)).cost], [30, 5, 5], 'المخزون لا يتغير، والقطعة تأخذ التكلفة');

    // وزن الفاتورة وزن الاستلام لا الباقي (ملاحظة D-022)، في التفاصيل وشاشة التسعير
    const weights = async (id: string) => [
      (await call('GET', `/api/purchase-invoices/${id}`)).data.lines[0].roll_weight_kg,
      (await call('GET', `/api/purchase-invoices/${id}/pricing-view`)).data.lines[0].weightKg,
    ].map((v) => (v == null ? null : Number(v)));
    assert.deepEqual(await weights(aInv.id), [9, 9]);
    // تعديل سابق حفظ وزن الباقي (7.5) على السطر: لا يُعرض؛ ووزن كتبه المستخدم يبقى
    const savedWeight = async (kg: number) => {
      await q(`UPDATE purchase_invoice_lines SET metadata=COALESCE(metadata,'{}'::jsonb) || jsonb_build_object('weightKg', $2::numeric) WHERE invoice_id=$1`, [aInv.id, kg]);
      return (await call('GET', `/api/purchase-invoices/${aInv.id}`)).data.lines[0].metadata.weightKg ?? null;
    };
    assert.deepEqual([await savedWeight(7.5), await savedWeight(8.8)], [null, 8.8]);

    // توب لم يتحرك: التعديل والتسعير كما كانا
    const b = await receive(20, 5);
    assert.equal((await edit(b, { lengthM: 21 })).statusCode, 200);
    await price(b, 2);
    assert.deepEqual([(await postInvoice(b)).total, (await roll(b.rollId)).len], [42, 21]);

    // السعر بالكيلو بعد القص: الوزن المستلَم
    const c = await receive(40, 10);
    await cut(c.rollId, 10);
    await price(c, 3, 'KG');
    const cInv = await postInvoice(c);
    assert.deepEqual([cInv.total, cInv.qty], [30, 40]);
    assert.equal((await roll(c.rollId)).len, 30);

    assert.deepEqual(await weights(cInv.id), [10, 10]);

    // توب بالوزن قُصّ منه
    const d = await receive(25, 25, 'WEIGHT');
    await cut(d.rollId, 5, 'kg');
    await price(d, 4, 'KG');
    const dInv = await postInvoice(d);
    assert.deepEqual([dInv.total, dInv.qty, (await roll(d.rollId)).len], [100, 25, 20]);

    assert.deepEqual(await weights(dInv.id), [25, 25]);

    // قُصّ كله ووزنه محسوب من العرض والغرام: 12 × 1.5 × 0.15
    const calc = await receive(12, null);
    await q('UPDATE fabric_rolls SET width_cm=150, gsm=150, calculated_weight_kg=2.7 WHERE id=$1', [calc.rollId]);
    await cut(calc.rollId, 12);
    await price(calc, 5);
    assert.deepEqual(await weights((await postInvoice(calc)).id), [2.7, 2.7]);

    // قُصّ كله: يُرحَّل بالمستلَم، وبالكيلو يلزم كتابة الكمية لأن وزنه لا يُعرف
    const e = await receive(12, 3);
    await cut(e.rollId, 12);
    assert.equal((await roll(e.rollId)).len, 0);
    await price(e, 3, 'KG', null, 400);
    await price(e, 5);
    assert.deepEqual([(await postInvoice(e)).total, (await roll(e.rollId)).status], [60, 'SOLD']);

    // إلغاء القص: القطعة تعود منفصلة، والمستلَم يبقى كما كان
    const f = await receive(30, null);
    const fCut = await cut(f.rollId, 10);
    await call('POST', `/api/inventory/rolls/cut/${fCut.cutLogId}/cancel`, { reason: 'قص بالخطأ' });
    await price(f, 1);
    assert.equal((await postInvoice(f)).total, 30);

    // سُعّر قبل القص ورُحّل بعده: الكمية والسعر والتكلفة على المستلَم لا الإجمالي وحده
    const k = await receive(36, null);
    await price(k, 5);
    await cut(k.rollId, 6);
    const kInv = await postInvoice(k);
    assert.deepEqual([kInv.total, kInv.qty, kInv.price, (await roll(k.rollId)).cost], [180, 36, 5, 5]);
    await price(k, 7, 'METER', null, 400); // مُرحَّلة: السعر من الفاتورة

    // مبلغ قديم محفوظ على الباقي (150) يُصحَّح عند الترحيل
    const m = await receive(36, null);
    await cut(m.rollId, 6);
    await price(m, 5);
    await q('UPDATE intake_dispatch_slip_lines SET line_total=150 WHERE id=$1', [m.line]);
    assert.equal((await postInvoice(m)).total, 180);

    // كمية مكتوبة يدوياً تبقى الغالبة للمبلغ
    const o = await receive(36, null);
    await cut(o.rollId, 6);
    await price(o, 5, 'METER', 35);
    assert.deepEqual([(await postInvoice(o)).total], [175]);

    // تعديل أثناء مراجعة الإدخال (ADJUSTMENT بمرجع العملية) ليس خروجاً: الكمية تبقى قابلة للتعديل
    const r1 = await receive(10, null);
    await q("INSERT INTO inventory_movements(company_id,roll_id,movement_type,length_delta_m,reference_type,reference_id) SELECT company_id,id,'ADJUSTMENT',-2,'INTAKE_OPERATION',intake_operation_id FROM fabric_rolls WHERE id=$1", [r1.rollId]);
    assert.equal((await edit(r1, { lengthM: 11 })).statusCode, 200);

    // قص مخزني: المورد يُحاسب على كامل التوب، وإلغاؤه بعد نقل قطعة منه نقلاً مباشراً مرفوض
    const s = await receive(30, null);
    await q("UPDATE fabric_rolls SET batch_no='B116', unit_cost=2 WHERE id=$1", [s.rollId]);
    await call('POST', '/api/stock-cuts', { cuts: [{ rollId: s.rollId, pieces: [10] }] }, 201);
    await price(s, 2);
    assert.equal(Number((await call('GET', `/api/intake-dispatch-slips/${s.slip}`)).data.lines[0].received_length_m), 30);
    const piece = (await q('SELECT id FROM fabric_rolls WHERE cut_from_roll_id=$1', [s.rollId]))[0].id as string;
    await cut(piece, 4);

    // تسعير دفعة استيراد: الأصل 20 والقطعة 10 (قُصّ منها 4) = 30 بلا عدّ مزدوج
    const bulk = await raw('POST', '/api/inventory/rolls/bulk-pricing/finalize-purchase', { batchTag: 'B116', supplierId: supp });
    assert.ok(bulk.statusCode < 300, bulk.body);
    const [bulkInv] = await q("SELECT SUM(l.quantity)::float AS qty, MAX(i.total_amount)::float AS total FROM purchase_invoices i JOIN purchase_invoice_lines l ON l.invoice_id=i.id WHERE l.metadata->>'batchTag'='B116'");
    assert.deepEqual([bulkInv.qty, bulkInv.total], [30, 60]);

    const u = await receive(30, null);
    await call('POST', '/api/stock-cuts', { cuts: [{ rollId: u.rollId, pieces: [10] }] }, 201);
    const [uc] = await q('SELECT dispatch_id AS id FROM stock_cut_lines WHERE original_roll_id=$1 LIMIT 1', [u.rollId]);
    const uPiece = (await q('SELECT id FROM fabric_rolls WHERE cut_from_roll_id=$1', [u.rollId]))[0].id as string;
    await call('POST', `/api/inventory/rolls/${uPiece}/move`, { toWarehouseId: wh2 });
    await q("UPDATE inventory_movements SET created_at=created_at + interval '1 minute' WHERE roll_id=$1 AND movement_type LIKE 'TRANSFER%'", [uPiece]); // الاختبار كله بمعاملة واحدة
    const scVoid = await raw('POST', `/api/stock-cuts/${uc.id}/void`, { reason: 'تجربة إلغاء' });
    assert.ok(scVoid.statusCode >= 400 && scVoid.statusCode < 500, scVoid.body);
    assert.deepEqual([(await roll(u.rollId)).len, (await roll(uPiece)).len], [20, 10]);

    // الفحص: قصّ 30 من 100 ثم أُلغيت النتيجة ثم سُجّلت ثانية: المستلَم 100 دائماً، والدفعة لا تعدّ القطعة مرتين
    const { recordInspectionResult, resetInspectionResult } = await import('../services/inspectionService.js');
    const sendToInspection = async (x: { rollId: string; barcode: string }, no: string) => {
      const disp = (await q("INSERT INTO inspection_dispatches(company_id,dispatch_no,status) VALUES ($1,$2,'IN_PROGRESS') RETURNING id", [co, no]))[0].id as string;
      return (await q("INSERT INTO inspection_dispatch_lines(dispatch_id,company_id,roll_id,barcode,source_type,length_sent_m,line_status) SELECT $1,company_id,id,barcode,'STOCK',length_m,'RECEIVED' FROM fabric_rolls WHERE id=$2 RETURNING id", [disp, x.rollId]))[0].id as string;
    };
    const SPLIT_RESULT = { resultCode: 'SPLIT', goodPieces: [70, 30] };
    const received = async (x: { slip: string }) => Number((await call('GET', `/api/intake-dispatch-slips/${x.slip}`)).data.lines[0].received_length_m);
    const i1 = await receive(100, null);
    const i1Line = await sendToInspection(i1, 'INS1');
    await recordInspectionResult(fakeClient as never, co, adm, i1Line, SPLIT_RESULT);
    assert.deepEqual([(await roll(i1.rollId)).len, await received(i1)], [70, 100]);
    await resetInspectionResult(fakeClient as never, co, adm, i1Line, 'تصحيح النتيجة');
    assert.deepEqual([(await roll(i1.rollId)).len, await received(i1)], [100, 100]);
    assert.equal((await edit(i1, { lengthM: 101 })).statusCode, 200, 'بعد إلغاء النتيجة لا شيء خارج');
    assert.equal((await edit(i1, { lengthM: 100 })).statusCode, 200);
    await recordInspectionResult(fakeClient as never, co, adm, i1Line, SPLIT_RESULT);
    await price(i1, 2);
    assert.deepEqual([(await postInvoice(i1)).total, (await roll(i1.rollId)).len], [200, 70]);

    const bulkTotal = async (tag: string) => {
      const r = await raw('POST', '/api/inventory/rolls/bulk-pricing/finalize-purchase', { batchTag: tag, supplierId: supp });
      assert.ok(r.statusCode < 300, r.body);
      return (await q("SELECT SUM(l.quantity)::float AS qty, MAX(i.total_amount)::float AS total, string_agg(DISTINCT l.unit, ',') AS unit FROM purchase_invoices i JOIN purchase_invoice_lines l ON l.invoice_id=i.id WHERE l.metadata->>'batchTag'=$1", [tag]))[0];
    };
    for (const [tag, reset] of [['BI1', false], ['BI2', true]] as const) {
      const x = await receive(100, null);
      await q('UPDATE fabric_rolls SET batch_no=$2, unit_cost=2 WHERE id=$1', [x.rollId, tag]);
      const line = await sendToInspection(x, `INS-${tag}`);
      await recordInspectionResult(fakeClient as never, co, adm, line, SPLIT_RESULT);
      if (reset) await resetInspectionResult(fakeClient as never, co, adm, line, 'تصحيح النتيجة');
      const b1 = await bulkTotal(tag);
      assert.deepEqual([b1.qty, b1.total], [100, 200], tag);
    }
    // دفعة فيها توب وزن قُصّ منه: كيلو لا متر، وعلى المستلَم
    const w = await receive(25, 25, 'WEIGHT');
    await q("UPDATE fabric_rolls SET batch_no='BW', unit_cost=4 WHERE id=$1", [w.rollId]);
    await cut(w.rollId, 5, 'kg');
    const bw = await bulkTotal('BW');
    assert.deepEqual([bw.qty, bw.total, bw.unit], [25, 100, 'kg']);

    // وحدة غُيّرت بعد خروج شيء: لا يُجمع متر مع كيلو
    const z = await receive(20, null);
    await q("UPDATE fabric_rolls SET batch_no='BZ', unit_cost=1 WHERE id=$1", [z.rollId]);
    await cut(z.rollId, 5);
    const zOp = (await q("INSERT INTO roll_unit_operations(company_id,request_key,target_unit,reason,created_at) VALUES ($1,'k116','KG','تجربة', now() + interval '1 minute') RETURNING id", [co]))[0].id;
    await q("INSERT INTO roll_unit_operation_rolls(operation_id,roll_id,before_data,after_data) VALUES ($1,$2,'{}','{}')", [zOp, z.rollId]);
    assert.equal((await raw('POST', '/api/inventory/rolls/bulk-pricing/finalize-purchase', { batchTag: 'BZ', supplierId: supp })).statusCode, 400);
    await price(z, 1, 'METER', null, 400);

    // C-117 من صفحة التوب: ممنوع قبل ترحيل الإرسالية، ومسموح بعده
    const y = await receive(36, null);
    await cut(y.rollId, 6);
    const put = (body: Record<string, unknown>) => raw('PUT', `/api/inventory/rolls/${y.rollId}`, body);
    assert.equal((await put({ lengthM: 31 })).statusCode, 400);
    assert.equal((await put({ lengthM: 30, notes: 'بلا تغيير كمية' })).statusCode, 200);
    await price(y, 5);
    assert.equal((await postInvoice(y)).total, 180);
    assert.equal((await put({ lengthM: 31 })).statusCode, 200);

    // C-116: النقل المباشر من صفحة التوب
    const g = await receive(20, 5);
    await price(g, 5);
    const gInv = await postInvoice(g);
    await call('POST', `/api/inventory/rolls/${g.rollId}/move`, { toWarehouseId: wh2 });
    const refused = await raw('POST', `/api/purchase-invoices/${gInv.id}/void`, {});
    assert.equal(refused.statusCode, 400, refused.body);
    assert.ok(refused.body.includes(g.barcode), refused.body);
    assert.deepEqual([(await roll(g.rollId)).len, (await roll(g.rollId)).status, (await roll(g.rollId)).warehouse_id], [20, 'AVAILABLE', wh2]);
    const update = (qty: number, unitPrice: number) => raw('PUT', `/api/purchase-invoices/${gInv.id}/confirmed`, {
      invoiceNo: 'AUTO', supplierId: supp, warehouseId: wh1, currencyCode: 'USD', invoiceDate: '2026-12-20', subtotal: qty * unitPrice, discountTotal: 0, taxTotal: 0, totalAmount: qty * unitPrice, paidAmount: 0, remainingAmount: qty * unitPrice,
      lines: [{ fabricRollId: g.rollId, warehouseId: wh1, description: 'قطن', quantity: qty, unit: 'meter', unitPrice, lineTotal: qty * unitPrice, metadata: { materialName: 'قطن', designCode: 'CT-116', weightKg: 5 } }],
    });
    assert.equal((await update(18, 5)).statusCode, 400, 'تغيير كمية توب منقول مرفوض');
    const repriced = await update(20, 6);
    assert.equal(repriced.statusCode, 200, repriced.body);
    assert.deepEqual([(await roll(g.rollId)).len, (await roll(g.rollId)).cost, (await roll(g.rollId)).warehouse_id], [20, 6, wh2], 'السعر يبقى قابلاً للتصحيح والتوب في مستودعه');

    // قص مخزني ثم تعديل كمية الفاتورة والوزن المعروض (وزن الاستلام) كما هو: وزن التوب نفسه لا يصير وزن الاستلام
    const wr = await receive(36, 9);
    await call('POST', '/api/stock-cuts', { cuts: [{ rollId: wr.rollId, pieces: [6] }] }, 201);
    await price(wr, 5);
    const wInv = await postInvoice(wr);
    assert.deepEqual(await weights(wInv.id), [9, 9]);
    const save = async (qty: number, weightKg: number) => {
      const r = await raw('PUT', `/api/purchase-invoices/${wInv.id}/confirmed`, {
        invoiceNo: 'AUTO', supplierId: supp, warehouseId: wh1, currencyCode: 'USD', invoiceDate: '2026-12-20', subtotal: qty * 5, discountTotal: 0, taxTotal: 0, totalAmount: qty * 5, paidAmount: 0, remainingAmount: qty * 5,
        lines: [{ fabricRollId: wr.rollId, warehouseId: wh1, description: 'قطن', quantity: qty, unit: 'meter', unitPrice: 5, lineTotal: qty * 5, metadata: { materialName: 'قطن', designCode: 'CT-116', weightKg } }],
      });
      assert.equal(r.statusCode, 200, r.body);
      const now = await roll(wr.rollId);
      return [now.len, now.kg, (await weights(wInv.id))[0]];
    };
    assert.deepEqual(await save(36, 9), [30, 7.5, 9]);
    assert.deepEqual(await save(30, 9), [30, 7.5, 9]);
    assert.deepEqual(await save(30, 9), [30, 7.5, 9], 'إعادة الحفظ لا تزيد الوزن');
    assert.deepEqual(await save(28, 9), [28, 7, 8.5], 'وزن التوب بنسبة طوله الجديد');
    assert.equal((await save(27, 9))[1], 6.75, 'الوزن المحفوظ على السطر ليس وزناً كتبه المستخدم');
    assert.equal((await save(26, 6))[1], 6, 'وزن كتبه المستخدم يُحفظ');

    // توب لم يُنقل: الإلغاء يعمل
    const h = await receive(8, 2);
    await price(h, 5);
    const hInv = await postInvoice(h);
    await call('POST', `/api/purchase-invoices/${hInv.id}/void`, {});
    assert.deepEqual([(await roll(h.rollId)).len, (await roll(h.rollId)).status], [0, 'INACTIVE']);

    const [gl] = await q('SELECT SUM(l.debit)::float AS d, SUM(l.credit)::float AS c FROM journal_lines l JOIN journal_entries e ON e.id=l.entry_id WHERE e.company_id=$1', [co]);
    assert.ok(Math.abs(gl.d - gl.c) < 0.0001, 'الميزان متوازن');
  } finally {
    await db.query('ROLLBACK').catch(() => undefined);
    setPoolOverrideForTests(null);
    await db.end();
  }
});
