import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

/** إرسالية قص: عدة خامات لنفس الزبون بوثيقة واحدة، تُسعَّر من داخلها بفاتورة بيع واحدة، وذرّية. */
test('cut dispatch: several materials for one customer, priced inside as one sales invoice', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  try {
    await db.query('BEGIN');
    const schema = 'cb_' + randomUUID().replaceAll('-', '');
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

    const co = randomUUID(), adm = randomUUID(), wh = randomUUID(), cust = randomUUID(), itA = randomUUID(), itB = randomUUID(), itC = randomUUID();
    await q("INSERT INTO companies(id,code,name,is_active) VALUES ($1,'A','فرع',true)", [co]);
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES ($1,$2,'adm','x','admin',true)", [adm, co]);
    await q("INSERT INTO warehouses(id,company_id,code,name) VALUES ($1,$2,'W1','الرئيسي')", [wh, co]);
    await q("INSERT INTO customers(id,company_id,code,name) VALUES ($1,$2,'C1','عميل')", [cust, co]);
    await q("INSERT INTO fabric_items(id,company_id,name,internal_code,is_active) VALUES ($1,$4,'خامة أ','A1',true),($2,$4,'خامة ب','B2',true),($3,$4,'خامة ج','C3',true)", [itA, itB, itC, co]);
    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    await setCompanyActivationStatus(fakeClient as never, co, { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'T' } as never);
    const { signAuthToken } = await import('../middleware/auth.js');
    const { buildApp } = await import('../app.js');
    const app = await buildApp();
    const token = signAuthToken({ sub: adm, companyId: co, username: 'adm', role: 'admin', permissions: [], isPlatformAdmin: false });
    const call = (method: 'GET' | 'POST', path: string, payload?: unknown) => app.inject({ method, url: path, headers: { authorization: `Bearer ${token}` }, payload: payload as never });

    const mk = async (item: string, barcode: string, len: number) => { const r = await call('POST', '/api/inventory/rolls', { itemId: item, warehouseId: wh, lengthM: len, widthCm: 150, gsm: 150, unitCost: 2, barcode }); assert.equal(r.statusCode, 201, r.body); return (await q('SELECT id FROM fabric_rolls WHERE barcode=$1', [barcode]))[0].id as string; };
    const rA = await mk(itA, '0002001', 100), rB = await mk(itB, '0002002', 80), rC = await mk(itC, '0002003', 60);
    const len = async (id: string) => Number((await q('SELECT length_m FROM fabric_rolls WHERE id=$1', [id]))[0].length_m);

    // 1) إنشاء الإرسالية: ثلاث خامات لنفس الزبون → إرسالية CQ… واحدة، ثلاثة قصوص معلّقة بلا فواتير، والمخزون يُخصم الآن
    const locX = (await q("INSERT INTO party_locations(company_id,party_kind,party_id,name,maps_url,is_primary) VALUES ($1,'CUSTOMER',$2,'المعرض','https://maps.app.goo.gl/X1',true) RETURNING id", [co, cust]))[0].id as string;
    const locY = (await q("INSERT INTO party_locations(company_id,party_kind,party_id,name,maps_url) VALUES ($1,'CUSTOMER',$2,'المستودع','https://maps.app.goo.gl/Y1') RETURNING id", [co, cust]))[0].id as string;
    const ok = await call('POST', '/api/inventory/rolls/cut-batch', { customerId: cust, currencyCode: 'USD', deliveryLocationId: locX, cuts: [
      { originalRollId: rA, cutLengthM: 10 }, { originalRollId: rB, cutLengthM: 20 }, { originalRollId: rC, cutLengthM: 5.5 }, { originalRollId: rA, cutLengthM: 4 },
    ] });
    assert.equal(ok.statusCode, 201, ok.body);
    const data = ok.json().data as { dispatch: { id: string; dispatchNo: string }; results: Array<{ pricingStatus: string; invoice: unknown }> };
    assert.match(data.dispatch.dispatchNo, /^CQ\d{7}$/);
    assert.equal(data.results.length, 4);
    assert.ok(data.results.every((r) => r.pricingStatus === 'PENDING' && r.invoice === null), 'لا فواتير عند القص');
    assert.deepEqual([await len(rA), await len(rB), await len(rC)], [86, 60, 54.5]);
    assert.equal((await q('SELECT count(*)::int AS n FROM sales_invoices WHERE company_id=$1', [co]))[0].n, 0);
    // حركات المخزون تحمل رقم الإرسالية كمرجع (ربط سجلي)
    const mv = await q("SELECT count(*)::int AS n FROM inventory_movements WHERE company_id=$1 AND movement_type='CUT' AND reference_no=$2", [co, data.dispatch.dispatchNo]);
    assert.equal(mv[0].n, 4);

    // 2) تفاصيل الإرسالية والقائمة
    const det = (await call('GET', `/api/inventory/rolls/cut-dispatches/${data.dispatch.id}`)).json().data;
    assert.equal(det.status, 'UNPRICED');
    assert.equal(det.deliveryLocation.url, 'https://maps.app.goo.gl/X1');
    assert.equal((await call('PATCH', `/api/inventory/rolls/cut-dispatches/${data.dispatch.id}/delivery-location`, { locationId: locY })).statusCode, 200, 'تغيير الموقع قبل التسليم');
    assert.equal((await call('GET', `/api/inventory/rolls/cut-dispatches/${data.dispatch.id}`)).json().data.deliveryLocation.name, 'المستودع');
    assert.equal(det.customerName, 'عميل');
    assert.equal(det.lines.length, 4);
    assert.deepEqual(det.lines.map((l: { cutLengthM: number }) => l.cutLengthM).sort((a: number, b: number) => a - b), [4, 5.5, 10, 20]);
    const list = (await call('GET', '/api/inventory/rolls/cut-dispatches')).json().data as Array<{ dispatchNo: string; rolls: number; totalMeters: number }>;
    assert.equal(list[0].dispatchNo, data.dispatch.dispatchNo);
    assert.equal(list[0].rolls, 4);
    assert.equal(list[0].totalMeters, 39.5);
    const asc = (await call('GET', '/api/inventory/rolls/cut-dispatches?sort=asc')).json().data as Array<{ dispatchNo: string }>;
    assert.equal(asc[asc.length - 1].dispatchNo, list[0].dispatchNo, 'الترتيب التصاعدي يعكس الافتراضي (الأحدث أولاً)');

    // 3) التسعير من داخل الإرسالية: سعر لكل مجموعة (خامة+لون) → فاتورة بيع واحدة بأربعة سطور
    const bad = await call('POST', `/api/inventory/rolls/cut-dispatches/${data.dispatch.id}/price`, { groups: [{ itemId: itA, unitPrice: 5 }] });
    assert.equal(bad.statusCode, 400, 'مجموعة بلا سعر ترفض التسعير');
    const priced = await call('POST', `/api/inventory/rolls/cut-dispatches/${data.dispatch.id}/price`, { currencyCode: 'USD', groups: [
      { itemId: itA, unitPrice: 5 }, { itemId: itB, unitPrice: 6 }, { itemId: itC, unitPrice: 7 },
    ] });
    assert.equal(priced.statusCode, 200, priced.body);
    const invId = priced.json().data.invoice.id as string;
    const invs = await q("SELECT id, total_amount::float AS t, customer_id, document_status, notes FROM sales_invoices WHERE company_id=$1", [co]);
    assert.equal(invs.length, 1, 'فاتورة بيع واحدة للإرسالية');
    assert.equal((await q('SELECT delivery_location_url AS u FROM sales_invoices WHERE id=$1', [invId]))[0].u, 'https://maps.app.goo.gl/Y1', 'الموقع انتقل للفاتورة عند التسعير');
    assert.equal(invs[0].document_status, 'CONFIRMED');
    assert.equal(invs[0].customer_id, cust);
    assert.equal(invs[0].t, (10 + 4) * 5 + 20 * 6 + 5.5 * 7, 'مجموع السطور بحسب سعر مجموعة كل خامة');
    assert.match(String(invs[0].notes), new RegExp(data.dispatch.dispatchNo));
    assert.equal((await q('SELECT count(*)::int AS n FROM sales_invoice_lines WHERE invoice_id=$1', [invId]))[0].n, 4);
    assert.equal((await q("SELECT count(*)::int AS n FROM fabric_roll_cuts WHERE company_id=$1 AND pricing_status='PRICED' AND sales_invoice_id=$2", [co, invId]))[0].n, 4);
    const after = (await call('GET', `/api/inventory/rolls/cut-dispatches/${data.dispatch.id}`)).json().data;
    assert.equal(after.status, 'PRICED');
    assert.equal(after.salesInvoiceId, invId);
    assert.deepEqual([await len(rA), await len(rB), await len(rC)], [86, 60, 54.5], 'التسعير لا يخصم المخزون مرة ثانية');
    // لا تسعير مزدوج
    const again = await call('POST', `/api/inventory/rolls/cut-dispatches/${data.dispatch.id}/price`, { groups: [{ itemId: itA, unitPrice: 5 }, { itemId: itB, unitPrice: 6 }, { itemId: itC, unitPrice: 7 }] });
    assert.equal(again.statusCode, 400);

    // 4) إلغاء الفاتورة يعيد الإرسالية «غير مسعَّرة» والقصوص معلّقة دون استرجاع مخزون مزدوج
    const vd = await call('POST', `/api/sales-invoices/${invId}/void`);
    assert.equal(vd.statusCode, 200, vd.body);
    const reopened = (await call('GET', `/api/inventory/rolls/cut-dispatches/${data.dispatch.id}`)).json().data;
    assert.equal(reopened.status, 'UNPRICED');
    assert.equal(reopened.salesInvoiceId, null);
    assert.equal((await q("SELECT count(*)::int AS n FROM fabric_roll_cuts WHERE company_id=$1 AND pricing_status='PENDING'", [co]))[0].n, 4);

    // 5) ذرّية الإرسالية: قصة غير صالحة تُلغيها كلها
    const before = [await len(rA), await len(rB), await len(rC)];
    const badBatch = await call('POST', '/api/inventory/rolls/cut-batch', { customerId: cust, cuts: [{ originalRollId: rA, cutLengthM: 5 }, { originalRollId: rB, cutLengthM: 999 }] });
    assert.equal(badBatch.statusCode, 400, badBatch.body);
    assert.match(String(badBatch.json().message ?? badBatch.json().error ?? badBatch.body), /القصة رقم 2/);
    assert.deepEqual([await len(rA), await len(rB), await len(rC)], before, 'لم يُخصم شيء');
    assert.equal((await call('POST', '/api/inventory/rolls/cut-batch', { customerId: cust, cuts: [] })).statusCode, 400);

    // 6) متر وكيلو من الخامة نفسها: سعر لكل وحدة
    const rK = await mk(itA, '0002044', 30);
    await q("UPDATE fabric_rolls SET entry_basis='WEIGHT', actual_weight_kg=30 WHERE id=$1", [rK]);
    const mixed = await call('POST', '/api/inventory/rolls/cut-batch', { customerId: cust, cuts: [{ originalRollId: rA, cutLengthM: 5 }, { originalRollId: rK, cutLengthM: 2 }] });
    assert.equal(mixed.statusCode, 201, mixed.body);
    const mixedUrl = `/api/inventory/rolls/cut-dispatches/${mixed.json().data.dispatch.id}`;
    const half = await call('POST', `${mixedUrl}/price`, { groups: [{ itemId: itA, unit: 'meter', unitPrice: 3 }] });
    assert.equal(half.statusCode, 400, 'الكيلو بلا سعر يرفض التسعير');
    const both = await call('POST', `${mixedUrl}/price`, { groups: [{ itemId: itA, unit: 'meter', unitPrice: 3 }, { itemId: itA, unit: 'kg', unitPrice: 9 }] });
    assert.equal(both.statusCode, 200, both.body);
    assert.equal((await q('SELECT total_amount::float AS t FROM sales_invoices WHERE id=$1', [both.json().data.invoice.id]))[0].t, 5 * 3 + 2 * 9);
    const prices = (await call('GET', mixedUrl)).json().data.groupPrices as Array<{ unit: string; unitPrice: number }>;
    assert.deepEqual(prices.map((x) => [x.unit, x.unitPrice]).sort(), [['kg', 9], ['meter', 3]]);
    setPoolOverrideForTests(null);
  } finally {
    await db.query('ROLLBACK').catch(() => undefined);
    await db.end();
  }
});
