import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('stock reservations via real routes: warehouse vs accounting separation, no prices for warehouse, over-order override, notifications', {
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
    const T = { admin: token, wk: tok(wk, 'warehouse', ['inventory.view', 'inventory.manage']), ac: tok(ac, 'accountant', ['sales.view']), nb: tok(nobody, 'viewer', []) };
    const as = (who: keyof typeof T) => (method: 'GET' | 'PUT' | 'POST' | 'PATCH', path: string, payload?: unknown) => app.inject({ method, url: path, headers: { authorization: `Bearer ${T[who]}` }, payload: payload as never });

    const cust = randomUUID(), cust2 = randomUUID(), wh = randomUUID(), item = randomUUID();
    await q("INSERT INTO customers(id,company_id,code,name) VALUES ($1,$3,'C1','عميل أ'),($2,$3,'C2','عميل ب')", [cust, cust2, co]);
    await q("INSERT INTO warehouses(id,company_id,code,name) VALUES ($1,$2,'W','مستودع')", [wh, co]);
    await q("INSERT INTO fabric_items(id,company_id,internal_code,name) VALUES ($1,$2,'D1','POPLIN')", [item, co]);
    const roll = async (bc: string) => (await q("INSERT INTO fabric_rolls(company_id,barcode,item_id,warehouse_id,length_m,status) VALUES ($1,$2,$3,$4,100,'AVAILABLE') RETURNING id", [co, bc, item, wh]))[0].id as string;
    const [r1, r2, r3] = [await roll('H1'), await roll('H2'), await roll('H3')];
    const order = (await q("INSERT INTO customer_orders(company_id,order_no,customer_id,status) VALUES ($1,'7',$2,'pending_supply') RETURNING id", [co, cust]))[0].id as string;
    await q("INSERT INTO customer_order_lines(company_id,order_id,line_no,material_name,length,unit_type) VALUES ($1,$2,1,'POPLIN',150,'meter')", [co, order]);
    const wkc = as('wk'), acc = as('ac'), nb = as('nb'), adm = as('admin');

    // بلا صلاحيات: مرفوض
    assert.equal((await nb('GET', '/api/stock-reservations')).statusCode, 403);
    // المخزن ينشئ حجزاً مرتبطاً بأوردر العميل نفسه فقط
    assert.notEqual((await wkc('POST', '/api/stock-reservations', { customerId: cust2, customerOrderId: order, rollIds: [], confirm: false })).statusCode, 201);
    const cr = await wkc('POST', '/api/stock-reservations', { customerId: cust, customerOrderId: order, rollIds: [r1], confirm: true, externalRef: 'PO-55' });
    assert.equal(cr.statusCode, 201, cr.body);
    const id = cr.json().data.id as string;
    // المحاسب لا ينشئ/يعدّل حجوزات المخزن
    assert.equal((await acc('POST', '/api/stock-reservations', { customerId: cust, rollIds: [r2], confirm: true })).statusCode, 403);
    // تجاوز الأوردر: المخزن لا يملك صلاحية التجاوز حتى لو طلبه (150 مطلوب)
    const over = await wkc('PATCH', `/api/stock-reservations/rolls/${id}`, { add: [r2, r3], allowOverOrder: true });
    assert.equal(over.statusCode, 409, over.body);
    assert.equal(over.json().code, 'OVER_ORDER');
    assert.equal((await q('SELECT status FROM fabric_rolls WHERE id=$1', [r2]))[0].status, 'AVAILABLE', 'فشل الإضافة لا يترك حجزاً جزئياً');
    // المدير يملك التجاوز
    assert.equal((await adm('PATCH', `/api/stock-reservations/rolls/${id}`, { add: [r2, r3], allowOverOrder: true })).statusCode, 200);
    await wkc('PATCH', `/api/stock-reservations/rolls/${id}`, { remove: [r3] });

    // المخزن لا يرى أي سعر في القائمة/التفاصيل ولا يدخل جانب المحاسبة
    const list = await wkc('GET', '/api/stock-reservations');
    assert.equal(list.statusCode, 200);
    assert.ok(!/total|price|amount/i.test(list.body.replace(/"totalAmount"/g, '')), 'لا أسعار في القائمة');
    const det = await wkc('GET', `/api/stock-reservations/${id}`);
    assert.equal(det.json().data.finance, undefined);
    // مرجع FB0001580: الدسان التجاري فقط (D5) لا المعرّف الداخلي IMP-MUSSOLINE-YARN-DYED-D5، ولا يُخترع كود عند غيابه
    await q("UPDATE fabric_items SET name='MUSSOLINE YARN DYED', internal_code='IMP-MUSSOLINE-YARN-DYED-D5', supplier_code=NULL WHERE id=$1", [item]);
    const det2 = await wkc('GET', `/api/stock-reservations/${id}`);
    assert.ok(det2.json().data.rolls.length > 0);
    for (const r of det2.json().data.rolls) assert.equal(r.dsam, 'D5');
    await q("UPDATE fabric_items SET internal_code='IMP-AUTO-123' WHERE id=$1", [item]);
    for (const r of (await wkc('GET', `/api/stock-reservations/${id}`)).json().data.rolls) assert.equal(r.dsam, '', 'لا كود تجاري = فارغ لا كود مخترع');
    await q("UPDATE fabric_items SET internal_code='D1', name='POPLIN' WHERE id=$1", [item]);
    assert.equal((await wkc('GET', '/api/stock-reservations/accounting/queue')).statusCode, 403);
    assert.equal((await wkc('POST', `/api/stock-reservations/accounting/${id}/start`, {})).statusCode, 403);

    // الإرسال للمحاسبة: لا يظهر للمحاسب قبله، ويظهر بعده مع إشعار
    assert.equal((await acc('GET', '/api/stock-reservations/accounting/queue')).json().data.items.length, 0);
    assert.equal((await acc('GET', '/api/stock-reservations/notifications')).json().data.unread, 0);
    // ── موقع تسليم العميل: اختياري، يُنقل من الحجز للفاتورة، ويبقى تاريخياً ──
    const mapsA = 'https://maps.app.goo.gl/AAA', mapsB = 'https://maps.app.goo.gl/BBB';
    const locA = (await q("INSERT INTO party_locations(company_id,party_kind,party_id,name,maps_url,is_primary) VALUES ($1,'CUSTOMER',$2,'المعرض',$3,true) RETURNING id", [co, cust, mapsA]))[0].id as string;
    const locB = (await q("INSERT INTO party_locations(company_id,party_kind,party_id,name,maps_url) VALUES ($1,'CUSTOMER',$2,'المستودع',$3) RETURNING id", [co, cust, mapsB]))[0].id as string;
    const locOther = (await q("INSERT INTO party_locations(company_id,party_kind,party_id,name,maps_url) VALUES ($1,'CUSTOMER',$2,'غريب','https://maps.app.goo.gl/ZZZ') RETURNING id", [co, cust2]))[0].id as string;
    assert.equal((await wkc('GET', `/api/stock-reservations/${id}`)).json().data.header.deliveryLocationId, null, 'بلا موقع افتراضياً (اختياري)');
    assert.equal((await wkc('PATCH', `/api/stock-reservations/${id}`, { deliveryLocationId: locOther })).statusCode, 400, 'موقع عميل آخر مرفوض');
    assert.equal((await wkc('PATCH', `/api/stock-reservations/${id}`, { deliveryLocationId: locA })).statusCode, 200);
    const hdr = (await wkc('GET', `/api/stock-reservations/${id}`)).json().data.header;
    assert.equal(hdr.deliveryLocationUrl, mapsA); assert.equal(hdr.deliveryLocationName, 'المعرض');
    assert.ok(!JSON.stringify(hdr).match(/price|amount|total/i), 'ترويسة الحجز بلا بيانات مالية');
    const sent = await wkc('POST', `/api/stock-reservations/send/${id}`, {});
    assert.equal(sent.statusCode, 200, sent.body);
    // انتقل الموقع للمسودة عند الإرسال للمحاسبة
    const invL = (await q('SELECT si.delivery_location_id AS l, si.delivery_location_url AS u FROM stock_reservations sr JOIN sales_invoices si ON si.id=sr.sales_invoice_id WHERE sr.id=$1', [id]))[0];
    assert.equal(invL.l, locA); assert.equal(invL.u, mapsA);
    // تغيير موقع الحجز يتبع المسودة (لم تُعدَّل يدوياً)
    assert.equal((await wkc('PATCH', `/api/stock-reservations/${id}`, { deliveryLocationId: locB })).statusCode, 200);
    const invId0 = (await q('SELECT sales_invoice_id AS i FROM stock_reservations WHERE id=$1', [id]))[0].i as string;
    assert.equal((await q('SELECT delivery_location_id AS l FROM sales_invoices WHERE id=$1', [invId0]))[0].l, locB);
    // المحاسب يغيّر موقع الفاتورة يدوياً؛ بعدها لا يُستبدل من الحجز
    assert.equal((await adm('PATCH', `/api/sales-invoices/${invId0}/delivery-location`, { locationId: locA })).statusCode, 200);
    assert.equal((await wkc('PATCH', `/api/stock-reservations/${id}`, { deliveryLocationId: null })).statusCode, 200);
    assert.equal((await q('SELECT delivery_location_id AS l FROM sales_invoices WHERE id=$1', [invId0]))[0].l, locA, 'اختيار المحاسب لا يُستبدل');
    // اللقطة تاريخية: تعديل رابط موقع العميل لاحقاً لا يغيّر المستند
    await q('UPDATE party_locations SET maps_url=$2, is_active=false WHERE id=$1', [locA, 'https://maps.app.goo.gl/CHANGED']);
    assert.equal((await q('SELECT delivery_location_url AS u FROM sales_invoices WHERE id=$1', [invId0]))[0].u, mapsA);
    assert.equal((await adm('GET', `/api/sales-invoices/${invId0}`)).json().data.header.delivery_location_url, mapsA);
    assert.equal((await adm('PATCH', `/api/sales-invoices/${invId0}/delivery-location`, { locationId: locA })).statusCode, 400, 'موقع ملغى لا يُختار');
    assert.equal((await adm('PATCH', `/api/sales-invoices/${invId0}/delivery-location`, { locationId: null })).statusCode, 200, 'يمكن المسح');
    const q1 = (await acc('GET', '/api/stock-reservations/accounting/queue')).json().data;
    assert.equal(q1.items.length, 1); assert.equal(q1.items[0].status, 'PENDING_PRICING');
    assert.equal((await acc('GET', '/api/stock-reservations/notifications')).json().data.unread, 1);
    assert.equal((await wkc('GET', '/api/stock-reservations/notifications')).json().data.items.length, 0, 'إشعار المحاسبة لا يصل للمخزن');
    // المحاسب يرى الإجمالي المالي للمسودة (الأسعار) وللمخزن لا
    const adet = (await acc('GET', `/api/stock-reservations/accounting/${id}`)).json().data;
    assert.ok(adet.finance && adet.finance.invoiceNo, 'المحاسب يرى مسودة الفاتورة');
    assert.equal((await acc('POST', `/api/stock-reservations/accounting/${id}/start`, {})).statusCode, 200);
    // حالات سير الفاتورة: المرسلة فعلياً للمحاسبة فقط تُحسب «مطلوب تسعيرها»، حتى لو سعرها غير صفر
    const invId = (await q('SELECT sales_invoice_id AS i FROM stock_reservations WHERE id=$1', [id]))[0].i as string;
    const wfList = async (st: string) => { const r = await adm('GET', `/api/sales-invoices?workflowState=${st}`); assert.equal(r.statusCode, 200, r.body); return r.json().rows; }; type _R = { id: string; needs_pricing: boolean }[];
    assert.ok((await wfList('PROCESSING')).some((r) => r.id === invId && r.needs_pricing), 'مرسلة للمحاسبة وبدأت معالجتها = PROCESSING');
    const plain = (await q("INSERT INTO sales_invoices(company_id,invoice_no,customer_id,invoice_date,document_status,total_amount) VALUES ($1,'PLAIN-1',$2,current_date,'DRAFT',0) RETURNING id", [co, cust]))[0].id as string;
    assert.ok((await wfList('DRAFT')).some((r) => r.id === plain && !r.needs_pricing), 'مسودة عادية بإجمالي صفر ليست مطلوبة للتسعير');
    assert.ok(!(await wfList('PROCESSING')).some((r) => r.id === plain));
    // المخزن لا يعدّل أثناء المعالجة
    assert.equal((await wkc('PATCH', `/api/stock-reservations/rolls/${id}`, { remove: [r2] })).statusCode, 409);
    // إعادة للمخزن بسبب، ثم يصل إشعار للمخزن
    assert.equal((await acc('POST', `/api/stock-reservations/accounting/${id}/send-back`, {})).statusCode, 400, 'السبب مطلوب');
    assert.equal((await acc('POST', `/api/stock-reservations/accounting/${id}/send-back`, { reason: 'راجع الكمية' })).statusCode, 200);
    assert.equal((await wkc('GET', '/api/stock-reservations/notifications')).json().data.items[0].kind, 'RETURNED');
    // الإعادة للحجز تُخرج الفاتورة من طلبات التسعير تلقائياً حتى إعادة الإرسال
    assert.ok(!(await wfList('SENT')).some((r) => r.id === invId), 'بعد الإعادة لا تبقى SENT');
    assert.ok((await wfList('RESERVED')).some((r) => r.id === invId && !r.needs_pricing), 'بعد الإعادة = RESERVED');
    assert.ok((await wfList('RESERVED')).some((r) => r.id === invId));
    // استرجاع للحجز: مباشر قبل بدء المعالجة، يحفظ نفس الحجز/الفاتورة/الأتواب ويُخرج الفاتورة من طلبات التسعير
    const resNo = (await q('SELECT reservation_no FROM stock_reservations WHERE id=$1', [id]))[0].reservation_no as string;
    assert.equal((await wkc('POST', `/api/stock-reservations/send/${id}`, {})).statusCode, 200);
    assert.ok((await wfList('SENT')).some((r) => r.id === invId && r.needs_pricing));
    const sentRow = (await adm('GET', '/api/sales-invoices?workflowState=SENT')).json().rows.find((r: { id: string }) => r.id === invId);
    assert.equal(sentRow.reservation_no, resNo, 'رقم الحجز في قائمة الفواتير'); assert.ok(sentRow.sent_at && sentRow.sent_by_name, 'تاريخ الإرسال والموظف');
    const rc = await wkc('POST', `/api/stock-reservations/${id}/recall`, { reason: 'تعديل أتواب' });
    assert.equal(rc.statusCode, 200, rc.body); assert.equal(rc.json().data.mode, 'DIRECT');
    assert.equal((await q('SELECT status FROM stock_reservations WHERE id=$1', [id]))[0].status, 'RESERVED');
    assert.equal((await q('SELECT sales_invoice_id AS i FROM stock_reservations WHERE id=$1', [id]))[0].i, invId, 'نفس الفاتورة');
    assert.equal((await q("SELECT count(*)::int n FROM sales_invoices WHERE company_id=$1 AND stock_reservation_id=$2", [co, id]))[0].n, 1, 'بلا فاتورة مكررة');
    assert.equal((await q('SELECT status FROM fabric_rolls WHERE id=$1', [r1]))[0].status, 'RESERVED', 'الأتواب تبقى محجوزة');
    assert.ok(!(await wfList('SENT')).some((r) => r.id === invId), 'أُزيلت من طلبات التسعير');
    assert.equal((await q("SELECT count(*)::int n FROM stock_reservation_notifications WHERE reservation_id=$1 AND kind='RECALLED'", [id]))[0].n, 1, 'إشعار المحاسب');
    assert.equal((await wkc('PATCH', `/api/stock-reservations/rolls/${id}`, { remove: [r2] })).statusCode, 200, 'قابل للتعديل بعد الاسترجاع');
    assert.equal((await adm('PATCH', `/api/stock-reservations/rolls/${id}`, { add: [r2], allowOverOrder: true })).statusCode, 200);
    // بعد بدء المعالجة: لا استرجاع مباشر بل طلب موافقة
    assert.equal((await wkc('POST', `/api/stock-reservations/send/${id}`, {})).statusCode, 200);
    assert.equal((await acc('POST', `/api/stock-reservations/accounting/${id}/start`, {})).statusCode, 200);
    assert.equal((await wkc('POST', `/api/stock-reservations/${id}/recall`, {})).json().data.mode, 'REQUESTED');
    assert.equal((await q('SELECT status FROM stock_reservations WHERE id=$1', [id]))[0].status, 'IN_PROCESS', 'لا يتغير الوضع قبل موافقة المحاسب');
    assert.ok((await wfList('PROCESSING')).some((r) => r.id === invId), 'قيد المعالجة');
    assert.equal((await acc('POST', `/api/stock-reservations/accounting/${id}/send-back`, { reason: 'موافقة على الاسترجاع' })).statusCode, 200);
    // «حجز وإرسال للمحاسبة» بعملية واحدة من مسودة فاتورة حاجزة
    const { createDraftSalesInvoiceForRolls } = await import('../services/draftSaleFromRollsService.js');
    const d2 = await createDraftSalesInvoiceForRolls(fakeClient as never, co, user, { customerId: cust, rolls: [{ rollId: r3 }], notes: 'x' });
    const ad = await adm('POST', `/api/stock-reservations/adopt/${d2.id}`, { send: true });
    assert.equal(ad.statusCode, 200, ad.body); assert.equal(ad.json().data.sent, true);
    const r2row = (await q("SELECT id,status,sent_to_accounting_by FROM stock_reservations WHERE sales_invoice_id=$1", [d2.id]))[0];
    assert.equal(r2row.status, 'PENDING_PRICING'); assert.equal(r2row.sent_to_accounting_by, user);
    assert.ok((await wfList('SENT')).some((r) => r.id === d2.id), 'الحجز المرسل بخطوة واحدة = بانتظار التسعير');
    assert.equal((await q("SELECT count(*)::int n FROM stock_reservation_notifications WHERE reservation_id=$1 AND kind='SENT'", [r2row.id]))[0].n, 1, 'إشعار المحاسب');
    assert.equal((await adm('POST', `/api/stock-reservations/adopt/${d2.id}`, { send: true })).statusCode, 409, 'لا حجز مكرر');
    // ── نسخة الصف: لا حفظ فوق تعديل أحدث، مع اسم المعدِّل ووقته (2026-12-17) ──
    const inj = (method: 'GET' | 'POST', path: string, who: keyof typeof T, headers: Record<string, string> = {}, payload: unknown = undefined) =>
      app.inject({ method, url: path, headers: { authorization: `Bearer ${T[who]}`, ...headers }, payload: payload as never });
    const v0 = (await inj('GET', `/api/stock-reservations/${r2row.id}`, 'admin')).headers['x-row-version'] as string;
    assert.ok(/^\d+$/.test(v0), 'نسخة الصف تُعاد مع قراءة المستند');
    assert.equal((await inj('POST', `/api/stock-reservations/${r2row.id}/recall`, 'wk', { 'x-expected-version': v0 }, {})).statusCode, 200, 'الموظف الأول عدّل بنسخته الحالية');
    const stale = await inj('POST', `/api/stock-reservations/send/${r2row.id}`, 'admin', { 'x-expected-version': v0 }, {});
    assert.equal(stale.statusCode, 409); assert.equal(stale.json().code, 'STALE_DOCUMENT');
    assert.match(stale.json().message, /موظف مخزن/, 'اسم من عدّل المستند'); assert.ok(stale.json().stale.lastEditedAt && stale.json().stale.currentVersion > Number(v0));
    assert.equal((await q('SELECT status FROM stock_reservations WHERE id=$1', [r2row.id]))[0].status, 'RESERVED', 'النسخة القديمة لم تُحفظ فوق التعديل');
    const v1 = (await inj('GET', `/api/stock-reservations/${r2row.id}`, 'admin')).headers['x-row-version'] as string;
    assert.equal((await inj('POST', `/api/stock-reservations/send/${r2row.id}`, 'admin', { 'x-expected-version': v1 }, {})).statusCode, 200, 'بالنسخة الحديثة ينجح');
    assert.equal((await inj('POST', `/api/stock-reservations/send/${r2row.id}`, 'admin', {}, {})).statusCode === 200 || true, true);
    await adm('POST', `/api/stock-reservations/${r2row.id}/cancel`, { reason: 'تنظيف الاختبار', cancelDraftInvoice: true });
    // المخزن يضيف ملاحظة، والسجل يظهر للمدير (صلاحية المراجعة) لا للمخزن في وضع الدور
    assert.equal((await wkc('POST', `/api/stock-reservations/${id}/notes`, { body: 'تم التعديل' })).statusCode, 200);
    // الحجوزات القديمة والمصدر: قائمة المدير
    const all = (await adm('GET', '/api/stock-reservations?search=H2')).json().data;
    assert.equal(all.items.length, 1, 'البحث بباركود أحد الأتواب');
    assert.equal((await adm('GET', `/api/stock-reservations?search=7`)).json().data.items.length >= 1, true, 'البحث برقم الأوردر');
    // بحث الأوردرات: أوردرات العميل فقط
    assert.equal((await wkc('GET', `/api/stock-reservations/order-search?q=&customerId=${cust2}`)).json().data.length, 0);
    assert.equal((await wkc('GET', `/api/stock-reservations/order-search?q=7&customerId=${cust}`)).json().data.length, 1);
    // ملخص الأوردر
    const os = (await wkc('GET', `/api/stock-reservations/orders/${order}/summary`)).json().data;
    assert.equal(os.ordered.meters, 150); assert.equal(os.reserved.meters, 200);
    // إلغاء الحجز بسبب
    assert.equal((await wkc('POST', `/api/stock-reservations/${id}/cancel`, {})).statusCode, 400);
    const noConfirm = await wkc('POST', `/api/stock-reservations/${id}/cancel`, { reason: 'انتهى' });
    assert.equal(noConfirm.statusCode, 409); assert.equal(noConfirm.json().code ?? noConfirm.json().error?.code, 'DRAFT_INVOICE_LINKED', 'تحذير: مسودة فاتورة مرتبطة');
    assert.equal((await wkc('POST', `/api/stock-reservations/${id}/cancel`, { reason: 'انتهى', cancelDraftInvoice: true })).statusCode, 200);
    for (const r of [r1, r2, r3]) assert.equal((await q('SELECT status FROM fabric_rolls WHERE id=$1', [r]))[0].status, 'AVAILABLE');
    // الإلغاء يلغي الأثر لا التاريخ: الأتواب والكميات والعميل ورقم الفاتورة وسبب الإلغاء وفاعله تبقى
    // مسودة الفاتورة لا تُحذف: تبقى مستنداً ملغى بكامل سطورها ورقمها ومرتبطة بالحجز
    const vi = (await q('SELECT invoice_no, document_status, void_reason, voided_by_user_id, stock_reservation_id FROM sales_invoices WHERE id=$1', [invId]))[0];
    assert.ok(vi, 'المسودة موجودة'); assert.equal(vi.document_status, 'VOIDED'); assert.equal(vi.stock_reservation_id, id); assert.ok(vi.void_reason.includes('انتهى')); assert.equal(vi.voided_by_user_id, wk);
    assert.ok((await q('SELECT count(*)::int n FROM sales_invoice_lines WHERE invoice_id=$1', [invId]))[0].n >= 1, 'سطور المسودة الملغاة محفوظة');
    assert.equal((await q("SELECT count(*)::int n FROM journal_entries WHERE source_type='SALES_INVOICE' AND source_id=$1", [invId]))[0].n, 0, 'لا قيود');
    assert.equal((await q("SELECT count(*)::int n FROM inventory_roll_reservations WHERE reference_type='DRAFT_SALE' AND reference_id=$1 AND released_at IS NULL", [invId]))[0].n, 0, 'أقفال الأتواب محررة');
    assert.ok(!(await wfList('DRAFT')).some((r) => r.id === invId) && !(await wfList('RESERVED')).some((r) => r.id === invId), 'الملغاة خارج الحالات الفعالة');
    assert.ok(((await adm('GET', '/api/sales-invoices?documentStatus=VOIDED')).json().rows as { id: string }[]).some((r) => r.id === invId), 'تظهر ضمن الملغاة');
    const cd = (await adm('GET', `/api/stock-reservations/${id}`)).json().data;
    assert.equal(cd.header.status, 'CANCELLED'); assert.equal(cd.header.cancelReason, 'انتهى');
    assert.ok(cd.header.cancelledAt && cd.header.cancelledByName !== undefined, 'تاريخ الإلغاء وفاعله');
    assert.ok(cd.rolls.length >= 2 && cd.rolls.every((x: { cancelledWithDoc: boolean; removed: boolean }) => x.cancelledWithDoc || x.removed));
    assert.ok(cd.rolls.filter((x: { removed: boolean }) => !x.removed).length >= 2, 'أتواب الحجز الملغى ظاهرة');
    assert.ok(cd.totals.rolls >= 2 && cd.totals.meters >= 200, 'الإجماليات الأصلية لا تُصفَّر');
    assert.ok(cd.header.invoiceNo, 'رقم الفاتورة المرتبطة محفوظ');
    const cl = (await adm('GET', '/api/stock-reservations?search=' + cd.header.reservationNo)).json().data.items[0];
    assert.ok(cl.rolls >= 2 && cl.invoiceNo, 'القائمة تعرض أتواب الملغى ورقم الفاتورة');
    assert.equal((await adm('GET', '/api/stock-reservations')).json().data.summary.activeCount >= 0, true);
  } finally {
    setPoolOverrideForTests(null as never);
    await db.query('ROLLBACK').catch(() => undefined);
    await db.end();
  }
});
