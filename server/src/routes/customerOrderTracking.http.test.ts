import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('order line tracking: split, stage, dates log, reserved qty, prices hidden, permissions, company isolation', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  try {
    await db.query('BEGIN');
    const schema = 'rr_' + randomUUID().replaceAll('-', '');
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET LOCAL search_path TO ${schema},public`);
    const dir = new URL('../db/migrations/', import.meta.url);
    for (const file of (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()) await db.query(await readFile(new URL(file, dir), 'utf8'));
    let sp = 0;
    const fakeClient = {
      query: (sql: string, params?: unknown[]) => {
        const t = String(sql).trim().toUpperCase();
        if (t === 'BEGIN' || t.startsWith('BEGIN ')) return db.query(`SAVEPOINT sp${++sp}`);
        if (t === 'COMMIT') return db.query(`RELEASE SAVEPOINT sp${sp--}`);
        if (t === 'ROLLBACK') return db.query(`ROLLBACK TO SAVEPOINT sp${sp--}`);
        return db.query(sql, params);
      },
      release: () => undefined, on: () => undefined,
    };
    setPoolOverrideForTests({ connect: async () => fakeClient, query: (sql: string, params?: unknown[]) => db.query(sql, params), on: () => undefined });
    const q = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows;
    const co = randomUUID(), user = randomUUID(), box = randomUUID();
    await q("INSERT INTO companies(id,code,name,is_active,default_currency_code) VALUES ($1,'TR','تركيا تجريبي',true,'TRY')", [co]);
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES ($1,$2,'adm','x','admin',true)", [user, co]);
    const wk = randomUUID(), ac = randomUUID(), nobody = randomUUID();
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active,full_name) VALUES ($1,$4,'wk','x','warehouse',true,'موظف مخزن'),($2,$4,'ac','x','accountant',true,'محاسب'),($3,$4,'nb','x','viewer',true,'بلا صلاحيات')", [wk, ac, nobody, co]);
    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    await setCompanyActivationStatus(fakeClient as never, co, { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'T' } as never);
    const { signAuthToken } = await import('../middleware/auth.js');
    const token = signAuthToken({ sub: user, companyId: co, username: 'adm', role: 'admin', permissions: [], isPlatformAdmin: false });
    const { buildApp } = await import('../app.js');
    const app = await buildApp();
    const tok = (id: string, role: string, permissions: string[]) => signAuthToken({ sub: id, companyId: co, username: role, role, permissions, isPlatformAdmin: false });
    const T = { admin: token, wk: tok(wk, 'sales', ['customers.view', 'customers.manage']), ac: tok(ac, 'accountant', ['customers.view']), nb: tok(nobody, 'viewer', []) };
    const as = (who: keyof typeof T) => (method: 'GET' | 'PUT' | 'POST' | 'PATCH', path: string, payload?: unknown) => app.inject({ method, url: path, headers: { authorization: `Bearer ${T[who]}` }, payload: payload as never });
    const cust = randomUUID(), wh = randomUUID(), item = randomUUID();
    await q("INSERT INTO customers(id,company_id,code,name) VALUES ($1,$2,'C1','عميل أ')", [cust, co]);
    await q("INSERT INTO warehouses(id,company_id,code,name) VALUES ($1,$2,'W','مستودع')", [wh, co]);
    await q("INSERT INTO fabric_items(id,company_id,internal_code,name) VALUES ($1,$2,'D1','COMO')", [item, co]);
    const order = (await q("INSERT INTO customer_orders(company_id,order_no,customer_id,status,expected_date) VALUES ($1,'9',$2,'pending_supply','2020-01-01') RETURNING id", [co, cust]))[0].id as string;
    const l1 = (await q("INSERT INTO customer_order_lines(company_id,order_id,line_no,material_name,roll_no,color_name,color_code,length,unit_type,price) VALUES ($1,$2,1,'COMO','1003','أسود','V5',1000,'meter',7) RETURNING id", [co, order]))[0].id as string;
    const l2 = (await q("INSERT INTO customer_order_lines(company_id,order_id,line_no,material_name,roll_no,color_name,length,unit_type) VALUES ($1,$2,2,'COMO','1003','بني',500,'yard') RETURNING id", [co, order]))[0].id as string;
    const roll = (await q("INSERT INTO fabric_rolls(company_id,barcode,item_id,warehouse_id,length_m,status) VALUES ($1,'T1',$2,$3,300,'RESERVED') RETURNING id", [co, item, wh]))[0].id as string;
    await q("INSERT INTO inventory_roll_reservations(company_id,roll_id,reference_type,reference_id,reference_no) VALUES ($1,$2,'CUSTOMER_ORDER_LINE',$3,'9')", [co, roll, l1]);
    const wkc = as('wk'), acc = as('ac'), nb = as('nb'), adm = as('admin');

    assert.equal((await nb('GET', '/api/customer-orders/tracking')).statusCode, 403);
    const list = await wkc('GET', '/api/customer-orders/tracking');
    assert.equal(list.statusCode, 200, list.body);
    const rows = list.json().data.rows as any[];
    assert.equal(rows.length, 2);
    const r1 = rows.find((r) => r.lineId === l1), r2 = rows.find((r) => r.lineId === l2);
    assert.equal(r1.ordered, 1000); assert.equal(r1.reserved, 300); assert.equal(r1.remainingSupply, 700); assert.equal(r1.remainingDelivery, 1000);
    assert.ok(Math.abs(r2.ordered - 457.2) < 0.001, 'الياردة تُحوَّل إلى متر');
    assert.equal(r1.overdue, true, 'الموعد 2020 متأخر');
    assert.equal(r1.price, undefined, 'لا سعر لمن لا يملك orders.price');
    assert.equal(((await adm('GET', '/api/customer-orders/tracking')).json().data.rows as any[]).find((r) => r.lineId === l1).price, 7);

    // توزيع: 400 مخزون + 600 تصنيع مقبول، وتجاوز المطلوب مرفوض، والمحاسب (قراءة فقط) لا يعدّل
    assert.equal((await acc('PUT', `/api/customer-orders/tracking/lines/${l1}`, { stockQty: 400 })).statusCode, 403);
    assert.equal((await wkc('PUT', `/api/customer-orders/tracking/lines/${l1}`, { stockQty: 400, manufactureQty: 600, stage: 'AWAIT_WEAVING', priority: 'URGENT' })).statusCode, 200);
    assert.equal((await wkc('PUT', `/api/customer-orders/tracking/lines/${l1}`, { stockQty: 400, manufactureQty: 700 })).statusCode, 400);
    // الجاهزية الفعلية تُسجَّل عند بلوغ «جاهز بالمخزون» وتُمسح عند الرجوع
    assert.equal((await q('SELECT actual_ready_date FROM customer_order_line_tracking WHERE line_id=$1', [l1]))[0].actual_ready_date, null);
    assert.equal((await wkc('PUT', `/api/customer-orders/tracking/lines/${l1}`, { stockQty: 400, manufactureQty: 600, stage: 'READY_IN_STOCK' })).statusCode, 200);
    assert.ok((await q('SELECT actual_ready_date FROM customer_order_line_tracking WHERE line_id=$1', [l1]))[0].actual_ready_date, 'سُجّل تاريخ الجاهزية الفعلية');
    assert.equal((await wkc('PUT', `/api/customer-orders/tracking/lines/${l1}`, { stockQty: 400, manufactureQty: 600, stage: 'FINISHING' })).statusCode, 200);
    assert.equal((await q('SELECT actual_ready_date FROM customer_order_line_tracking WHERE line_id=$1', [l1]))[0].actual_ready_date, null, 'يُمسح عند الرجوع');
    assert.equal((await wkc('PUT', `/api/customer-orders/tracking/lines/${l1}`, { stockQty: 400, manufactureQty: 600, stage: 'AWAIT_WEAVING' })).statusCode, 200);
    const after = ((await wkc('GET', '/api/customer-orders/tracking')).json().data.rows as any[]).find((r) => r.lineId === l1);
    assert.equal(after.manufactureQty, 600); assert.equal(after.stage, 'AWAIT_WEAVING'); assert.equal(after.stageConfirmed, false); assert.equal(after.priority, 'URGENT'); assert.equal(after.unassigned, 0);
    // أول موعد بلا سبب مقبول؛ تعديله لاحقاً يتطلب سبباً ويُسجَّل
    assert.equal((await wkc('PUT', `/api/customer-orders/tracking/lines/${l1}`, { expectedReadyDate: '2030-01-10' })).statusCode, 200);
    assert.equal((await wkc('PUT', `/api/customer-orders/tracking/lines/${l1}`, { expectedReadyDate: '2030-02-10' })).statusCode, 400);
    assert.equal((await wkc('PUT', `/api/customer-orders/tracking/lines/${l1}`, { expectedReadyDate: '2030-02-10', reason: 'تأخر نسيج' })).statusCode, 200);
    const log = (await wkc('GET', `/api/customer-orders/tracking/lines/${l1}/log`)).json().data as any[];
    const d = log.find((e) => e.field === 'expected_ready_date' && e.reason === 'تأخر نسيج');
    assert.equal(d.old_value, '2030-01-10'); assert.equal(d.new_value, '2030-02-10');
    // مرشحات
    assert.equal(((await wkc('GET', '/api/customer-orders/tracking?needsManufacture=true')).json().data.rows as any[]).length, 1);
    assert.equal(((await wkc('GET', '/api/customer-orders/tracking?stage=AWAIT_WEAVING')).json().data.rows as any[]).length, 1);
    assert.equal(((await wkc('GET', '/api/customer-orders/tracking?q=%D8%A8%D9%86%D9%8A')).json().data.rows as any[]).length, 1);
    // التتبع لا ينشئ حجزاً ولا حركة مخزون
    assert.equal((await q("SELECT COUNT(*)::int n FROM inventory_roll_reservations WHERE company_id=$1", [co]))[0].n, 1);
    // عزل الشركات: بند شركة أخرى غير موجود
    const co2 = randomUUID();
    await q("INSERT INTO companies(id,code,name,is_active,default_currency_code) VALUES ($1,'X2','أخرى',true,'USD')", [co2]);
    assert.equal((await wkc('PUT', `/api/customer-orders/tracking/lines/${randomUUID()}`, { stockQty: 1 })).statusCode, 404);
    // سماحية: عميل 5%، بند مطلوبه 290 وحجزه 300 → ضمن السماحية؛ بدونها خارجها
    await q("UPDATE customer_orders SET status='pending_supply' WHERE id=$1", [order]);
    const l3 = (await q("INSERT INTO customer_order_lines(company_id,order_id,line_no,material_name,roll_no,color_name,length,unit_type) VALUES ($1,$2,3,'COMO','1003','زيتي',290,'meter') RETURNING id", [co, order]))[0].id as string;
    const roll3 = (await q("INSERT INTO fabric_rolls(company_id,barcode,item_id,warehouse_id,length_m,status) VALUES ($1,'T3',$2,$3,300,'RESERVED') RETURNING id", [co, item, wh]))[0].id as string;
    await q("INSERT INTO inventory_roll_reservations(company_id,roll_id,reference_type,reference_id,reference_no) VALUES ($1,$2,'CUSTOMER_ORDER_LINE',$3,'9')", [co, roll3, l3]);
    const row3 = async () => ((await wkc('GET', '/api/customer-orders/tracking')).json().data.rows as any[]).find((r) => r.lineId === l3);
    assert.equal((await row3()).outOfTolerance, true);
    await q("UPDATE customers SET order_tolerance_pct=5 WHERE id=$1", [cust]);
    assert.equal((await row3()).outOfTolerance, false); assert.equal((await row3()).tolerancePct, 5);
    assert.equal((await wkc('PUT', `/api/customer-orders/tracking/lines/${l3}`, { tolerancePct: 0 })).statusCode, 200);
    assert.equal((await row3()).outOfTolerance, true, 'سماحية البند تتقدّم على العميل');
    assert.equal((await wkc('PUT', `/api/customer-orders/tracking/lines/${l3}`, { tolerancePct: 60 })).statusCode, 400);
    // إغلاق المتبقي: بلا سبب مرفوض، والمتبقي خارج السماحية مرفوض
    assert.equal((await wkc('POST', `/api/customer-orders/tracking/lines/${l3}/close-remainder`, {})).statusCode, 400);
    assert.equal((await wkc('POST', `/api/customer-orders/tracking/lines/${l3}/close-remainder`, { reason: 'اتفاق مع العميل' })).statusCode, 409);
    // تسليم 285 من 290 (فاتورة معتمدة) بسماحية 5% → المتبقي 5 ≤ 14.5 فيُغلق بسبب
    await q("UPDATE customer_order_line_tracking SET tolerance_pct=5 WHERE line_id=$1", [l3]);
    const inv = (await q("INSERT INTO sales_invoices(company_id,invoice_no,customer_id,document_status,customer_order_id) VALUES ($1,'INV1',$2,'CONFIRMED',$3) RETURNING id", [co, cust, order]))[0].id as string;
    await q("INSERT INTO sales_invoice_lines(company_id,invoice_id,line_no,quantity,unit,customer_order_line_id) VALUES ($1,$2,1,285,'meter',$3)", [co, inv, l3]);
    assert.equal((await row3()).remainingDelivery, 5);
    assert.equal((await wkc('POST', `/api/customer-orders/tracking/lines/${l3}/close-remainder`, { reason: 'اتفاق مع العميل' })).statusCode, 200);
    const closed = await row3();
    assert.equal(closed.remainingDelivery, 0); assert.equal(closed.cancelledQty, 5); assert.equal(closed.closedRemainderReason, 'اتفاق مع العميل');
    assert.equal((await wkc('POST', `/api/customer-orders/tracking/lines/${l3}/close-remainder`, { reason: 'مرة ثانية' })).statusCode, 409);
    // إلغاء جزئي لكمية بند: لا يقل عن المحجوز، ويخفّض توزيع التصنيع، ويُستعاد بسبب
    const CQ = (id: string, body: unknown) => wkc('POST', `/api/customer-orders/tracking/lines/${id}/cancel-qty`, body);
    assert.equal((await CQ(l1, { qty: 100 })).statusCode, 400, 'السبب إلزامي');
    assert.equal((await CQ(l1, { qty: 750, reason: 'العميل خفّض الكمية' })).statusCode, 409, 'أقل من المحجوز 300');
    assert.equal((await CQ(l1, { qty: 200, reason: 'العميل خفّض الكمية' })).statusCode, 200);
    let c1 = ((await wkc('GET', '/api/customer-orders/tracking')).json().data.rows as any[]).find((r) => r.lineId === l1);
    assert.equal(c1.cancelledQty, 200); assert.equal(c1.manufactureQty + c1.stockQty <= 800, true); assert.equal(c1.remainingDelivery, 800);
    assert.equal((await CQ(l1, { qty: 500, reason: 'استعادة', restore: true })).statusCode, 409);
    assert.equal((await CQ(l1, { qty: 200, reason: 'عاد العميل', restore: true })).statusCode, 200);
    c1 = ((await wkc('GET', '/api/customer-orders/tracking')).json().data.rows as any[]).find((r) => r.lineId === l1);
    assert.equal(c1.cancelledQty, 0);
    // سماحية العميل
    const TOL = (id: string, pct: number | null) => wkc('POST', `/api/customer-orders/customer-tolerance/${id}`, { pct });
    assert.equal((await TOL(cust, 4)).statusCode, 200); assert.equal((await TOL(cust, 60)).statusCode, 400);
    assert.equal(Number((await q('SELECT order_tolerance_pct t FROM customers WHERE id=$1', [cust]))[0].t), 4);
    // سماحية العميل تُقرأ، والتصنيع الخارجي المرتبط للقراءة (فارغ هنا)
    const gt = await wkc('GET', `/api/customer-orders/customer-tolerance/${cust}`);
    assert.equal(gt.statusCode, 200); assert.equal(gt.json().data.pct, 4);
    const ex = await wkc('GET', `/api/customer-orders/tracking/lines/${l1}/external-jobs`);
    assert.equal(ex.statusCode, 200); assert.deepEqual(ex.json().data.rows, []);
    // إثبات تسليم مستقل: لا يغيّر المسلّم المحاسبي، ويظهر كفرق بلا فاتورة، ولا يتجاوز المسموح، ويُلغى بسبب
    const DC = (body: unknown) => wkc('POST', `/api/customer-orders/tracking/lines/${l1}/deliveries`, body);
    assert.equal((await DC({ qty: 300 })).statusCode, 409, 'قرار بشير: لا تسليم قبل اعتماد الفاتورة (من الخادم)');
    const inv2 = (await q("INSERT INTO sales_invoices(company_id,invoice_no,customer_id,document_status,customer_order_id) VALUES ($1,'INV2',$2,'DRAFT',$3) RETURNING id", [co, cust, order]))[0].id as string;
    await q("INSERT INTO sales_invoice_lines(company_id,invoice_id,line_no,quantity,unit,customer_order_line_id) VALUES ($1,$2,1,300,'meter',$3)", [co, inv2, l1]);
    assert.equal((await DC({ qty: 100 })).statusCode, 409, 'فاتورة مسودة لا تكفي');
    await q("UPDATE sales_invoices SET document_status='CONFIRMED' WHERE id=$1", [inv2]);
    assert.equal((await DC({ qty: 350 })).statusCode, 409, 'أكثر من المفوتر المعتمد');
    const dRes = await DC({ qty: 200, note: 'استلمها العميل' });
    assert.equal(dRes.statusCode, 200);
    assert.equal((await DC({ qty: 150 })).statusCode, 409, 'المتاح 100 فقط');
    assert.equal((await DC({ qty: 100 })).statusCode, 200, 'تسليم جزئي ثانٍ للمفوتر');
    assert.equal((await DC({ qty: 5000 })).statusCode, 409, 'يتجاوز المسموح');
    let d1 = ((await wkc('GET', '/api/customer-orders/tracking')).json().data.rows as any[]).find((r) => r.lineId === l1);
    assert.equal(d1.deliveredConfirmed, 300); assert.equal(d1.delivered, 300); assert.equal(d1.deliveredNotInvoiced, 0);
    const dId = dRes.json().data.id as string;
    assert.equal((await wkc('POST', `/api/customer-orders/tracking/deliveries/${dId}/void`, {})).statusCode, 400, 'السبب إلزامي');
    assert.equal((await wkc('POST', `/api/customer-orders/tracking/deliveries/${dId}/void`, { reason: 'إدخال خاطئ' })).statusCode, 200);
    d1 = ((await wkc('GET', '/api/customer-orders/tracking')).json().data.rows as any[]).find((r) => r.lineId === l1);
    assert.equal(d1.deliveredConfirmed, 100);
    assert.equal((await wkc('GET', `/api/customer-orders/tracking/lines/${l1}/deliveries`)).json().data.length, 2);
    // روابط المشاركة العامة: قراءة فقط، بلا عميل ولا أسعار، تُلغى وتنتهي
    const SL = (who: ReturnType<typeof as>, body: unknown) => who('POST', `/api/customer-orders/tracking/orders/${order}/share-links`, body);
    assert.equal((await SL(acc, {})).statusCode, 403, 'العرض فقط لا ينشئ رابطاً');
    assert.equal((await SL(wkc, { days: 99 })).statusCode, 400);
    const sl = await SL(wkc, { days: 7 });
    assert.equal(sl.statusCode, 200);
    const shareToken = sl.json().data.token as string;
    const pub = await app.inject({ method: 'GET', url: `/api/public/order-status/${shareToken}` });
    assert.equal(pub.statusCode, 200);
    const pj = JSON.stringify(pub.json());
    assert.equal(pj.includes('عميل أ'), false, 'لا اسم عميل'); assert.equal(pj.includes('unitPrice'), false, 'لا أسعار'); assert.equal(pj.includes('"7"'), false);
    assert.equal(pub.json().data.lines.length >= 2, true);
    assert.equal((await app.inject({ method: 'GET', url: '/api/public/order-status/not-a-token' })).statusCode, 404);
    const linkId = sl.json().data.id as string;
    assert.equal((await wkc('GET', `/api/customer-orders/tracking/orders/${order}/share-links`)).json().data[0].viewCount, 1);
    assert.equal((await wkc('POST', `/api/customer-orders/tracking/share-links/${linkId}/revoke`, {})).statusCode, 200);
    assert.equal((await app.inject({ method: 'GET', url: `/api/public/order-status/${shareToken}` })).statusCode, 404, 'ملغى');
    const sl2 = await SL(wkc, { days: 1 });
    await q("UPDATE order_share_links SET expires_at=now()-interval '1 minute' WHERE id=$1", [sl2.json().data.id]);
    assert.equal((await app.inject({ method: 'GET', url: `/api/public/order-status/${sl2.json().data.token}` })).statusCode, 404, 'منتهٍ');
    // اختيار الحقول الظاهرة (قرار بشير): الافتراضي بلا عميل/أسعار؛ الأسعار تحتاج orders.price؛ لا تكلفة أبداً
    assert.equal((await SL(wkc, { fields: { prices: true } })).statusCode, 403, 'الأسعار تحتاج صلاحية التسعير');
    assert.equal((await SL(wkc, { fields: { bogus: true } })).statusCode, 400, 'حقل غير معروف');
    const slF = await SL(adm, { days: 3, fields: { customerName: true, prices: true, quantities: false } });
    assert.equal(slF.statusCode, 200);
    const pf = (await app.inject({ method: 'GET', url: `/api/public/order-status/${slF.json().data.token}` })).json().data;
    assert.equal(pf.customerName, 'عميل أ'); assert.equal(pf.lines[0].unitPrice, 7); assert.equal(pf.lines[0].lineTotal, 7000); assert.equal(pf.grandTotal, 7000);
    assert.equal('ordered' in pf.lines[0], false, 'الكميات مخفية عند عدم اختيارها');
    const pfJson = JSON.stringify(pf);
    for (const bad of ['cost', 'margin', 'note', 'salesName', 'followUp', 'supplier']) assert.equal(pfJson.toLowerCase().includes(bad.toLowerCase()), false, `لا يظهر ${bad}`);
    const slD = JSON.stringify((await app.inject({ method: 'GET', url: `/api/public/order-status/${(await SL(wkc, {})).json().data.token}` })).json());
    assert.equal(slD.includes('unitPrice'), false); assert.equal(slD.includes('عميل أ'), false);
    // إغلاق الطلبية يمنع التعديل
    // ── خطة تأمين البند (مختلط): مصادر متعددة لنفس الكمية دون تكرار، وبلا حجز أو حركة مخزنية
    const SRC = `/api/customer-orders/tracking/lines/${l1}/sourcing`;
    const invBefore = Number((await q('SELECT COUNT(*) n FROM inventory_movements', []))[0].n), resBefore = Number((await q("SELECT COUNT(*) n FROM fabric_rolls WHERE status='RESERVED'", []))[0].n);
    assert.equal((await acc('PUT', SRC, { items: [{ method: 'READY_STOCK', qty: 100 }] })).statusCode, 403, 'الاطلاع فقط لا يعدّل');
    assert.equal((await wkc('PUT', SRC, { items: [{ method: 'READY_STOCK', qty: 600 }, { method: 'MANUFACTURE', qty: 500 }] })).statusCode, 400, 'يتجاوز الكمية المطلوبة');
    assert.equal((await wkc('PUT', SRC, { items: [{ method: 'READY_STOCK', qty: 100 }, { method: 'READY_STOCK', qty: 50 }] })).statusCode, 400, 'طريقة مكررة');
    assert.equal((await wkc('PUT', SRC, { items: [{ method: 'MANUFACTURE', qty: 100, supplierId: randomUUID() }] })).statusCode, 400, 'مورد لغير الشراء');
    const put = await wkc('PUT', SRC, { items: [{ method: 'READY_STOCK', qty: 200 }, { method: 'RAW_STOCK', qty: 300, expectedDate: '2030-03-01' }, { method: 'MANUFACTURE', qty: 400 }, { method: 'EXTERNAL_PURCHASE', qty: 50, arrivalForm: 'RAW' }] });
    assert.equal(put.statusCode, 200, put.body);
    assert.equal(put.json().data.planned.total, 950);
    assert.equal(put.json().data.unplannedM, 50, 'المتبقي غير المخطط');
    const trk = ((await wkc('GET', '/api/customer-orders/tracking')).json().data.rows as any[]).find((r) => r.lineId === l1);
    assert.equal(trk.stockQty, 200); assert.equal(trk.manufactureQty, 750, 'الخام+التصنيع+الشراء تُحتسب غير جاهزة');
    assert.equal(Number((await q('SELECT COUNT(*) n FROM inventory_movements', []))[0].n), invBefore, 'لا حركات مخزنية');
    assert.equal(Number((await q("SELECT COUNT(*) n FROM fabric_rolls WHERE status='RESERVED'", []))[0].n), resBefore, 'لا حجز تلقائي');
    assert.equal((await wkc('PUT', SRC, { items: [{ method: 'READY_STOCK', qty: 200 }, { method: 'RAW_STOCK', qty: 300 }, { method: 'MANUFACTURE', qty: 400 }, { method: 'EXTERNAL_PURCHASE', qty: 50, arrivalForm: 'RAW' }] })).statusCode, 200, 'إعادة الحفظ آمنة');
    assert.equal(Number((await q('SELECT COUNT(*) n FROM customer_order_line_sources WHERE line_id=$1', [l1]))[0].n), 4, 'لا تكرار للصفوف');
    assert.equal((await wkc('GET', SRC)).json().data.planned.items.length, 4);
    assert.equal((await wkc('PUT', SRC, { items: [] })).statusCode, 200, 'مسح الخطة');
    assert.equal((await wkc('GET', SRC)).json().data.unplannedM, 1000);
    // ── طلب تصنيع من البند للمكتب الفني: بلا بطاقة مواصفات، طلب مفتوح واحد، والمواصفات من المكتب الفني فقط
    const REQ = `/api/customer-orders/tracking/lines/${l1}/requests`;
    const mvBefore = Number((await q('SELECT COUNT(*) n FROM inventory_movements', []))[0].n), woBefore = Number((await q('SELECT COUNT(*) n FROM manufacturing_work_orders', []))[0].n);
    assert.equal((await acc('POST', REQ, { kind: 'MANUFACTURE', qtyM: 100 })).statusCode, 403);
    assert.equal((await wkc('POST', REQ, { kind: 'MANUFACTURE', qtyM: 5000 })).statusCode, 400, 'يتجاوز كمية البند');
    const rq = await wkc('POST', REQ, { kind: 'MANUFACTURE', qtyM: 400, note: 'عاجل' });
    assert.equal(rq.statusCode, 200, rq.body);
    const rqId = rq.json().data.id as string;
    assert.equal((await wkc('POST', REQ, { kind: 'MANUFACTURE', qtyM: 400 })).json().data.duplicate, true, 'لا تكرار');
    assert.equal((await wkc('GET', REQ)).json().data.length, 1);
    assert.equal((await wkc('POST', `/api/customer-orders/tracking/requests/${rqId}/state`, { state: 'IN_PROGRESS' })).statusCode, 409, 'لا تنفيذ قبل المواصفات');
    assert.equal((await wkc('POST', `/api/sample-work/order-requests/${rqId}/spec`, { techNote: 'x' })).statusCode, 403, 'المبيعات لا تحدد المواصفات');
    assert.equal((await adm('POST', `/api/sample-work/order-requests/${rqId}/spec`, {})).statusCode, 400, 'مواصفات فارغة');
    assert.equal((await adm('POST', `/api/sample-work/order-requests/${rqId}/spec`, { techNote: 'تويل 180 غرام، عرض 150' })).statusCode, 200);
    assert.equal((await wkc('GET', REQ)).json().data[0].state, 'SPEC_READY');
    assert.equal((await wkc('POST', `/api/customer-orders/tracking/requests/${rqId}/state`, { state: 'IN_PROGRESS' })).statusCode, 200);
    assert.equal((await wkc('POST', `/api/customer-orders/tracking/requests/${rqId}/state`, { state: 'CANCELLED' })).statusCode, 400, 'إلغاء بلا سبب');
    assert.equal(Number((await q('SELECT COUNT(*) n FROM inventory_movements', []))[0].n), mvBefore, 'لا حركات مخزنية');
    assert.equal(Number((await q('SELECT COUNT(*) n FROM manufacturing_work_orders', []))[0].n), woBefore, 'لا أوامر إنتاج تلقائية');
    // ── ملخص مسار التجهيز (بلا مصنعية: كل الكميات صفر، والمؤمَّن = المحجوز + المسلَّم فقط)
    const fin = await wkc('GET', `/api/customer-orders/tracking/lines/${l1}/finishing`);
    assert.equal(fin.statusCode, 200, fin.body);
    assert.equal(fin.json().data.summary.sentM, 0); assert.equal(fin.json().data.summary.targetM, 1000);
    assert.equal((await wkc('GET', `/api/customer-orders/tracking/lines/${randomUUID()}/finishing`)).statusCode, 404);
    await q("UPDATE customer_orders SET status='cancelled' WHERE id=$1", [order]);
    assert.equal((await wkc('PUT', `/api/customer-orders/tracking/lines/${l1}`, { priority: 'LOW' })).statusCode, 409);
  } finally {
    setPoolOverrideForTests(null as never);
    await db.query('ROLLBACK').catch(() => undefined);
    await db.end();
  }
});
